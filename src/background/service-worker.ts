import { db, getSettings } from '../database/db';
import {
  SCHEMA_VERSION,
  SELECTION_CANCELLED,
  TAB_NOT_ACTIVATED,
  type ActiveRecordingState,
  type CaptureArea,
  type CaptureMode,
  type ConsoleEventPayload,
  type ExceptionEventPayload,
  type ExtensionSettings,
  type NavigationEventPayload,
  type NetworkEventPayload,
  type Session,
  type SessionEvent,
} from '../types/session';
import { FRAME_CHANNEL, type FrameMessage } from '../utils/frame-channel';
import { isDomainBlocked, redactBody, redactHeaders, redactString, redactUrl } from '../utils/redaction';
import { selectAreaOnPage } from './area-selector';
import { updateRecordingControls, type RecordingControlsState } from './recording-controls';

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';

/** Chrome's debugging bar makes the page shorter while it slides in. */
const DEBUGGER_BAR_MS = 500;

const INITIAL_STATE: ActiveRecordingState = {
  status: 'idle',
  sessionId: null,
  mode: 'tab',
  tabId: null,
  area: null,
  attachedTabIds: [],
  tabTitle: '',
  tabUrl: '',
  startedAt: 0,
  pausedAt: null,
  accumulatedPauseMs: 0,
  collectors: {
    video: 'idle',
    network: 'idle',
    console: 'idle',
    errors: 'idle',
  },
  counters: {
    network: 0,
    console: 0,
    errors: 0,
    chunks: 0,
    bytes: 0,
  },
};

let state: ActiveRecordingState = structuredClone(INITIAL_STATE);
let cachedSettings: ExtensionSettings | null = null;
let eventBuffer: SessionEvent[] = [];
let flushTimer: ReturnType<typeof setInterval> | null = null;
let restorePromise: Promise<void> | null = null;
let startInFlight: Promise<void> | null = null;
let stopInFlight: Promise<void> | null = null;
let isSelectingArea = false;
let frameChannel: BroadcastChannel | null = null;
let tabSyncQueue: Promise<void> = Promise.resolve();
let switchedWhilePaused = false;
let shownStatus = '';

interface PendingRequest {
  requestId: string;
  url: string;
  method: string;
  startedAt: number;
  relativeTimeMs: number;
  resourceType?: string;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  redirectFrom?: string;
  status?: number;
  statusText?: string;
  durationMs?: number;
  encodedDataLength?: number;
  responseHeaders?: Record<string, string>;
  /** Loading is done and only the response body is still being fetched. */
  finished?: boolean;
}

/** Keyed by tab and request, because request IDs are only unique within a tab. */
const pendingRequests = new Map<string, PendingRequest>();
const getRequestKey = (tabId: number | undefined, requestId: string) => `${tabId}:${requestId}`;
const recentErrorHashes = new Set<string>();

let counterSyncTimer: ReturnType<typeof setTimeout> | null = null;

async function persistState() {
  if (counterSyncTimer) {
    clearTimeout(counterSyncTimer);
    counterSyncTimer = null;
  }
  await chrome.storage.session.set({ activeRecordingState: state });
  broadcastState();
  showStatus();
}

/** Shows on the extension icon and on the recorded page whether a recording is running. */
function showStatus() {
  const { status, tabId } = state;
  // The state is also saved when only its counters have changed.
  const newStatus = `${status}:${tabId}`;
  if (newStatus === shownStatus) return;
  shownStatus = newStatus;

  void chrome.action.setBadgeText({ text: status === 'recording' ? 'REC' : status === 'paused' ? 'II' : '' });
  void chrome.action.setBadgeTextColor({ color: '#ffffff' });
  void chrome.action.setBadgeBackgroundColor({ color: status === 'paused' ? '#64748b' : '#dc2626' });
  if (tabId !== null && status !== 'initializing') void updateControls(tabId, isCapturing());
}

async function updateControls(tabId: number, isVisible: boolean) {
  const controls: RecordingControlsState | null = isVisible
    ? { isPaused: state.status === 'paused', elapsedMs: getRelativeTimeMs(), area: state.area }
    : null;
  cachedSettings ??= await getSettings();
  if (!cachedSettings.showControls) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: updateRecordingControls, args: [controls] });
  } catch {
    // The tab was closed, or its page does not allow scripts. The badge is still there.
  }
}

function broadcastState() {
  chrome.runtime.sendMessage({ type: 'RECORDING_STATE_UPDATED', payload: state }).catch(() => {});
}

