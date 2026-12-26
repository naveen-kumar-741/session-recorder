import { beforeEach, describe, expect, it, vi } from 'vitest';

const TAB_ID = 1;

const fakeDb = vi.hoisted(() => ({
  sessions: new Map<string, any>(),
  events: [] as any[],
  failNextSessionPut: false,
}));

const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const workerTimers = new Set<any>();
const trackTimer = (id: any) => {
  workerTimers.add(id);
  return id;
};

const tick = () => new Promise<void>((resolve) => realSetTimeout(resolve, 0));

vi.mock('../database/db', () => ({
  db: {
    sessions: {
      put: async (session: any) => {
        await tick();
        if (fakeDb.failNextSessionPut) {
          fakeDb.failNextSessionPut = false;
          throw new Error('Quota exceeded');
        }
        fakeDb.sessions.set(session.id, { ...session });
      },
      update: async (id: string, patch: any) => {
        await tick();
        if (fakeDb.sessions.has(id)) fakeDb.sessions.set(id, { ...fakeDb.sessions.get(id), ...patch });
      },
    },
    events: {
      bulkPut: async (batch: any[]) => {
        await tick();
        fakeDb.events.push(...batch);
      },
    },
  },
  getSettings: async () => ({
    id: 'default',
    captureAudio: true,
    captureNetworkBodies: true,
    maxBodySizeKb: 256,
    redactHeaders: true,
    redactQueryParams: true,
    blockedDomains: [],
    maxSessionSizeMb: 500,
    chunkTimesliceMs: 2000,
  }),
}));

/** Stands in for the parts of the `chrome` API that the service worker uses. */
function createFakeChrome() {
  const listeners: Record<string, (...args: any[]) => any> = {};
  const event = (name: string) => ({ addListener: (fn: any) => (listeners[name] = fn) });
  const storage: Record<string, any> = {};
  const fake = {
    listeners,
    offscreenOpen: false,
    offscreenCommands: [] as string[],
    captureAllowed: true,
    getResponseBody: async (): Promise<any> => ({ body: 'ok', base64Encoded: false }),
    api: {} as any,
  };
  fake.api = {
    storage: {
      session: {
        set: async (values: any) => {
          const copy = structuredClone(values);
          await tick();
          Object.assign(storage, copy);
        },
        get: async (key: string) => {
          await tick();
          return structuredClone({ [key]: storage[key] });
        },
      },
    },
    runtime: {
      ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
      lastError: undefined as { message: string } | undefined,
      onMessage: event('message'),
      getContexts: async () => (fake.offscreenOpen ? [{}] : []),
      sendMessage: async (message: any) => {
        if (message.target !== 'offscreen') return undefined;
        fake.offscreenCommands.push(message.type);
        await tick();
        if (!fake.offscreenOpen) throw new Error('Receiving end does not exist');
        const stats = { totalBytes: 999, chunkCount: 3, mimeType: 'video/webm' };
        return message.type === 'OFFSCREEN_STOP' ? { ok: true, stats } : { ok: true };
      },
    },
    offscreen: {
      Reason: {},
      createDocument: async () => {
        fake.offscreenOpen = true;
      },
      closeDocument: async () => {
        fake.offscreenOpen = false;
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_target: any, method: string) =>
        method === 'Network.getResponseBody' ? fake.getResponseBody() : {},
      onEvent: event('debuggerEvent'),
      onDetach: event('debuggerDetach'),
    },
    tabs: {
      get: async (id: number) => ({ id, url: 'https://a.com/', title: 'A' }),
      onRemoved: event('tabRemoved'),
    },
    tabCapture: {
      getMediaStreamId: (_options: any, callback: (id?: string) => void) => {
        fake.api.runtime.lastError = fake.captureAllowed ? undefined : {
              message:
                'Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.',
            };
        callback(fake.captureAllowed ? 'stream' : undefined);
      },
    },
  };
  return fake;
}

let fake: ReturnType<typeof createFakeChrome>;

/**
 * Loads a fresh copy of the service worker, as Chrome does when it wakes one up.
 * The previous copy's timers die with it, so they cannot leak into later tests.
 */
async function loadWorker() {
  workerTimers.forEach((id) => clearTimeout(id));
  workerTimers.clear();
  vi.resetModules();
  await import('./service-worker');
}

const send = (message: any) =>
  new Promise<any>((resolve) => fake.listeners.message(message, {}, (response: any) => resolve(structuredClone(response))));
