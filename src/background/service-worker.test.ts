import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TAB_ID = 1;

const fakeDb = vi.hoisted(() => ({
  sessions: new Map<string, any>(),
  events: [] as any[],
  failNextSessionPut: false,
  showControls: true,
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
    showControls: fakeDb.showControls,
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
    /** Tabs where the user has clicked the extension icon. */
    captureAllowed: true as boolean | number[],
    offscreenMessages: [] as any[],
    badge: '',
    /** What each tab was last told to show; null means the controls were removed. */
    controls: {} as Record<number, any>,
    attachedTabs: new Set<number>(),
    debuggerCommands: [] as { tabId: number; method: string; params: any }[],
    tabs: [
      { id: 1, windowId: 1, active: true, url: 'https://a.com/', title: 'A' },
      { id: 2, windowId: 1, active: false, url: 'https://b.com/?token=abc123', title: 'B' },
      { id: 3, windowId: 1, active: false, url: 'chrome://newtab/', title: 'New Tab' },
    ],
    /** What the user does on the page when asked to select an area. */
    selectArea: async (): Promise<any> => null,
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
        fake.offscreenMessages.push(message);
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
      attach: async ({ tabId }: any) => {
        await tick();
        fake.attachedTabs.add(tabId);
      },
      detach: async ({ tabId }: any) => {
        if (!fake.attachedTabs.delete(tabId)) throw new Error('Debugger is not attached');
      },
      sendCommand: async ({ tabId }: any, method: string, params: any) => {
        fake.debuggerCommands.push({ tabId, method, params });
        return method === 'Network.getResponseBody' ? fake.getResponseBody() : {};
      },
      onEvent: event('debuggerEvent'),
      onDetach: event('debuggerDetach'),
    },
    tabs: {
      get: async (id: number) => fake.tabs.find((tab) => tab.id === id),
      query: async () => fake.tabs.filter((tab) => tab.active),
      update: async (id: number) => activateTab(id),
      onRemoved: event('tabRemoved'),
      onActivated: event('tabActivated'),
      onUpdated: event('tabUpdated'),
    },
    windows: {
      getLastFocused: async () => ({ id: 1 }),
      update: async () => {},
      onFocusChanged: event('windowFocusChanged'),
      onBoundsChanged: event('windowBoundsChanged'),
    },
    scripting: {
      executeScript: async ({ func, args, target }: any) => {
        if (func.name === 'selectAreaOnPage') return [{ result: await fake.selectArea() }];
        if (func.name === 'updateRecordingControls') {
          fake.controls[target.tabId] = args[0];
          return [{}];
        }
        return [{ result: { width: 1000, height: 700 } }];
      },
    },
    action: {
      setBadgeText: async ({ text }: any) => {
        fake.badge = text;
      },
      setBadgeTextColor: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
    tabCapture: {
      getMediaStreamId: ({ targetTabId }: any, callback: (id?: string) => void) => {
        const { captureAllowed } = fake;
        const allowed = Array.isArray(captureAllowed) ? captureAllowed.includes(targetTabId) : captureAllowed;
        fake.api.runtime.lastError = allowed ? undefined : {
              message:
                'Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.',
            };
        callback(allowed ? `stream-${targetTabId}` : undefined);
      },
    },
  };
  return fake;
}

let fake: ReturnType<typeof createFakeChrome>;

function activateTab(id: number) {
  fake.tabs.forEach((tab) => (tab.active = tab.id === id));
  fake.listeners.tabActivated?.({ tabId: id, windowId: 1 });
}

/** Stands in for the channel to the offscreen document. */
class FakeBroadcastChannel {
  static last: FakeBroadcastChannel | null = null;
  posted: any[] = [];
  onmessage: ((event: any) => void) | null = null;
  constructor() {
    FakeBroadcastChannel.last = this;
  }
  postMessage(message: any) {
    this.posted.push(message);
  }
  close() {}
}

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
const cdp = (method: string, params: any, tabId = TAB_ID) => fake.listeners.debuggerEvent({ tabId }, method, params);
const start = (options: any = {}) => send({ type: 'START_RECORDING', tabId: TAB_ID, ...options });
const stop = () => send({ type: 'STOP_RECORDING' });
const getState = async () => (await send({ type: 'GET_RECORDING_STATE' })).state;
const logMessage = (value: string, tabId?: number) =>
  cdp('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value }] }, tabId);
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
  FakeBroadcastChannel.last = null;
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  // 500 ms is the wait for Chrome's debugging bar, which the fake does not have.
  vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => trackTimer(realSetTimeout(fn, ms === 500 ? 0 : ms)));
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

const messagesOf = (type: string) => fake.offscreenMessages.filter((m) => m.type === type).map((m) => m.payload);
const savedMessages = () => fakeDb.events.filter((e) => e.type === 'console').map((e) => e.payload.message);
const savedSwitches = () => fakeDb.events.filter((e) => e.type === 'navigation').map((e) => e.payload);

describe('following the active tab', () => {
  const follow = () => start({ mode: 'active-tab' });
  const switchTo = async (id: number) => {
    activateTab(id);
    await settle();
  };

  it('records only the active tab and marks each switch', async () => {
    fake.captureAllowed = false;
    expect((await follow()).ok).toBe(true);
    await logMessage('A1');
    await logMessage('B in the background', 2);
    await switchTo(2);
    await logMessage('B1', 2);
    await logMessage('A in the background');
    await switchTo(1);
    await logMessage('A2');
    expect((await getState()).tabId).toBe(1);
    await stop();

    expect(savedMessages()).toEqual(['A1', 'B1', 'A2']);
    expect(savedSwitches()).toMatchObject([
      { title: 'B', recorded: true },
      { title: 'A', recorded: true },
    ]);
    expect(JSON.stringify(fakeDb.events)).not.toContain('abc123');
    expect(savedSessions()[0]).toMatchObject({ status: 'completed', statistics: { consoleMessages: 3 } });
    expect(fake.attachedTabs.size).toBe(0);
  });

  it('shows a notice on pages that cannot be recorded, and continues when they can', async () => {
    await follow();
    await switchTo(3);
    expect(messagesOf('OFFSCREEN_SWITCH_TAB').at(-1)).toEqual({ tabId: null, streamId: null });
    expect(fake.attachedTabs.has(3)).toBe(false);
    await logMessage('A in the background');

    Object.assign(fake.tabs[2], { url: 'https://c.com/', title: 'C' });
    fake.listeners.tabUpdated(3, { url: 'https://c.com/' }, fake.tabs[2]);
    await settle();
    await logMessage('C1', 3);
    await stop();

    expect(messagesOf('OFFSCREEN_SWITCH_TAB').at(-1).tabId).toBe(3);
    expect(savedMessages()).toEqual(['C1']);
    expect(savedSwitches()).toMatchObject([{ recorded: false, url: '' }, { recorded: true, title: 'C' }]);
  });

  it('ends on the last tab after switching quickly', async () => {
    await follow();
    activateTab(2);
    activateTab(3);
    activateTab(2);
    await settle();
    expect(await getState()).toMatchObject({ tabId: 2, tabTitle: 'B' });
  });

  it('forwards frames of the active tab only, and always acknowledges them', async () => {
    const frame = (tabId: number, ackId: number) => cdp('Page.screencastFrame', { data: 'jpeg', sessionId: ackId }, tabId);
    const acknowledged = () =>
      fake.debuggerCommands.filter((c) => c.method === 'Page.screencastFrameAck').map((c) => c.params.sessionId);
    const starting = follow();
    await vi.waitFor(() => expect(fake.debuggerCommands.some((c) => c.method === 'Page.startScreencast')).toBe(true));
    await frame(1, 10);
    await starting;
    await switchTo(2);
    await frame(1, 11);
    await frame(2, 12);

    const channel = FakeBroadcastChannel.last!;
    expect(channel.posted.map((m) => [m.tabId, m.ackId])).toEqual([[1, 10], [2, 12]]);
    expect(acknowledged()).toEqual([11]);
    channel.onmessage!({ data: { type: 'drawn', tabId: 2, ackId: 12 } });
    expect(acknowledged()).toEqual([11, 12]);
  });

  it('completes requests that were running during a switch', async () => {
    await follow();
    await sendRequest('r1');
    await switchTo(2);
    // Another tab may use the same request ID.
    await cdp('Network.requestWillBeSent', { requestId: 'r1', type: 'Fetch', request: { url: 'https://b.com/x', method: 'GET', headers: {} } }, 2);
    await receiveResponse('r1');
    await finishRequest('r1');
    await settle();
    await stop();

    expect(savedRequests()).toMatchObject([
      { url: 'https://a.com/r1', status: 200 },
      { url: 'https://b.com/x', pending: true },
    ]);
    expect(savedRequests()[0].pending).toBeUndefined();
  });

  it('continues when the recorded tab is closed', async () => {
    await follow();
    fake.listeners.debuggerDetach({ tabId: 1 }, 'target_closed');
    fake.listeners.tabRemoved(1);
    await switchTo(2);
    expect(await getState()).toMatchObject({ status: 'recording', tabId: 2 });
  });

  it('stops and saves when the user cancels the debugging bar', async () => {
    await follow();
    fake.listeners.debuggerDetach({ tabId: 1 }, 'canceled_by_user');
    await settle();
    expect(savedSessions()[0].status).toBe('interrupted');
  });

  it('does not save the addresses of tabs visited during a pause', async () => {
    await follow();
    await send({ type: 'PAUSE_RECORDING' });
    await switchTo(2);
    await switchTo(1);
    await send({ type: 'RESUME_RECORDING' });
    await stop();
    expect(savedSwitches().map((s) => s.title)).toEqual(['A']);
  });

  it('records sound only where the user has clicked the icon', async () => {
    fake.captureAllowed = [1];
    await follow();
    expect(messagesOf('OFFSCREEN_START')[0].streamId).toBe('stream-1');
    await switchTo(2);
    expect(messagesOf('OFFSCREEN_SWITCH_TAB').at(-1)).toEqual({ tabId: 2, streamId: null });

    fake.captureAllowed = [1, 2];
    await send({ type: 'POPUP_OPENED' });
    expect(messagesOf('OFFSCREEN_SWITCH_AUDIO')).toEqual([{ streamId: 'stream-2' }]);
  });
});

describe('selecting an area', () => {
  const area = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };

  it.each(['tab', 'active-tab'])('records only that area in %s mode', async (mode) => {
    fake.selectArea = async () => area;
    expect((await start({ mode, selectArea: true })).ok).toBe(true);
    expect(messagesOf('OFFSCREEN_START')[0]).toMatchObject({ mode, area });
  });

  it('starts nothing when the user cancels', async () => {
    expect(await start({ selectArea: true })).toMatchObject({ ok: false, code: 'SELECTION_CANCELLED' });
    expect(savedSessions()).toHaveLength(0);
    expect((await start()).ok).toBe(true);
    expect(messagesOf('OFFSCREEN_START')[0].area).toBeNull();
  });

  it('explains why another start is refused in the meantime', async () => {
    let finish = (_: any) => {};
    fake.selectArea = () => new Promise((resolve) => (finish = resolve));
    const first = start({ selectArea: true });
    await settle();
    expect((await start()).error).toContain('Finish selecting the area');
    finish(area);
    expect((await first).ok).toBe(true);
  });
});

