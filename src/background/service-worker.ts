import { db, getSettings } from '../database/db';
import {
  SCHEMA_VERSION,
  TAB_NOT_ACTIVATED,
  type ActiveRecordingState,
  type ConsoleEventPayload,
  type ExceptionEventPayload,
  type ExtensionSettings,
  type NetworkEventPayload,
  type Session,
  type SessionEvent,
} from '../types/session';
import { isDomainBlocked, redactBody, redactHeaders, redactString, redactUrl } from '../utils/redaction';

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';

const INITIAL_STATE: ActiveRecordingState = {
  status: 'idle',
  sessionId: null,
  tabId: null,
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

interface PendingRequest {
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

const pendingRequests = new Map<string, PendingRequest>();
const recentErrorHashes = new Set<string>();

let counterSyncTimer: ReturnType<typeof setTimeout> | null = null;

async function persistState() {
  if (counterSyncTimer) {
    clearTimeout(counterSyncTimer);
    counterSyncTimer = null;
  }
  await chrome.storage.session.set({ activeRecordingState: state });
  broadcastState();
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
  await chrome.debugger.sendCommand(target, 'Network.enable', {
    maxTotalBufferSize: 10 * 1024 * 1024,
    maxResourceBufferSize: 2 * 1024 * 1024,
  });
  await chrome.debugger.sendCommand(target, 'Runtime.enable');
  await chrome.debugger.sendCommand(target, 'Log.enable');
}

async function detachDebugger(tabId: number) {
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Already detached
  }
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

async function startRecording(tabId: number) {
  if (startInFlight || isCapturing()) {
    throw new Error('A recording is already in progress.');
  }
  startInFlight = beginRecording(tabId).finally(() => {
    startInFlight = null;
  });
  return startInFlight;
}

async function beginRecording(tabId: number) {
  // Let a previous recording finish saving, or its cleanup would reset this one.
  await stopInFlight?.catch(() => {});

  cachedSettings = await getSettings();
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://')) {
    throw new Error('Cannot record internal Chrome pages. Switch to a standard web page.');
  }

  if (isDomainBlocked(tab.url, cachedSettings.blockedDomains)) {
    throw new Error('This domain is blocked in privacy settings.');
  }

  // Ask before creating a session, so a refusal does not leave an empty one behind.
  const streamId = await getTabStreamId(tabId);

  const sessionId = `sess_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const startedAt = Date.now();

  state = {
    status: 'initializing',
    sessionId,
    tabId,
    tabTitle: tab.title || 'Untitled Tab',
    tabUrl: redactUrl(tab.url, cachedSettings.redactQueryParams),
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

    await ensureOffscreenDocument();
    const offscreenRes = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START',
      payload: {
        sessionId,
        streamId,
        captureAudio: cachedSettings.captureAudio,
        startedAt,
        timesliceMs: cachedSettings.chunkTimesliceMs,
      },
    });

    if (!offscreenRes?.ok) {
      throw new Error(offscreenRes?.error || 'Offscreen capture failed to start');
    }
    state.collectors.video = 'active';

    try {
      await attachDebugger(tabId);
      state.collectors.network = 'active';
      state.collectors.console = 'active';
      state.collectors.errors = 'active';
    } catch (cdpErr) {
      console.warn('CDP attachment failed, continuing video-only:', cdpErr);
      state.collectors.network = 'detached';
      state.collectors.console = 'detached';
      state.collectors.errors = 'detached';
    }

    pendingRequests.clear();
    recentErrorHashes.clear();
    startEventFlusher();

    state.status = 'recording';
    await persistState();
  } catch (err) {
    await cleanUpFailedStart(sessionId, tabId, (err as Error).message);
    throw err;
  }
}

/** Releases everything a failed start may have opened, so a new one can begin. */
async function cleanUpFailedStart(sessionId: string, tabId: number, lastError: string) {
  stopEventFlusher();
  eventBuffer = [];
  pendingRequests.clear();
  await detachDebugger(tabId);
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
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_PAUSE' });
  state.status = 'paused';
  state.pausedAt = Date.now();
  state.collectors.video = 'paused';
  await persistState();
}

async function resumeRecording() {
  if (state.status !== 'paused') return;
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_RESUME' });
  if (state.pausedAt) {
    state.accumulatedPauseMs += Date.now() - state.pausedAt;
    state.pausedAt = null;
  }
  state.status = 'recording';
  state.collectors.video = 'active';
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
  const tabId = state.tabId;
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
    const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_STOP' });
    if (res?.stats) {
      videoStats = res.stats;
    }
  } catch {
    // Offscreen may already be closed
  }

  await closeOffscreenDocument();
  if (tabId !== null) {
    await detachDebugger(tabId);
  }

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
  requestId: string,
  req: PendingRequest,
  responseBody?: string,
  responseBodyBase64?: boolean,
  pending = false
) {
  // Already saved by a stop, or replaced by a newer recording.
  if (pendingRequests.get(requestId) !== req) return;
  pendingRequests.delete(requestId);

  const now = Date.now();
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
  for (const [requestId, req] of [...pendingRequests]) {
    finalizeNetworkEvent(sessionId, requestId, req, undefined, undefined, !req.finished);
  }
}

chrome.debugger.onEvent.addListener(async (source, method, params: any) => {
  if (!state.sessionId) {
    await restoreStateIfNeeded();
  }
  if (!state.sessionId || source.tabId !== state.tabId || !isCapturing()) return;
  // While paused, only follow requests that began before the pause. Without this
  // they would look unfinished when the recording stops.
  if (state.status === 'paused' && !(method.startsWith('Network.') && pendingRequests.has(params?.requestId))) {
    return;
  }

  const sessionId = state.sessionId;
  const tabId = state.tabId;
  const now = Date.now();
  const relativeTimeMs = getRelativeTimeMs(now);
  const redactHdrs = cachedSettings?.redactHeaders ?? true;
  const redactParams = cachedSettings?.redactQueryParams ?? true;
  const captureBodies = cachedSettings?.captureNetworkBodies ?? true;
  const maxBodyBytes = (cachedSettings?.maxBodySizeKb ?? 256) * 1024;

  if (method === 'Network.requestWillBeSent') {
    const cleanUrl = redactUrl(params.request.url, redactParams);
    const prev = pendingRequests.get(params.requestId);
    const rawPostData: string | undefined = params.request.postData;
    const sanitizedRequestBody =
      captureBodies && rawPostData
        ? redactBody(rawPostData, maxBodyBytes, redactHdrs)
        : undefined;

    pendingRequests.set(params.requestId, {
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
    const req = pendingRequests.get(params.requestId);
    if (!req) return;
    req.status = params.response.status;
    req.statusText = params.response.statusText;
    req.durationMs = Math.max(0, now - req.startedAt);
    req.resourceType = params.type || req.resourceType;
    req.encodedDataLength = params.response.encodedDataLength;
    req.responseHeaders = redactHeaders(params.response.headers, redactHdrs);
  } else if (method === 'Network.loadingFinished') {
    const req = pendingRequests.get(params.requestId);
    if (!req) return;
    req.finished = true;

    const textResourceTypes = new Set(['Fetch', 'XHR', 'Document', 'Script', 'Stylesheet', 'Other']);
    const shouldFetchBody =
      captureBodies &&
      tabId !== null &&
      (!req.resourceType || textResourceTypes.has(req.resourceType));

    if (!shouldFetchBody) {
      finalizeNetworkEvent(sessionId, params.requestId, req);
      return;
    }

    chrome.debugger
      .sendCommand({ tabId }, 'Network.getResponseBody', { requestId: params.requestId })
      .then((res: any) => {
        if (res?.body) {
          const cleanBody = res.base64Encoded
            ? '[Binary / Base64 Response]'
            : redactBody(res.body, maxBodyBytes, redactHdrs);
          finalizeNetworkEvent(sessionId, params.requestId, req, cleanBody, Boolean(res.base64Encoded));
        } else {
          finalizeNetworkEvent(sessionId, params.requestId, req);
        }
      })
      .catch(() => {
        finalizeNetworkEvent(sessionId, params.requestId, req);
      });
  } else if (method === 'Network.loadingFailed') {
    const req = pendingRequests.get(params.requestId);
    pendingRequests.delete(params.requestId);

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

chrome.debugger.onDetach.addListener(async (source) => {
  await restoreStateIfNeeded();
  if (source.tabId === state.tabId && isCapturing()) {
    state.collectors.network = 'detached';
    state.collectors.console = 'detached';
    state.collectors.errors = 'detached';
    void persistState();
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await restoreStateIfNeeded();
  if (tabId === state.tabId && isCapturing()) {
    void stopRecording('interrupted');
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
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
          await startRecording(message.tabId);
          sendResponse({ ok: true, state });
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