const cdp = (method: string, params: any) => fake.listeners.debuggerEvent({ tabId: TAB_ID }, method, params);
const start = () => send({ type: 'START_RECORDING', tabId: TAB_ID });
const stop = () => send({ type: 'STOP_RECORDING' });
const getState = async () => (await send({ type: 'GET_RECORDING_STATE' })).state;
const logMessage = (value: string) => cdp('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value }] });
const sendRequest = (requestId: string, request: any = {}) =>
  cdp('Network.requestWillBeSent', {
    requestId,
    type: 'Fetch',
    request: { url: `https://a.com/${requestId}`, method: 'GET', headers: {}, ...request },
  });
const receiveResponse = (requestId: string) =>
  cdp('Network.responseReceived', { requestId, type: 'Fetch', response: { status: 200, statusText: 'OK', headers: {} } });
const finishRequest = (requestId: string) => cdp('Network.loadingFinished', { requestId });

const settle = async () => {
  for (let i = 0; i < 20; i++) await tick();
};
const savedSessions = () => [...fakeDb.sessions.values()];
const savedRequests = () => fakeDb.events.filter((e) => e.type === 'network').map((e) => e.payload);

beforeEach(async () => {
  fakeDb.sessions.clear();
  fakeDb.events.length = 0;
  fakeDb.failNextSessionPut = false;
  fake = createFakeChrome();
  vi.stubGlobal('chrome', fake.api);
  vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => trackTimer(realSetTimeout(fn, ms)));
  vi.stubGlobal('setInterval', (fn: () => void, ms?: number) => trackTimer(realSetInterval(fn, ms)));
  await loadWorker();
});

describe('counts', () => {
  it('match the saved events when the popup keeps asking for the state', async () => {
    await start();
    for (let i = 0; i < 10; i++) {
      await logMessage(`message ${i}`);
      await getState();
    }
    await stop();

    expect(fakeDb.events).toHaveLength(10);
    expect(savedSessions()[0].statistics.consoleMessages).toBe(10);
  });

  it('include failed requests', async () => {
    await start();
    await sendRequest('r1');
    await cdp('Network.loadingFailed', { requestId: 'r1', errorText: 'net::ERR_FAILED' });
    expect((await getState()).counters.network).toBe(1);
    await stop();

    expect(savedSessions()[0].statistics.networkRequests).toBe(1);
  });

  it('continue after the service worker restarts', async () => {
    await start();
    await logMessage('before');
    const { sessionId } = await getState();
    await send({ type: 'OFFSCREEN_CHUNK_SAVED', payload: { sessionId, totalBytes: 10 } });

    await loadWorker();
    await Promise.all([logMessage('after 1'), logMessage('after 2')]);
    expect((await getState()).counters.console).toBe(3);
  });
});

describe('stopping', () => {
  it('keeps the stats when closing the tab sends two stop signals', async () => {
    await start();
    const { sessionId } = await getState();
    for (let i = 0; i < 5; i++) await logMessage(`message ${i}`);

    fake.listeners.tabRemoved(TAB_ID);
    await send({ type: 'OFFSCREEN_STREAM_ENDED', payload: { sessionId } });
    await settle();

    const [session] = savedSessions();
    expect(session.status).toBe('interrupted');
    expect(session.statistics.consoleMessages).toBe(5);
    expect(session.video.totalBytes).toBe(999);
    expect(fake.offscreenCommands.filter((c) => c === 'OFFSCREEN_STOP')).toHaveLength(1);
  });

  it('stops when the tab closes after the service worker restarted', async () => {
    await start();
    await loadWorker();
    fake.listeners.tabRemoved(TAB_ID);
    await settle();

    expect(savedSessions()[0].status).toBe('interrupted');
  });

  it('finishes saving before a new recording starts', async () => {
    await start();
    await logMessage('first');
    const stopping = stop();
    const restarted = await start();
    await stopping;

    expect(restarted.ok).toBe(true);
    expect((await getState()).status).toBe('recording');
    const [first, second] = savedSessions();
    expect(first).toMatchObject({ status: 'completed', statistics: { consoleMessages: 1 } });
    expect(second.status).toBe('recording');
  });

  it('ignores late recorder messages from an earlier recording', async () => {
    await start();
    const { sessionId: oldId } = await getState();
    await stop();
    await send({ type: 'OFFSCREEN_CHUNK_SAVED', payload: { sessionId: null, totalBytes: 10 } });
    expect((await getState()).counters.chunks).toBe(0);

    await start();
    await send({ type: 'OFFSCREEN_CHUNK_SAVED', payload: { sessionId: oldId, totalBytes: 10 ** 12 } });
    await send({ type: 'OFFSCREEN_STREAM_ENDED', payload: { sessionId: oldId } });
    const state = await getState();
    expect(state.status).toBe('recording');
    expect(state.counters.bytes).toBe(0);
  });
});