function scheduleCounterSync() {
  broadcastState();
  if (counterSyncTimer) return;
  counterSyncTimer = setTimeout(() => {
    counterSyncTimer = null;
    void chrome.storage.session.set({ activeRecordingState: state });
  }, 250);
}

/**
 * Loads the saved state once per service worker lifetime. After that the
 * in-memory state is the newest copy: counter writes are debounced, so reading
 * storage again would roll the counters back.
 */
function restoreStateIfNeeded(): Promise<void> {
  restorePromise ??= (async () => {
    try {
      const stored = await chrome.storage.session.get('activeRecordingState');
      if (stored?.activeRecordingState) {
        state = stored.activeRecordingState;
      }
    } catch (err) {
      restorePromise = null;
      throw err;
    }
  })();
  return restorePromise;
}

function getRelativeTimeMs(now = Date.now()): number {
  if (!state.startedAt) return 0;
  const activePause = state.pausedAt ? now - state.pausedAt : 0;
  return Math.max(0, now - state.startedAt - state.accumulatedPauseMs - activePause);
}

function isCapturing(): boolean {
  return state.status === 'recording' || state.status === 'paused';
}

function enqueueEvent(event: SessionEvent) {
  eventBuffer.push(event);
}

async function flushEventBuffer() {
  if (eventBuffer.length === 0) return;
  const batch = eventBuffer.splice(0, eventBuffer.length);
  try {
    await db.events.bulkPut(batch);
  } catch (err) {
    console.error('Failed to flush event batch to IndexedDB', err);
  }
}

function startEventFlusher() {
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = setInterval(() => {
    void flushEventBuffer();
  }, 1000);
}

function stopEventFlusher() {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
}

async function ensureOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  if (existingContexts.length > 0) return;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: [chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.AUDIO_PLAYBACK],
    justification: 'Record active browser tab video and audio stream via MediaRecorder.',
  });
}

async function closeOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  if (existingContexts.length > 0) {
    await chrome.offscreen.closeDocument();
  }
}

async function attachDebugger(tabId: number) {
  const target: chrome.debugger.Debuggee = { tabId };
  await chrome.debugger.attach(target, '1.3');
  state.attachedTabIds.push(tabId);
  await chrome.debugger.sendCommand(target, 'Network.enable', {
    maxTotalBufferSize: 10 * 1024 * 1024,
    maxResourceBufferSize: 2 * 1024 * 1024,
  });
  await chrome.debugger.sendCommand(target, 'Runtime.enable');
  await chrome.debugger.sendCommand(target, 'Log.enable');
}

async function detachDebuggers(tabIds: number[]) {
  // A tab may be closed or detached already.
  await Promise.allSettled(tabIds.map((tabId) => chrome.debugger.detach({ tabId })));
}

/**
 * Chrome only grants tab capture after the user has opened the extension on that
 * tab. Host permissions do not replace this, so the user has to be told.
 */
function getTabStreamId(tabId: number): Promise<string> {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
      const message = chrome.runtime.lastError?.message;
      if (!message && id) {
        resolve(id);
      } else if (message?.includes('has not been invoked')) {
        const error = new Error(
          'Chrome only allows recording a tab after you click the Session Recorder icon on it. ' +
            'Go to the tab, click the icon, then press Start Recording. ' +
            "Chrome's own pages and the Chrome Web Store cannot be recorded."
        );
        reject(Object.assign(error, { code: TAB_NOT_ACTIVATED }));
      } else {
        reject(new Error(message || 'Failed to get tab stream ID'));
      }
    });
  });
}

function sendToOffscreen(type: string, payload?: unknown): Promise<any> {
  return chrome.runtime.sendMessage({ target: 'offscreen', type, payload });
}

function getUnrecordableReason(url: string | undefined, settings: ExtensionSettings): string | null {
  if (!url || url.startsWith('chrome://') || url.startsWith('chrome-extension://')) {
    return 'Cannot record internal Chrome pages. Switch to a standard web page.';
  }
  return isDomainBlocked(url, settings.blockedDomains) ? 'This domain is blocked in privacy settings.' : null;
}

async function bringToFront(tab: chrome.tabs.Tab) {
  await chrome.tabs.update(tab.id!, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

async function selectArea(tabId: number): Promise<CaptureArea> {
  isSelectingArea = true;
  // The popup closes itself, or it would cover part of the page.
  chrome.runtime.sendMessage({ type: 'AREA_SELECTION_STARTED' }).catch(() => {});
  try {
    const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: selectAreaOnPage });
    if (!injection?.result) {
      throw Object.assign(new Error('Area selection was cancelled.'), { code: SELECTION_CANCELLED });
    }
    return injection.result;
  } finally {
    isSelectingArea = false;
  }
}

