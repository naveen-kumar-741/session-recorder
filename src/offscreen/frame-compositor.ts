import type { CaptureArea } from '../types/session';
import { cropFrame, fitInside, toVideoSize, type Size } from './geometry';

const REPEAT_AFTER_MS = 500;

/**
 * Turns frames from changing sources into one video track with a fixed size,
 * so a recording can be cropped and can move between tabs.
 *
 * It writes frames to a track generator instead of using `canvas.captureStream()`,
 * because an offscreen document is never painted.
 */
export class FrameCompositor {
  readonly track: MediaStreamVideoTrack;
  private readonly writer: WritableStreamDefaultWriter<VideoFrame>;
  private readonly repeatTimer: ReturnType<typeof setInterval>;
  private canvas: OffscreenCanvas | null = null;
  private context: OffscreenCanvasRenderingContext2D | null = null;
  private lastEmittedAt = 0;
  private isWaitingForEncoder = false;

  constructor(private readonly area: CaptureArea | null) {
    const generator = new MediaStreamTrackGenerator({ kind: 'video' });
    this.track = generator;
    this.writer = generator.writable.getWriter();
    // Pages that do not change send no frames; repeating the last one keeps the
    // video as long as the recording.
    this.repeatTimer = setInterval(() => {
      if (performance.now() - this.lastEmittedAt >= REPEAT_AFTER_MS) this.emit();
    }, REPEAT_AFTER_MS);
  }

  draw(image: CanvasImageSource, frame: Size, page?: Size) {
    const crop = cropFrame(this.area, frame, page);
    if (!this.canvas) {
      const { width, height } = toVideoSize(crop);
      this.canvas = new OffscreenCanvas(width, height);
      // `willReadFrequently` keeps the canvas in main memory, where the encoder needs it.
      this.context = this.canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    }
    if (!this.context) return;
    const target = fitInside(crop, this.canvas);
    this.context.fillStyle = '#000';
    this.context.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.context.drawImage(
      image,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      target.x,
      target.y,
      target.width,
      target.height
    );
    this.emit();
  }

  /** Replaces the picture with a message, for pages that must not be recorded. */
  showNotice(text: string) {
    if (!this.canvas || !this.context) return;
    const { width, height } = this.canvas;
    this.context.fillStyle = '#0f172a';
    this.context.fillRect(0, 0, width, height);
    this.context.fillStyle = '#cbd5e1';
    this.context.font = `${Math.max(12, Math.round(width / 40))}px system-ui, sans-serif`;
    this.context.textAlign = 'center';
    this.context.textBaseline = 'middle';
    this.context.fillText(text, width / 2, height / 2, width * 0.9);
    this.emit();
  }

  /** Adds a closing frame, so the video lasts until the moment of the stop. */
  finish() {
    clearInterval(this.repeatTimer);
    this.emit();
  }

  close() {
    clearInterval(this.repeatTimer);
    this.canvas = null;
    this.context = null;
    this.writer.close().catch(() => {});
  }

  private emit() {
    if (!this.canvas) return;
    if ((this.writer.desiredSize ?? 0) <= 0) {
      // The encoder is behind. Queued frames would pile up in memory, so only
      // send the newest picture once there is room.
      if (this.isWaitingForEncoder) return;
      this.isWaitingForEncoder = true;
      this.writer.ready
        .then(() => {
          this.isWaitingForEncoder = false;
          this.emit();
        })
        .catch(() => {});
      return;
    }
    const now = performance.now();
    this.lastEmittedAt = now;
    const frame = new VideoFrame(this.canvas, { timestamp: Math.round(now * 1000), alpha: 'discard' });
    this.writer.write(frame).catch(() => frame.close());
  }
}