describe('unfinished requests', () => {
  it('are saved as pending when recording stops', async () => {
    await start();
    await sendRequest('hung');
    await sendRequest('streaming');
    await receiveResponse('streaming');
    await stop();

    expect(savedRequests()).toMatchObject([
      { url: 'https://a.com/hung', pending: true },
      { url: 'https://a.com/streaming', status: 200, pending: true },
    ]);
    expect(savedSessions()[0].statistics.networkRequests).toBe(2);
  });

  it('are not marked pending when only the body was still loading', async () => {
    let deliverBody = (_: any) => {};
    fake.getResponseBody = () => new Promise((resolve) => (deliverBody = resolve));
    await start();
    await sendRequest('r1');
    await receiveResponse('r1');
    await finishRequest('r1');
    await stop();
    deliverBody({ body: 'late' });
    await settle();

    expect(savedRequests()).toHaveLength(1);
    expect(savedRequests()[0]).toMatchObject({ status: 200 });
    expect(savedRequests()[0].pending).toBeUndefined();
    expect((await getState()).counters.network).toBe(0);
  });

  it('are completed, not pending, when they finish during a pause', async () => {
    await start();
    await sendRequest('r1');
    await send({ type: 'PAUSE_RECORDING' });
    await receiveResponse('r1');
    await finishRequest('r1');
    await sendRequest('started-while-paused');
    await logMessage('logged while paused');
    await settle();
    await stop();

    expect(fakeDb.events).toHaveLength(1);
    expect(savedRequests()[0]).toMatchObject({ url: 'https://a.com/r1', status: 200, responseBody: 'ok' });
    expect(savedRequests()[0].pending).toBeUndefined();
  });
});

describe('a failed start', () => {
  it('returns to idle, closes the recorder and stays marked as failed', async () => {
    const { sendMessage } = fake.api.runtime;
    fake.api.runtime.sendMessage = async (message: any) =>
      message.type === 'OFFSCREEN_START' ? { ok: false, error: 'No stream' } : sendMessage(message);

    expect(await start()).toMatchObject({ ok: false, error: 'No stream' });
    expect(await getState()).toMatchObject({ status: 'idle', sessionId: null });
    expect(fake.offscreenOpen).toBe(false);

    await stop();
    expect(savedSessions()[0].status).toBe('failed');

    fake.api.runtime.sendMessage = sendMessage;
    expect((await start()).ok).toBe(true);
  });

  it('explains what to do when Chrome has not granted access to the tab', async () => {
    fake.captureAllowed = false;
    const response = await start();
    expect(response).toMatchObject({ ok: false, code: 'TAB_NOT_ACTIVATED' });
    expect(response.error).toContain('click the Session Recorder icon');
    expect(await getState()).toMatchObject({ status: 'idle', sessionId: null });
    expect(savedSessions()).toHaveLength(0);

    fake.captureAllowed = true;
    expect((await start()).ok).toBe(true);
  });

  it('does not block later recordings when the session cannot be saved', async () => {
    fakeDb.failNextSessionPut = true;
    expect((await start()).error).toBe('Quota exceeded');
    expect((await start()).ok).toBe(true);
  });

  it('caused by a double click leaves the first recording running', async () => {
    const [first, second] = await Promise.all([start(), start()]);
    expect([first.ok, second.ok]).toEqual([true, false]);
    expect((await getState()).status).toBe('recording');
    expect(fake.offscreenOpen).toBe(true);
    expect(savedSessions()).toHaveLength(1);
  });
});

describe('saved events', () => {
  it('do not contain passwords from form logins or tokens from stack trace URLs', async () => {
    await start();
    await sendRequest('login', { method: 'POST', postData: 'user=ann&password=hunter2' });
    await cdp('Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'Boom',
        stackTrace: {
          callFrames: [{ functionName: 'f', url: 'https://a.com/?token=abc123', lineNumber: 1, columnNumber: 2 }],
        },
      },
    });
    await stop();

    expect(fakeDb.events).toHaveLength(2);
    expect(JSON.stringify(fakeDb.events)).not.toMatch(/hunter2|abc123/);
  });
});