function forwardFrame(tabId: number, ackId: number, data: string) {
  if (!frameChannel) {
    frameChannel = new BroadcastChannel(FRAME_CHANNEL);
    frameChannel.onmessage = ({ data: message }: MessageEvent<FrameMessage>) => {
      if (message.type === 'drawn') acknowledgeFrame(message.tabId, message.ackId);
    };
  }
  frameChannel.postMessage({ type: 'frame', tabId, ackId, data } satisfies FrameMessage);
}

/** Chrome stops sending frames when too many are left unacknowledged. */
function acknowledgeFrame(tabId: number, ackId: number) {
  chrome.debugger.sendCommand({ tabId }, 'Page.screencastFrameAck', { sessionId: ackId }).catch(() => {});
}

/** Streams a tab's picture. Unlike tab capture, this works without a click on the extension icon. */
async function startScreencast(tabId: number) {
  await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
  await chrome.debugger.sendCommand({ tabId }, 'Page.startScreencast', {
    format: 'jpeg',
    quality: 85,
    maxWidth: 2560,
    maxHeight: 1600,
  });
}

async function getActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  const browserWindow = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
  const [tab] = await chrome.tabs.query({ active: true, windowId: browserWindow.id });
  return tab;
}

/** Runs one switch at a time, each looking at the tab that is active by then. */
function syncWithActiveTab(): Promise<void> {
  tabSyncQueue = tabSyncQueue.then(followActiveTab).catch((err) => {
    console.warn('Could not follow the active tab', err);
  });
  return tabSyncQueue;
}

async function followActiveTab() {
  if (!isCapturing() || state.mode !== 'active-tab') return;
  cachedSettings ??= await getSettings();
  const tab = await getActiveTab();
  if (!tab?.id) return;

  let canRecord = !getUnrecordableReason(tab.url, cachedSettings);
  const title = tab.title || 'Untitled Tab';
  const url = redactUrl(tab.url || '', cachedSettings.redactQueryParams);

  if (canRecord && tab.id === state.tabId && state.attachedTabIds.includes(tab.id)) {
    if (title !== state.tabTitle || url !== state.tabUrl) {
      Object.assign(state, { tabTitle: title, tabUrl: url });
      await persistState();
    }
    return;
  }
  if (!canRecord && state.tabId === null) return;

  const previousTabId = state.tabId;
  // From here on, nothing from the previous tab is recorded.
  state.tabId = null;
  if (previousTabId !== null) {
    chrome.debugger.sendCommand({ tabId: previousTabId }, 'Page.stopScreencast').catch(() => {});
    void updateControls(previousTabId, false);
  }

  if (canRecord && !state.attachedTabIds.includes(tab.id)) {
    try {
      await attachDebugger(tab.id);
    } catch (err) {
      // Some pages, such as the Chrome Web Store, refuse the debugger.
      console.warn('Cannot record this tab', err);
      canRecord = false;
    }
  }

  const streamId = canRecord ? await getOptionalStreamId(tab.id) : null;
  if (!isCapturing()) return;
  await sendToOffscreen('OFFSCREEN_SWITCH_TAB', { tabId: canRecord ? tab.id : null, streamId });
  if (!isCapturing()) return;

  Object.assign(state, canRecord ? { tabId: tab.id, tabTitle: title, tabUrl: url } : { tabTitle: 'Page not recorded', tabUrl: '' });
  if (canRecord) await startScreencast(tab.id);
  if (state.status === 'paused') switchedWhilePaused = true;
  else logTabSwitch();
  await persistState();
}

function logTabSwitch() {
  if (!state.sessionId) return;
  switchedWhilePaused = false;
  const payload: NavigationEventPayload = {
    title: state.tabTitle,
    url: state.tabUrl,
    recorded: state.tabId !== null,
  };
  const now = Date.now();
  enqueueEvent({
    id: `${state.sessionId}_nav_${crypto.randomUUID()}`,
    sessionId: state.sessionId,
    timestamp: now,
    relativeTimeMs: getRelativeTimeMs(now),
    type: 'navigation',
    payload,
  });
}

/** Sound needs tab capture, so it is only available where the user has clicked the icon. */
async function getOptionalStreamId(tabId: number): Promise<string | null> {
  if (!cachedSettings?.captureAudio) return null;
  return getTabStreamId(tabId).catch(() => null);
}

/** Opening the popup is what grants access to a tab's sound, so pick it up right away. */
async function addAudioOfActiveTab() {
  if (!isCapturing() || state.mode !== 'active-tab' || state.tabId === null) return;
  const streamId = await getOptionalStreamId(state.tabId);
  if (streamId) await sendToOffscreen('OFFSCREEN_SWITCH_AUDIO', { streamId });
}

