import { describe, expect, it } from 'vitest';
import { cropFrame, fitInside, toVideoSize } from './geometry';

describe('cropFrame', () => {
  // 400 × 300 at (200, 150) in a viewport that is 1000 wide.
  const area = { x: 0.2, y: 0.15, width: 0.4, height: 0.3 };

  it('uses the whole frame without an area', () => {
    expect(cropFrame(null, { width: 1000, height: 700 })).toEqual({ x: 0, y: 0, width: 1000, height: 700 });
  });

  it('stays in place when the viewport gets shorter', () => {
    const expected = { x: 200, y: 150, width: 400, height: 300 };
    expect(cropFrame(area, { width: 1000, height: 700 })).toEqual(expected);
    expect(cropFrame(area, { width: 1000, height: 640 })).toEqual(expected);
  });

  it('scales with high-density screens', () => {
    expect(cropFrame(area, { width: 2000, height: 1400 })).toEqual({ x: 400, y: 300, width: 800, height: 600 });
  });

  it('moves an area that no longer fits into view', () => {
    expect(cropFrame(area, { width: 1000, height: 350 })).toEqual({ x: 200, y: 50, width: 400, height: 300 });
    expect(cropFrame(area, { width: 1000, height: 200 })).toEqual({ x: 200, y: 0, width: 400, height: 200 });
  });
});

describe('cropFrame with bars around the page', () => {
  it('leaves the bars out', () => {
    // A 1000 × 500 page in a 1000 × 700 frame has bars of 100 above and below.
    const page = { width: 1000, height: 500 };
    const frame = { width: 1000, height: 700 };
    expect(cropFrame(null, frame, page)).toEqual({ x: 0, y: 100, width: 1000, height: 500 });
    expect(cropFrame({ x: 0.2, y: 0.15, width: 0.4, height: 0.3 }, frame, page)).toEqual({
      x: 200,
      y: 250,
      width: 400,
      height: 300,
    });
  });
});

describe('toVideoSize', () => {
  it('returns even sides', () => {
    expect(toVideoSize({ width: 401, height: 299.4 })).toEqual({ width: 402, height: 300 });
  });

  it('limits large pages', () => {
    expect(toVideoSize({ width: 3840, height: 2160 })).toEqual({ width: 1920, height: 1080 });
  });
});

describe('fitInside', () => {
  it('centers without stretching', () => {
    expect(fitInside({ width: 500, height: 500 }, { width: 1000, height: 600 })).toEqual({
      x: 200,
      y: 0,
      width: 600,
      height: 600,
    });
  });
});
