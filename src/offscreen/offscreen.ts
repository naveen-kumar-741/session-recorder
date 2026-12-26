import { db } from '../database/db';
import type { CaptureArea, CaptureMode } from '../types/session';
import { FRAME_CHANNEL, type FrameMessage } from '../utils/frame-channel';
import { FrameCompositor } from './frame-compositor';
import { MAX_VIDEO_SIDE, toVideoSize, type Size } from './geometry';

let mediaRecorder: MediaRecorder | null = null;
let activeStream: MediaStream | null = null;
let currentSessionId: string | null = null;
let sessionStartTime = 0;
let chunkSequence = 0;
let totalBytes = 0;
let selectedMimeType = 'video/webm';
const pendingWrites = new Set<Promise<void>>();

// Only used when recording an area or following the active tab.
let compositor: FrameCompositor | null = null;
let frameChannel: BroadcastChannel | null = null;
let followedTabId: number | null = null;
let pageSize: Size | undefined;
let audioMix: { context: AudioContext; output: MediaStreamAudioDestinationNode } | null = null;

const NOT_RECORDED_NOTICE = 'This page is not recorded';
/** Higher than for whole pages, so that a small area stays sharp. */
const MAX_AREA_SOURCE_SIDE = 2560;
const FIRST_DATA_TIMEOUT_MS = 5000;

function pickSupportedMimeType(): string {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

function openTabStream(streamId: string, options: { audio: boolean; videoSize: Size | null }): Promise<MediaStream> {
  const source = { chromeMediaSource: 'tab', chromeMediaSourceId: streamId };
  const { audio, videoSize } = options;
  // Without an exact size, Chrome fits the page into a small default frame with black bars.
  const video = videoSize && {
    mandatory: {
      ...source,
      minWidth: videoSize.width,
      maxWidth: videoSize.width,
      minHeight: videoSize.height,
      maxHeight: videoSize.height,
    },
  };
  return navigator.mediaDevices.getUserMedia({
    video: (video ?? false) as MediaTrackConstraints | boolean,
    audio: (audio && { mandatory: source }) as MediaTrackConstraints | boolean,
  });
}

function stopActiveStream() {
  activeStream?.getTracks().forEach((track) => track.stop());
  activeStream = null;
}

/** Feeds a captured tab's video through the compositor, which crops it. */
async function cropTrack(track: MediaStreamVideoTrack, target: FrameCompositor) {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  for (;;) {
    const { done, value: frame } = await reader.read();
    if (done) return;
    if (compositor === target) {
      target.draw(frame, { width: frame.displayWidth, height: frame.displayHeight }, pageSize);
    }
    frame.close();
  }
}

/** Receives the followed tab's frames from the service worker. */
function openFrameChannel() {
  const channel = new BroadcastChannel(FRAME_CHANNEL);
  channel.onmessage = async ({ data: message }: MessageEvent<FrameMessage>) => {
    if (message.type !== 'frame') return;
    try {
      const bytes = Uint8Array.from(atob(message.data), (char) => char.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      // Checked after decoding: the tab may have changed in the meantime.
      if (message.tabId === followedTabId) compositor?.draw(image, image);
      image.close();
    } catch (err) {
      console.warn('Skipped a frame that could not be decoded', err);
    }
    channel.postMessage({ type: 'drawn', tabId: message.tabId, ackId: message.ackId } satisfies FrameMessage);
  };
  frameChannel = channel;
}

/** Replaces the recorded sound with that of another tab, or with silence. */
async function switchTabAudio(streamId: string | null) {
  stopActiveStream();
  if (!streamId || !audioMix) return;
  try {
    activeStream = await openTabStream(streamId, { audio: true, videoSize: null });
    const source = audioMix.context.createMediaStreamSource(activeStream);
    source.connect(audioMix.output);
    // Capturing a tab mutes it, so play the sound back to the user.
    source.connect(audioMix.context.destination);
  } catch (err) {
    console.warn('Could not record sound from this tab', err);
  }
}

async function switchTab(params: { tabId: number | null; streamId: string | null }) {
  followedTabId = params.tabId;
  if (params.tabId === null) compositor?.showNotice(NOT_RECORDED_NOTICE);
  await switchTabAudio(params.streamId);
}

async function saveChunk(sessionId: string, blob: Blob) {
  const now = Date.now();
  const sequence = chunkSequence++;
  totalBytes += blob.size;
  const payload = {
    sessionId,
    sequence,
    sizeBytes: blob.size,
    totalBytes,
    mimeType: mediaRecorder?.mimeType || selectedMimeType,
  };

  await db.videoChunks.put({
    id: `${sessionId}_chunk_${sequence}`,
    sessionId,
    sequence,
    timestamp: now,
    relativeTimeMs: Math.max(0, now - sessionStartTime),
    blob,
    sizeBytes: blob.size,
  });

  chrome.runtime.sendMessage({ type: 'OFFSCREEN_CHUNK_SAVED', payload }).catch(() => {});
}

/**
 * The recorder writes nothing until it has encoded data from every track, and
 * drops what it holds when stopped before that. On a busy computer this would
 * leave a short recording without a video.
 */
async function waitForFirstData(recorder: MediaRecorder) {
  const deadline = Date.now() + FIRST_DATA_TIMEOUT_MS;
  while (totalBytes === 0 && recorder.state === 'recording' && Date.now() < deadline) {
    recorder.requestData();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function startCapture(params: {
  sessionId: string;
  streamId: string | null;
  captureAudio: boolean;
  startedAt: number;
  timesliceMs: number;
  mode: CaptureMode;
  tabId: number;
  area: CaptureArea | null;
  /** The visible part of the page in physical pixels. */
  pageSize: Size;
}) {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    await stopCapture();
  }

  currentSessionId = params.sessionId;
  sessionStartTime = params.startedAt;
  chunkSequence = 0;
  totalBytes = 0;
  pageSize = params.pageSize;

  let recordedStream: MediaStream;
  if (params.mode === 'active-tab') {
    compositor = new FrameCompositor(params.area);
    recordedStream = new MediaStream([compositor.track]);
    openFrameChannel();
    if (params.captureAudio) {
      const context = new AudioContext();
      audioMix = { context, output: context.createMediaStreamDestination() };
      // The recorder writes nothing until every track has data, so there must be
      // silence when no tab provides sound.
      const silence = new ConstantSourceNode(context, { offset: 0 });
      silence.connect(audioMix.output);
      silence.start();
      audioMix.output.stream.getAudioTracks().forEach((track) => recordedStream.addTrack(track));
    }
    await switchTab({ tabId: params.tabId, streamId: params.streamId });
  } else {
    if (!params.streamId) throw new Error('Missing tab stream ID');
    activeStream = await openTabStream(params.streamId, {
      audio: params.captureAudio,
      videoSize: toVideoSize(params.pageSize, params.area ? MAX_AREA_SOURCE_SIDE : MAX_VIDEO_SIDE),
    });
    recordedStream = activeStream;

    if (params.captureAudio && activeStream.getAudioTracks().length > 0) {
      const audioCtx = new AudioContext();
      const source = audioCtx.createMediaStreamSource(activeStream);
      source.connect(audioCtx.destination);
    }

    const [videoTrack] = activeStream.getVideoTracks();
    if (params.area) {
      compositor = new FrameCompositor(params.area);
      void cropTrack(videoTrack, compositor);
      recordedStream = new MediaStream([compositor.track, ...activeStream.getAudioTracks()]);
    }

    videoTrack.onended = () => {
      chrome.runtime.sendMessage({
        type: 'OFFSCREEN_STREAM_ENDED',
        payload: { sessionId: currentSessionId },
      }).catch(() => {});
    };
  }

  selectedMimeType = pickSupportedMimeType();
  mediaRecorder = selectedMimeType
    ? new MediaRecorder(recordedStream, { mimeType: selectedMimeType })
    : new MediaRecorder(recordedStream);

  mediaRecorder.ondataavailable = (event: BlobEvent) => {
    if (!event.data || event.data.size === 0 || !currentSessionId) return;
    const write = saveChunk(currentSessionId, event.data)
      .catch((err) => console.error('Could not save a video chunk', err))
      .finally(() => pendingWrites.delete(write));
    pendingWrites.add(write);
  };

  mediaRecorder.onerror = (event) => {
    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_RECORDER_ERROR',
      payload: {
        sessionId: currentSessionId,
        error: String((event as ErrorEvent)?.message || 'MediaRecorder error'),
      },
    }).catch(() => {});
  };

  mediaRecorder.start(params.timesliceMs || 2000);
}

function pauseCapture() {
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    mediaRecorder.pause();
  }
}

