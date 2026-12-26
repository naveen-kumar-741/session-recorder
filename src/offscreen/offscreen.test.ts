import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const saved: any[] = [];
let finishWrite: (() => void) | null = null;
vi.mock('../database/db', () => ({
  db: {
    videoChunks: {
      put: async (chunk: any) => {
        if (finishWrite) await new Promise<void>((resolve) => (finishWrite = resolve));
        saved.push(chunk);
      },
    },
  },
}));

/** Like Chrome's recorder, it loses everything when stopped before `hasEncoded`. */
class FakeMediaRecorder {
  static last: FakeMediaRecorder;
  static isTypeSupported = () => true;
  mimeType = 'video/webm';
  state = 'inactive';
  hasEncoded = false;
  ondataavailable: ((event: any) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() {
    FakeMediaRecorder.last = this;
  }
  start() {
    this.state = 'recording';
  }
  requestData() {
    this.ondataavailable?.({ data: new Blob(this.hasEncoded ? ['data'] : []) });
  }
  stop() {
    this.state = 'inactive';
    this.requestData();
    this.onstop?.();
  }
}

let listener: any;
const send = (type: string, payload?: unknown) =>
  new Promise<any>((resolve) => listener({ target: 'offscreen', type, payload }, {}, resolve));

beforeEach(async () => {
  saved.length = 0;
  finishWrite = null;
  vi.useFakeTimers();
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  const track = { stop: () => {}, onended: null };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] };
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal('chrome', {
    runtime: { onMessage: { addListener: (fn: any) => (listener = fn) }, sendMessage: async () => {} },
  });
  vi.resetModules();
  await import('./offscreen');
  const pageSize = { width: 1000, height: 700 };
  await send('OFFSCREEN_START', { sessionId: 's', streamId: 'x', mode: 'tab', area: null, pageSize, startedAt: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('stopping the recorder', () => {
  it('waits for the first data, so a short recording has a video', async () => {
    const stop = send('OFFSCREEN_STOP');
    await vi.advanceTimersByTimeAsync(1500);
    expect(FakeMediaRecorder.last.state).toBe('recording');
    FakeMediaRecorder.last.hasEncoded = true;
    await vi.advanceTimersByTimeAsync(200);
    expect((await stop).stats.totalBytes).toBeGreaterThan(0);
    expect(saved.length).toBeGreaterThan(0);
  });

  it('gives up after a while when no data arrives', async () => {
    const stop = send('OFFSCREEN_STOP');
    await vi.advanceTimersByTimeAsync(6000);
    expect(await stop).toMatchObject({ ok: true, stats: { totalBytes: 0 } });
  });

  it('responds only once the last chunk is saved', async () => {
    FakeMediaRecorder.last.hasEncoded = true;
    FakeMediaRecorder.last.requestData();
    await vi.advanceTimersByTimeAsync(0);
    finishWrite = () => {};
    let isDone = false;
    const stop = send('OFFSCREEN_STOP').then(() => (isDone = true));
    await vi.advanceTimersByTimeAsync(500);
    expect(isDone).toBe(false);
    finishWrite();
    await stop;
    expect(saved).toHaveLength(2);
  });
});
