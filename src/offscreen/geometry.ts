import type { CaptureArea } from '../types/session';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

/** Longest side of a recorded video. */
export const MAX_VIDEO_SIDE = 1920;

/**
 * The part of a frame to record. An area that no longer fits is moved into view.
 *
 * A captured tab always fills a frame of the same size, so there are bars around
 * the page once its shape changes. Pass the page's size to leave them out.
 */
export function cropFrame(area: CaptureArea | null, frame: Size, page: Size = frame): Rect {
  const content = fitInside(page, frame);
  if (!area) return content;
  // Every value is a fraction of the viewport width; see CaptureArea.
  const width = Math.min(area.width * content.width, content.width);
  const height = Math.min(area.height * content.width, content.height);
  return {
    x: content.x + Math.max(0, Math.min(area.x * content.width, content.width - width)),
    y: content.y + Math.max(0, Math.min(area.y * content.width, content.height - height)),
    width,
    height,
  };
}

/** Limits the longest side, and makes both sides even because H.264 requires it. */
export function toVideoSize(size: Size, maxSide = MAX_VIDEO_SIDE): Size {
  const scale = Math.min(1, maxSide / Math.max(size.width, size.height));
  const toEven = (value: number) => Math.max(2, Math.round((value * scale) / 2) * 2);
  return { width: toEven(size.width), height: toEven(size.height) };
}

/** Centers a crop in the output without stretching it. */
export function fitInside(crop: Size, output: Size): Rect {
  const scale = Math.min(output.width / crop.width, output.height / crop.height);
  const width = crop.width * scale;
  const height = crop.height * scale;
  return { x: (output.width - width) / 2, y: (output.height - height) / 2, width, height };
}