function resumeCapture() {
  if (mediaRecorder && mediaRecorder.state === 'paused') {
    mediaRecorder.resume();
  }
}

async function stopCapture(): Promise<{ totalBytes: number; chunkCount: number; mimeType: string }> {
  const result = {
    totalBytes,
    chunkCount: chunkSequence,
    mimeType: mediaRecorder?.mimeType || selectedMimeType,
  };

  if (mediaRecorder) await waitForFirstData(mediaRecorder);
  compositor?.finish();
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    await new Promise<void>((resolve) => {
      if (!mediaRecorder) return resolve();
      mediaRecorder.onstop = () => resolve();
      mediaRecorder.stop();
    });
  }

  // The service worker closes this document next, which would cancel them.
  await Promise.all(pendingWrites);

  stopActiveStream();
  frameChannel?.close();
  frameChannel = null;
  followedTabId = null;
  compositor?.close();
  compositor = null;
  void audioMix?.context.close();
  audioMix = null;

  result.totalBytes = totalBytes;
  result.chunkCount = chunkSequence;
  mediaRecorder = null;
  currentSessionId = null;
  return result;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;

  (async () => {
    try {
      switch (message.type) {
        case 'OFFSCREEN_START':
          await startCapture(message.payload);
          sendResponse({ ok: true });
          break;
        case 'OFFSCREEN_SWITCH_TAB':
          await switchTab(message.payload);
          sendResponse({ ok: true });
          break;
        case 'OFFSCREEN_SWITCH_AUDIO':
          await switchTabAudio(message.payload.streamId);
          sendResponse({ ok: true });
          break;
        case 'OFFSCREEN_PAGE_RESIZED':
          pageSize = message.payload;
          sendResponse({ ok: true });
          break;
        case 'OFFSCREEN_PAUSE':
          pauseCapture();
          sendResponse({ ok: true });
          break;
        case 'OFFSCREEN_RESUME':
          resumeCapture();
          sendResponse({ ok: true });
          break;
        case 'OFFSCREEN_STOP': {
          const stats = await stopCapture();
          sendResponse({ ok: true, stats });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown offscreen command' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: (err as Error).message });
    }
  })();

  return true;
});
