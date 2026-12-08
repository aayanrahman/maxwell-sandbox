/** CPU raster ops. The same functions fill preset grids and live brush stamps. */

export interface DirtyRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  touched: boolean;
}

function emptyDirty(): DirtyRect {
  return { x0: 0, y0: 0, x1: -1, y1: -1, touched: false };
}

function grow(dirty: DirtyRect, x: number, y: number) {
  if (!dirty.touched) {
    dirty.x0 = x;
    dirty.x1 = x;
    dirty.y0 = y;
    dirty.y1 = y;
    dirty.touched = true;
    return;
  }
  dirty.x0 = Math.min(dirty.x0, x);
  dirty.x1 = Math.max(dirty.x1, x);
  dirty.y0 = Math.min(dirty.y0, y);
  dirty.y1 = Math.max(dirty.y1, y);
}

export function paintDisk(
  mat: Uint32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  word: number,
): DirtyRect {
  const dirty = emptyDirty();
  const r2 = radius * radius;
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(height - 1, Math.ceil(cy + radius));
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(width - 1, Math.ceil(cx + radius));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      // Ez samples sit on integer coordinates. (cx, cy) is in that same space.
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= r2) {
        mat[y * width + x] = word;
        grow(dirty, x, y);
      }
    }
  }
  return dirty;
}

export function paintRect(
  mat: Uint32Array,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
  word: number,
): DirtyRect {
  const dirty = emptyDirty();
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width - 1, Math.ceil(x + w) - 1);
  const y1 = Math.min(height - 1, Math.ceil(y + h) - 1);
  for (let yy = y0; yy <= y1; yy++) {
    const row = yy * width;
    for (let xx = x0; xx <= x1; xx++) {
      mat[row + xx] = word;
      grow(dirty, xx, yy);
    }
  }
  return dirty;
}

export function paintPolyline(
  mat: Uint32Array,
  width: number,
  height: number,
  points: ReadonlyArray<readonly [number, number]>,
  radius: number,
  word: number,
): DirtyRect {
  const dirty = emptyDirty();
  const merge = (d: DirtyRect) => {
    if (!d.touched) return;
    grow(dirty, d.x0, d.y0);
    grow(dirty, d.x1, d.y1);
  };
  const stamp = (x: number, y: number) => {
    merge(paintDisk(mat, width, height, x, y, radius, word));
  };
  if (points.length === 1) stamp(points[0][0], points[0][1]);
  for (let i = 0; i < points.length - 1; i++) {
    const ax = points[i][0];
    const ay = points[i][1];
    const bx = points[i + 1][0];
    const by = points[i + 1][1];
    const len = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(1, Math.ceil(len / Math.max(1, radius * 0.45)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      stamp(ax + (bx - ax) * t, ay + (by - ay) * t);
    }
  }
  return dirty;
}