/** The visible part of the page in physical pixels. */
async function getPageSize(tabId: number): Promise<{ width: number; height: number }> {
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        width: window.innerWidth * window.devicePixelRatio,
        height: window.innerHeight * window.devicePixelRatio,
      }),
    });
    if (injection?.result) return injection.result;
  } catch {
    // Some pages do not allow scripts; the size below only lacks the screen's density.
  }
  const { width = 1280, height = 720 } = await chrome.tabs.get(tabId);
  return { width, height };
}

interface StartOptions {
  mode?: CaptureMode;
  selectArea?: boolean;
  /** Set when starting from the dashboard, which hides the tab to record. */
  bringToFront?: boolean;
}

async function startRecording(tabId: number, options: StartOptions) {
  if (isSelectingArea) {
    throw new Error('Finish selecting the area on the page first, or press Esc there to cancel.');
  }
  if (startInFlight || isCapturing()) {
    throw new Error('A recording is already in progress.');
  }
  startInFlight = beginRecording(tabId, options).finally(() => {
    startInFlight = null;
  });
  return startInFlight;
}

async function beginRecording(tabId: number, options: StartOptions) {
  const mode = options.mode ?? 'tab';
  const isFollowing = mode === 'active-tab';
  // Let a previous recording finish saving, or its cleanup would reset this one.
  await stopInFlight?.catch(() => {});

  cachedSettings = await getSettings();
  const tab = await chrome.tabs.get(tabId);
  const unrecordableReason = getUnrecordableReason(tab.url, cachedSettings);
  if (unrecordableReason) throw new Error(unrecordableReason);

  // Ask before creating a session, so a refusal does not leave an empty one behind.
  if (!isFollowing) await getTabStreamId(tabId);

  if (options.bringToFront && (isFollowing || options.selectArea)) await bringToFront(tab);
  const area = options.selectArea ? await selectArea(tabId) : null;

  const sessionId = `sess_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const startedAt = Date.now();

  state = {
    status: 'initializing',
    sessionId,
    mode,
    tabId,
    area,
    attachedTabIds: [],
    tabTitle: tab.title || 'Untitled Tab',
    tabUrl: redactUrl(tab.url || '', cachedSettings.redactQueryParams),
    startedAt,
    pausedAt: null,
    accumulatedPauseMs: 0,
    collectors: {
      video: 'idle',
      network: 'idle',
      console: 'idle',
      errors: 'idle',
    },
    counters: { network: 0, console: 0, errors: 0, chunks: 0, bytes: 0 },
  };

  const initialSession: Session = {
    id: sessionId,
    schemaVersion: SCHEMA_VERSION,
    name: `${tab.title || 'Session'} — ${new Date(startedAt).toLocaleTimeString()}`,
    status: 'recording',
    startedAt,
    durationMs: 0,
    tab: {
      id: tabId,
      initialUrl: state.tabUrl,
      initialTitle: state.tabTitle,
    },
    video: {
      mimeType: 'video/webm',
      durationMs: 0,
      totalBytes: 0,
      chunkCount: 0,
    },
    statistics: {
      networkRequests: 0,
      consoleMessages: 0,
      errors: 0,
    },
  };

  try {
    await persistState();
    await db.sessions.put(initialSession);

    try {
      await attachDebugger(tabId);
      state.collectors.network = 'active';
      state.collectors.console = 'active';
      state.collectors.errors = 'active';
      // Wait for the bar, so that the video gets the page's final size.
      await new Promise((resolve) => setTimeout(resolve, DEBUGGER_BAR_MS));
    } catch (cdpErr) {
      // When following tabs, the picture itself comes from the debugger.
      if (isFollowing) throw cdpErr;
      console.warn('CDP attachment failed, continuing video-only:', cdpErr);
      state.collectors.network = 'detached';
      state.collectors.console = 'detached';
      state.collectors.errors = 'detached';
    }
    const pageSize = await getPageSize(tabId);
    // Requested last, because it expires after a few seconds.
    const streamId = await (isFollowing ? getOptionalStreamId(tabId) : getTabStreamId(tabId));

    await ensureOffscreenDocument();
    const offscreenRes = await sendToOffscreen('OFFSCREEN_START', {
      sessionId,
      streamId,
      captureAudio: cachedSettings.captureAudio,
      startedAt,
      timesliceMs: cachedSettings.chunkTimesliceMs,
      mode,
      tabId,
      area,
      pageSize,
    });

    if (!offscreenRes?.ok) {
      throw new Error(offscreenRes?.error || 'Offscreen capture failed to start');
    }
    if (isFollowing) await startScreencast(tabId);
    state.collectors.video = 'active';
    // Events are timed from here, the moment the video begins.
    state.startedAt = Date.now();

    pendingRequests.clear();
    recentErrorHashes.clear();
    switchedWhilePaused = false;
    startEventFlusher();

    state.status = 'recording';
    await persistState();
    // The user may have switched tabs while the recording was starting.
    if (isFollowing) void syncWithActiveTab();
  } catch (err) {
    await cleanUpFailedStart(sessionId, (err as Error).message);
    throw err;
  }
}

function closeFrameChannel() {
  frameChannel?.close();
  frameChannel = null;
}

/** Releases everything a failed start may have opened, so a new one can begin. */
async function cleanUpFailedStart(sessionId: string, lastError: string) {
  stopEventFlusher();
  eventBuffer = [];
  pendingRequests.clear();
  closeFrameChannel();
  await detachDebuggers(state.attachedTabIds);
  try {
    await closeOffscreenDocument();
  } catch (err) {
    console.warn('Failed to close the offscreen document after a failed start', err);
  }
  try {
    await db.sessions.update(sessionId, { status: 'failed', endedAt: Date.now() });
  } catch (err) {
    console.error('Failed to mark the session as failed', err);
  }
  state = { ...structuredClone(INITIAL_STATE), lastError };
  await persistState();
}

async function pauseRecording() {
  if (state.status !== 'recording') return;
  await sendToOffscreen('OFFSCREEN_PAUSE');
  state.status = 'paused';
  state.pausedAt = Date.now();
  state.collectors.video = 'paused';
  await persistState();
}

async function resumeRecording() {
  if (state.status !== 'paused') return;
  await sendToOffscreen('OFFSCREEN_RESUME');
  if (state.pausedAt) {
    state.accumulatedPauseMs += Date.now() - state.pausedAt;
    state.pausedAt = null;
  }
  state.status = 'recording';
  state.collectors.video = 'active';
  if (switchedWhilePaused) logTabSwitch();
  await persistState();
}

/**
 * Several signals can ask for the same stop (closing the tab sends two), so
 * callers share one run. The first caller decides the final status.
 */
function stopRecording(finalStatus: 'completed' | 'interrupted' = 'completed'): Promise<void> {
  stopInFlight ??= finishRecording(finalStatus).finally(() => {
    stopInFlight = null;
  });
  return stopInFlight;
}

async function finishRecording(finalStatus: 'completed' | 'interrupted') {
  // Only wait when needed: otherwise the status must change right away, so that
  // a start requested next is queued instead of rejected.
  if (startInFlight) await startInFlight.catch(() => {});
  if (state.status === 'idle' || !state.sessionId) return;

  const sessionId = state.sessionId;
  const endedAt = Date.now();
  const durationMs = getRelativeTimeMs(endedAt);

  saveUnfinishedRequests(sessionId);
  state.status = 'finalizing';
  await persistState();

  stopEventFlusher();
  await flushEventBuffer();

  let videoStats = {
    totalBytes: state.counters.bytes,
    chunkCount: state.counters.chunks,
    mimeType: 'video/webm',
  };

  try {
    const res = await sendToOffscreen('OFFSCREEN_STOP');
    if (res?.stats) {
      videoStats = res.stats;
    }
  } catch {
    // Offscreen may already be closed
  }

  await closeOffscreenDocument();
  // A tab switch that is still running may be attaching to one more tab.
  await tabSyncQueue;
  closeFrameChannel();
  await detachDebuggers(state.attachedTabIds);

  await db.sessions.update(sessionId, {
    status: finalStatus,
    endedAt,
    durationMs,
    video: {
      mimeType: videoStats.mimeType,
      durationMs,
      totalBytes: videoStats.totalBytes,
      chunkCount: videoStats.chunkCount,
    },
    statistics: {
      networkRequests: state.counters.network,
      consoleMessages: state.counters.console,
      errors: state.counters.errors,
    },
  });

  pendingRequests.clear();
  state = structuredClone(INITIAL_STATE);
  await persistState();
}

function finalizeNetworkEvent(
  sessionId: string,
  requestKey: string,
  req: PendingRequest,
  responseBody?: string,
  responseBodyBase64?: boolean,
  pending = false
) {
  // Already saved by a stop, or replaced by a newer recording.
  if (pendingRequests.get(requestKey) !== req) return;
  pendingRequests.delete(requestKey);

  const now = Date.now();
  const { requestId } = req;
  const payload: NetworkEventPayload = {
    requestId,
    url: req.url,
    method: req.method,
    status: req.status,
    statusText: req.statusText,
    durationMs: req.durationMs,
    resourceType: req.resourceType,
    encodedDataLength: req.encodedDataLength,
    requestHeaders: req.requestHeaders,
    responseHeaders: req.responseHeaders,
    requestBody: req.requestBody,
    responseBody,
    responseBodyBase64,
    redirectFrom: req.redirectFrom,
    pending: pending || undefined,
  };

  state.counters.network += 1;
  scheduleCounterSync();
  enqueueEvent({
    id: `${sessionId}_net_${requestId}_${now}`,
    sessionId,
    timestamp: now,
    relativeTimeMs: req.relativeTimeMs,
    type: 'network',
    payload,
  });
}

function formatStack(callFrames: any[] | undefined, redactParams: boolean): string | undefined {
  return callFrames
    ?.map(
      (f) =>
        `at ${f.functionName || '(anonymous)'} (${redactUrl(f.url || '', redactParams)}:${f.lineNumber}:${f.columnNumber})`
    )
    .join('\n');
}

/** Hung requests are often the ones worth seeing, so keep them when recording stops. */
function saveUnfinishedRequests(sessionId: string) {
  for (const [requestKey, req] of [...pendingRequests]) {
    finalizeNetworkEvent(sessionId, requestKey, req, undefined, undefined, !req.finished);
  }
}

chrome.debugger.onEvent.addListener(async (source, method, params: any) => {
  if (!state.sessionId) {
    await restoreStateIfNeeded();
  }
  const tabId = source.tabId;
  const isCurrentTab = tabId !== undefined && tabId === state.tabId;

  if (method === 'Page.screencastFrame') {
    // The first frames arrive while the recording is still starting.
    if (isCurrentTab && state.status !== 'finalizing') forwardFrame(tabId, params.sessionId, params.data);
    else if (tabId !== undefined) acknowledgeFrame(tabId, params.sessionId);
    return;
  }
  if (!state.sessionId || !isCapturing()) return;

  // During a pause or after a tab switch, only follow requests that began while
  // recording. Without this they would look unfinished when the recording stops.
  const requestKey = getRequestKey(tabId, params?.requestId);
  const isKnownRequest = method.startsWith('Network.') && pendingRequests.has(requestKey);
  if (!(isCurrentTab && state.status === 'recording') && !isKnownRequest) return;

  const sessionId = state.sessionId;
  const now = Date.now();
  const relativeTimeMs = getRelativeTimeMs(now);
  const redactHdrs = cachedSettings?.redactHeaders ?? true;
  const redactParams = cachedSettings?.redactQueryParams ?? true;
  const captureBodies = cachedSettings?.captureNetworkBodies ?? true;
  const maxBodyBytes = (cachedSettings?.maxBodySizeKb ?? 256) * 1024;

  if (method === 'Network.requestWillBeSent') {
    const cleanUrl = redactUrl(params.request.url, redactParams);
    const prev = pendingRequests.get(requestKey);
    const rawPostData: string | undefined = params.request.postData;
    const sanitizedRequestBody =
      captureBodies && rawPostData
        ? redactBody(rawPostData, maxBodyBytes, redactHdrs)
        : undefined;

    pendingRequests.set(requestKey, {
      requestId: params.requestId,
      url: cleanUrl,
      method: params.request.method,
      startedAt: now,
      relativeTimeMs,
      resourceType: params.type,
      requestHeaders: redactHeaders(params.request.headers, redactHdrs),
      requestBody: sanitizedRequestBody,
      redirectFrom: params.redirectResponse ? prev?.url : undefined,
    });
  } else if (method === 'Network.responseReceived') {
    const req = pendingRequests.get(requestKey);
    if (!req) return;
    req.status = params.response.status;
    req.statusText = params.response.statusText;
    req.durationMs = Math.max(0, now - req.startedAt);
    req.resourceType = params.type || req.resourceType;
    req.encodedDataLength = params.response.encodedDataLength;
    req.responseHeaders = redactHeaders(params.response.headers, redactHdrs);
  } else if (method === 'Network.loadingFinished') {
    const req = pendingRequests.get(requestKey);
    if (!req) return;
    req.finished = true;

    const textResourceTypes = new Set(['Fetch', 'XHR', 'Document', 'Script', 'Stylesheet', 'Other']);
    const shouldFetchBody =
      captureBodies &&
      (!req.resourceType || textResourceTypes.has(req.resourceType));

    if (!shouldFetchBody) {
      finalizeNetworkEvent(sessionId, requestKey, req);
      return;
    }

    chrome.debugger
      .sendCommand({ tabId }, 'Network.getResponseBody', { requestId: params.requestId })
      .then((res: any) => {
        if (res?.body) {
          const cleanBody = res.base64Encoded
            ? '[Binary / Base64 Response]'
            : redactBody(res.body, maxBodyBytes, redactHdrs);
          finalizeNetworkEvent(sessionId, requestKey, req, cleanBody, Boolean(res.base64Encoded));
        } else {
          finalizeNetworkEvent(sessionId, requestKey, req);
        }
      })
      .catch(() => {
        finalizeNetworkEvent(sessionId, requestKey, req);
      });
  } else if (method === 'Network.loadingFailed') {
    const req = pendingRequests.get(requestKey);
    pendingRequests.delete(requestKey);

    const payload: NetworkEventPayload = {
      requestId: params.requestId,
      url: req?.url || '[Unknown URL]',
      method: req?.method || 'GET',
      durationMs: req ? Math.max(0, now - req.startedAt) : undefined,
      resourceType: params.type || req?.resourceType,
      failureReason: params.errorText || 'Network failure',
      requestHeaders: req?.requestHeaders,
      requestBody: req?.requestBody,
    };

    state.counters.network += 1;
    scheduleCounterSync();
    enqueueEvent({
      id: `${sessionId}_netfail_${params.requestId}_${now}`,
      sessionId,
      timestamp: now,
      relativeTimeMs: req?.relativeTimeMs ?? relativeTimeMs,
      type: 'network',
      payload,
    });
  } else if (method === 'Runtime.consoleAPICalled') {
    const argsText = (params.args || []).map((arg: any) => {
      if (arg.value !== undefined) return redactString(String(arg.value));
      if (arg.description) return redactString(String(arg.description));
      return `[${arg.type}]`;
    });

    const topFrame = params.stackTrace?.callFrames?.[0];
    const levelMap: Record<string, ConsoleEventPayload['level']> = {
      log: 'log',
      info: 'info',
      warning: 'warning',
      error: 'error',
      debug: 'debug',
      assert: 'error',
      table: 'log',
    };

    const payload: ConsoleEventPayload = {
      level: levelMap[params.type] || 'log',
      message: argsText.join(' '),
      args: argsText,
      sourceUrl: topFrame?.url ? redactUrl(topFrame.url, redactParams) : undefined,
      lineNumber: topFrame?.lineNumber,
      columnNumber: topFrame?.columnNumber,
      stackTrace: formatStack(params.stackTrace?.callFrames, redactParams),
    };

    state.counters.console += 1;
    if (payload.level === 'error') {
      state.counters.errors += 1;
    }
    scheduleCounterSync();
    enqueueEvent({
      id: `${sessionId}_con_${crypto.randomUUID()}`,
      sessionId,
      timestamp: now,
      relativeTimeMs,
      type: 'console',
      payload,
    });
  } else if (method === 'Runtime.exceptionThrown') {
    const details = params.exceptionDetails;
    const msg = redactString(
      details?.exception?.description || details?.text || 'Uncaught runtime exception'
    );
    const dedupeKey = `${msg}:${details?.url}:${details?.lineNumber}`;
    if (recentErrorHashes.has(dedupeKey)) return;
    recentErrorHashes.add(dedupeKey);
    setTimeout(() => recentErrorHashes.delete(dedupeKey), 3000);

    const payload: ExceptionEventPayload = {
      message: msg,
      sourceUrl: details?.url ? redactUrl(details.url, redactParams) : undefined,
      lineNumber: details?.lineNumber,
      columnNumber: details?.columnNumber,
      stackTrace: formatStack(details?.stackTrace?.callFrames, redactParams),
    };

    state.counters.errors += 1;
    scheduleCounterSync();
    enqueueEvent({
      id: `${sessionId}_err_${crypto.randomUUID()}`,
      sessionId,
      timestamp: now,
      relativeTimeMs,
      type: 'exception',
      payload,
    });
  } else if (method === 'Log.entryAdded') {
    const entry = params.entry;
    if (!entry) return;
    const levelMap: Record<string, ConsoleEventPayload['level']> = {
      verbose: 'debug',
      info: 'info',
      warning: 'warning',
      error: 'error',
    };
    const mappedLevel = levelMap[entry.level] || 'log';
    const msg = redactString(entry.text || 'Browser log entry');

    const payload: ConsoleEventPayload = {
      level: mappedLevel,
      message: msg,
      args: [msg],
      sourceUrl: entry.url ? redactUrl(entry.url, redactParams) : undefined,
      lineNumber: entry.lineNumber,
    };

    state.counters.console += 1;
    if (mappedLevel === 'error') {
      state.counters.errors += 1;
    }
    scheduleCounterSync();
    enqueueEvent({
      id: `${sessionId}_log_${crypto.randomUUID()}`,
      sessionId,
      timestamp: now,
      relativeTimeMs,
      type: 'console',
      payload,
    });
  }
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  await restoreStateIfNeeded();
  state.attachedTabIds = state.attachedTabIds.filter((id) => id !== source.tabId);
  if (state.mode === 'active-tab') {
    // The picture depends on the debugger, so cancelling it ends the recording.
    if (isCapturing() && reason === 'canceled_by_user') void stopRecording('interrupted');
    else void syncWithActiveTab();
    return;
  }
  if (source.tabId === state.tabId && isCapturing()) {
    state.collectors.network = 'detached';
    state.collectors.console = 'detached';
    state.collectors.errors = 'detached';
    void persistState();
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await restoreStateIfNeeded();
  // When following the active tab, the recording moves on to the next one instead.
  if (tabId === state.tabId && isCapturing() && state.mode === 'tab') {
    void stopRecording('interrupted');
  }
});

async function onActiveTabMayHaveChanged() {
  await restoreStateIfNeeded();
  if (isCapturing() && state.mode === 'active-tab') await syncWithActiveTab();
}

chrome.windows.onBoundsChanged.addListener(async () => {
  await restoreStateIfNeeded();
  if (!isCapturing() || state.mode !== 'tab' || state.tabId === null) return;
  const { width, height } = await chrome.tabs.get(state.tabId);
  if (width && height) await sendToOffscreen('OFFSCREEN_PAGE_RESIZED', { width, height });
});

chrome.tabs.onActivated.addListener(onActiveTabMayHaveChanged);
chrome.windows.onFocusChanged.addListener(onActiveTabMayHaveChanged);
chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  // A new address can make a page recordable or not, for example when leaving the new tab page.
  if (tab.active && (change.url || change.title || change.status === 'complete')) void onActiveTabMayHaveChanged();
  // The controls disappear with the old page. Wait until the new one has loaded,
  // because some pages break when elements are added earlier.
  if (change.status === 'complete') {
    await restoreStateIfNeeded();
    if (isCapturing() && tabId === state.tabId) await updateControls(tabId, true);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === 'offscreen') return false;

  (async () => {
    try {
      await restoreStateIfNeeded();

      // A late message from an earlier recording must not touch the current one.
      const isStale = !state.sessionId || message.payload?.sessionId !== state.sessionId;
      if (message.type?.startsWith('OFFSCREEN_') && isStale) {
        sendResponse({ ok: true });
        return;
      }

      switch (message.type) {
        case 'GET_RECORDING_STATE':
          sendResponse({ ok: true, state });
          break;
        case 'START_RECORDING':
          await startRecording(message.tabId, {
            mode: message.mode,
            selectArea: message.selectArea,
            bringToFront: Boolean(sender.tab),
          });
          sendResponse({ ok: true, state });
          break;
        case 'POPUP_OPENED':
          await addAudioOfActiveTab();
          sendResponse({ ok: true });
          break;
        case 'PAUSE_RECORDING':
          await pauseRecording();
          sendResponse({ ok: true, state });
          break;
        case 'RESUME_RECORDING':
          await resumeRecording();
          sendResponse({ ok: true, state });
          break;
        case 'STOP_RECORDING':
          await stopRecording('completed');
          sendResponse({ ok: true, state });
          break;
        case 'OFFSCREEN_CHUNK_SAVED': {
          state.counters.chunks += 1;
          state.counters.bytes = message.payload.totalBytes;

          const maxBytes = (cachedSettings?.maxSessionSizeMb || 500) * 1024 * 1024;
          if (state.counters.bytes >= maxBytes) {
            await stopRecording('interrupted');
          } else {
            await persistState();
          }
          sendResponse({ ok: true });
          break;
        }
        case 'OFFSCREEN_STREAM_ENDED':
          await stopRecording('interrupted');
          sendResponse({ ok: true });
          break;
        case 'OFFSCREEN_RECORDER_ERROR':
          state.lastError = message.payload.error;
          await stopRecording('interrupted');
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ ok: false, error: 'Unknown message type' });
      }
    } catch (err) {
      const { message: error, code } = err as Error & { code?: string };
      sendResponse({ ok: false, error, code });
    }
  })();

  return true;
});
