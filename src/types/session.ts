export const SCHEMA_VERSION = 1;

/** Error code: Chrome needs the user to open the extension on the tab before it can be recorded. */
export const TAB_NOT_ACTIVATED = 'TAB_NOT_ACTIVATED';

/** Error code: the user cancelled the area selection, so nothing needs to be reported. */
export const SELECTION_CANCELLED = 'SELECTION_CANCELLED';

/** `active-tab` moves the recording along when the user switches tabs. */
export type CaptureMode = 'tab' | 'active-tab';

/**
 * The part of the page to record. All four values are fractions of the viewport
 * *width*. The top left corner of a page stays in place when the viewport gets
 * shorter (as when Chrome shows its debugging bar), so the area does too.
 */
export interface CaptureArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type RecordingStatus =
  | 'idle'
  | 'initializing'
  | 'recording'
  | 'paused'
  | 'finalizing'
  | 'completed'
  | 'interrupted'
  | 'failed';

export interface CollectorStatus {
  video: 'idle' | 'active' | 'paused' | 'stopped' | 'error';
  network: 'idle' | 'active' | 'detached' | 'error';
  console: 'idle' | 'active' | 'detached' | 'error';
  errors: 'idle' | 'active' | 'detached' | 'error';
}

export interface Session {
  id: string;
  schemaVersion: number;
  name: string;
  description?: string;
  status: Exclude<RecordingStatus, 'idle' | 'initializing' | 'finalizing'>;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  tab: {
    id: number;
    initialUrl: string;
    initialTitle: string;
  };
  video: {
    mimeType: string;
    durationMs: number;
    totalBytes: number;
    chunkCount: number;
  };
  statistics: {
    networkRequests: number;
    consoleMessages: number;
    errors: number;
  };
  imported?: boolean;
}

export type EventType = 'network' | 'console' | 'exception' | 'navigation' | 'lifecycle';

export interface SessionEvent<T = unknown> {
  id: string;
  sessionId: string;
  timestamp: number;
  relativeTimeMs: number;
  type: EventType;
  payload: T;
}

export interface NetworkEventPayload {
  requestId: string;
  url: string;
  method: string;
  status?: number;
  statusText?: string;
  durationMs?: number;
  resourceType?: string;
  failureReason?: string;
  encodedDataLength?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  responseBodyBase64?: boolean;
  redirectFrom?: string;
  /** The request had not finished when capture ended. */
  pending?: boolean;
}

export interface ConsoleEventPayload {
  level: 'log' | 'info' | 'warning' | 'error' | 'debug';
  message: string;
  args?: string[];
  sourceUrl?: string;
  lineNumber?: number;
  columnNumber?: number;
  stackTrace?: string;
}

export interface ExceptionEventPayload {
  message: string;
  sourceUrl?: string;
  lineNumber?: number;
  columnNumber?: number;
  stackTrace?: string;
  unhandledRejection?: boolean;
}

/** Marks the point where a recording moved to another tab. */
export interface NavigationEventPayload {
  title: string;
  url: string;
  /** False for pages that cannot be recorded, such as Chrome's own. */
  recorded: boolean;
}

export interface VideoChunk {
  id: string;
  sessionId: string;
  sequence: number;
  timestamp: number;
  relativeTimeMs: number;
  blob: Blob;
  sizeBytes: number;
}

export interface ExtensionSettings {
  id: 'default';
  captureAudio: boolean;
  captureNetworkBodies: boolean;
  maxBodySizeKb: number;
  redactHeaders: boolean;
  redactQueryParams: boolean;
  blockedDomains: string[];
  maxSessionSizeMb: number;
  chunkTimesliceMs: number;
  /** Show the recording status with Pause and Stop buttons on the recorded page. */
  showControls: boolean;
}

export interface ActiveRecordingState {
  status: RecordingStatus;
  sessionId: string | null;
  mode: CaptureMode;
  /** The tab being recorded. Null while the active tab cannot be recorded. */
  tabId: number | null;
  /** The part of the page being recorded, or null for the whole page. */
  area: CaptureArea | null;
  /** Every tab the debugger is attached to. */
  attachedTabIds: number[];
  tabTitle: string;
  tabUrl: string;
  startedAt: number;
  pausedAt: number | null;
  accumulatedPauseMs: number;
  collectors: CollectorStatus;
  counters: {
    network: number;
    console: number;
    errors: number;
    chunks: number;
    bytes: number;
  };
  lastError?: string;
}