describe('showing that a recording is running', () => {
  afterEach(() => {
    fakeDb.showControls = true;
  });

  it('shows controls on the page and a badge until the recording stops', async () => {
    await start();
    await settle();
    expect(fake.controls[1]).toMatchObject({ isPaused: false, area: null });
    expect(fake.badge).toBe('REC');

    await send({ type: 'PAUSE_RECORDING' });
    await settle();
    expect(fake.controls[1]).toMatchObject({ isPaused: true });
    expect(fake.badge).toBe('II');

    await stop();
    await settle();
    expect(fake.controls[1]).toBeNull();
    expect(fake.badge).toBe('');
  });

  it('moves the controls to the active tab', async () => {
    await start({ mode: 'active-tab' });
    await settle();
    activateTab(2);
    await settle();
    expect(fake.controls[1]).toBeNull();
    expect(fake.controls[2]).toMatchObject({ isPaused: false });

    // Nothing can be shown on Chrome's own pages, so the badge has to do.
    activateTab(3);
    await settle();
    expect(fake.controls[2]).toBeNull();
    expect(fake.controls).not.toHaveProperty('3');
    expect(fake.badge).toBe('REC');
  });

  it('shows the controls again after the page was reloaded, but only while recording', async () => {
    const reload = async (id: number) => {
      delete fake.controls[id];
      fake.listeners.tabUpdated(id, { status: 'complete' }, fake.tabs[id - 1]);
      await settle();
    };
    await start();
    await settle();
    await reload(1);
    expect(fake.controls[1]).toMatchObject({ isPaused: false });
    await reload(2);
    expect(fake.controls).not.toHaveProperty('2');

    await stop();
    await reload(1);
    expect(fake.controls).not.toHaveProperty('1');
  });

  it('knows the selected area, to stay out of it', async () => {
    const area = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
    fake.selectArea = async () => area;
    await start({ selectArea: true });
    await settle();
    expect(fake.controls[1].area).toEqual(area);
  });

  it('only shows the badge when the controls are turned off', async () => {
    fakeDb.showControls = false;
    await start();
    await settle();
    expect(fake.controls).toEqual({});
    expect(fake.badge).toBe('REC');
  });

  it('leaves no badge behind when a start fails', async () => {
    fake.captureAllowed = false;
    expect((await start()).ok).toBe(false);
    expect(fake.badge).toBe('');
    expect(fake.controls).toEqual({});
  });
});
