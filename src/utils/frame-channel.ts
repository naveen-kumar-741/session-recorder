/**
 * Carries page frames from the service worker to the offscreen document. Unlike
 * `chrome.runtime.sendMessage`, it does not also deliver them to the popup and dashboard.
 */
export const FRAME_CHANNEL = 'session-recorder-frames';

export type FrameMessage =
  | { type: 'frame'; tabId: number; ackId: number; data: string }
  /** Sent after drawing, so Chrome never produces frames faster than they are used. */
  | { type: 'drawn'; tabId: number; ackId: number };
