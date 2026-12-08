/**
 * Floor plan in metres. y grows downward, matching the screen.
 * Walls are centerlines. See docs/apartment.md.
 */

import type { Scene, Shape } from './scene';
import { lambdaMetres, wallKind, wallWord, type WallMaterial, WALL_MATERIALS } from './materials';

export interface Pt {
  x: number;
  y: number;
}

export interface WallSeg {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  material: WallMaterial;
  thicknessM: number;
}

export interface MeasurePoint {
  x: number;
  y: number;
  rssiDbm: number;
}

export interface ApartmentDoc {
  version: 1;
  frequencyGhz: number;
  router: Pt;
  walls: WallSeg[];
  measurements: MeasurePoint[];
}

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface PlanFit {
  width: number;
  height: number;
  pml: number;
  cellsPerLambda: number;
  metresPerCell: number;
  /** Cell coordinate of `planeMinX` / `planeMinY`. */
  originX: number;
  originY: number;
  /** Metre coordinate that lands on (originX, originY). */
  planeMinX: number;
  planeMinY: number;
  marginM: number;
  lambdaM: number;
  /** Shown when the grid cannot hold 16 cells per wavelength. */
  note: string | null;
  clipped: boolean;
}

const MATERIALS = new Set<string>(WALL_MATERIALS);
const TARGET_N = 16;
const MIN_N = 10;

export function parseApartment(value: unknown): ApartmentDoc {
  if (!value || typeof value !== 'object') throw new Error('plan is not an object');
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1) throw new Error('plan version must be 1');
  const freq = num(raw.frequency_ghz ?? raw.frequencyGhz);
  if (freq !== 2.4 && freq !== 5) throw new Error('frequency_ghz must be 2.4 or 5');
  const router = parseRouter(raw.router);
  if (!Array.isArray(raw.walls)) throw new Error('walls must be a list');
  const walls = raw.walls.map((w, i) => parseWall(w, i));
  const measurements = Array.isArray(raw.measurements) ? raw.measurements.map((m, i) => parseMeasure(m, i)) : [];
  return { version: 1, frequencyGhz: freq, router, walls, measurements };
}

/** Documented JSON. Coordinates stay in metres, not cells. */
export function serializeApartment(doc: ApartmentDoc): string {
  return JSON.stringify(
    {
      version: 1,
      frequency_ghz: doc.frequencyGhz,
      router: [r4(doc.router.x), r4(doc.router.y)],
      walls: doc.walls.map((w) => [r4(w.x1), r4(w.y1), r4(w.x2), r4(w.y2), w.material, r4(w.thicknessM)]),
      measurements: doc.measurements.map((m) => [r4(m.x), r4(m.y), Math.round(m.rssiDbm * 10) / 10]),
    },
    null,
    2,
  );
}

/**
 * Two clicks and a tape-measure distance. Returns metres per image pixel.
 * The grid's metres-per-cell is chosen later by `fitPlan`, from this scale.
 */
export function metresPerPixel(a: Pt, b: Pt, metres: number): number {
  if (!(metres > 0)) throw new Error('distance must be positive');
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  if (d < 1e-6) throw new Error('pick two different points');
  return metres / d;
}

/** Snap to an existing endpoint when the cursor is within `snapDist` metres. */
export function snapEndpoint(point: Pt, ends: readonly Pt[], snapDist: number): Pt | null {
  let best: Pt | null = null;
  let bestD = snapDist;
  for (const e of ends) {
    const d = Math.hypot(e.x - point.x, e.y - point.y);
    if (d <= bestD) {
      bestD = d;
      best = e;
    }
  }
  return best;
}

/** Snap the free end onto 0 / 45 / 90 degrees when it is already close. */
export function snapAngle(start: Pt, raw: Pt, tolDeg = 8): Pt {
  const dx = raw.x - start.x;
  const dy = raw.y - start.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return { x: raw.x, y: raw.y };
  const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
  let best = 1e9;
  let snapped = ang;
  for (const a of [0, 45, 90, 135, 180, -180, -135, -90, -45]) {
    let d = Math.abs(ang - a);
    if (d > 180) d = 360 - d;
    if (d < best) {
      best = d;
      snapped = a;
    }
  }
  if (best > tolDeg) return { x: raw.x, y: raw.y };
  const rad = (snapped * Math.PI) / 180;
  return { x: start.x + Math.cos(rad) * len, y: start.y + Math.sin(rad) * len };
}

/** Endpoints win over the angle snap, so a corner closes. */
export function snapWallEnd(start: Pt, raw: Pt, ends: readonly Pt[], snapDist: number, tolDeg = 8): Pt {
  const hit = snapEndpoint(raw, ends, snapDist);
  if (hit) return { x: hit.x, y: hit.y };
  return snapAngle(start, raw, tolDeg);
}

export function wallEndpoints(walls: readonly WallSeg[]): Pt[] {
  const out: Pt[] = [];
  for (const w of walls) {
    out.push({ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 });
  }
  return out;
}

export function planBounds(doc: Pick<ApartmentDoc, 'walls' | 'router' | 'measurements'>): Bounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (x: number, y: number) => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };
  for (const w of doc.walls) {
    add(w.x1, w.y1);
    add(w.x2, w.y2);
  }
  add(doc.router.x, doc.router.y);
  for (const m of doc.measurements) add(m.x, m.y);
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 1, maxY: 1 };
  return { minX, minY, maxX, maxY };
}

/**
 * Fit a plan into a square budget (cells). Prefer 16 cells per vacuum
 * wavelength. Coarsen down to 10 if that is what fits, and say so.
 * Below that, keep 10 and clip, with a louder note.
 */
export function fitPlan(bounds: Bounds, lambdaM: number, budget: number, marginM = 0.2): PlanFit {
  const cap = Math.max(128, Math.round(budget / 16) * 16);
  const spanX = Math.max(bounds.maxX - bounds.minX, 0.05) + 2 * marginM;
  const spanY = Math.max(bounds.maxY - bounds.minY, 0.05) + 2 * marginM;
  for (let n = TARGET_N; n >= MIN_N; n--) {
    const packed = packAt(n, spanX, spanY, lambdaM, cap, marginM, bounds);
    if (packed) {
      return {
        ...packed,
        note: n < TARGET_N ? `${n} cells/λ. 16 did not fit this grid.` : null,
        clipped: false,
      };
    }
  }
  const n = MIN_N;
  const dx = lambdaM / n;
  const pml = pmlDepth(cap);
  const interior = Math.max(16, cap - 2 * pml);
  const hold = interior * dx;
  const planCx = (bounds.minX + bounds.maxX) / 2;
  const planCy = (bounds.minY + bounds.maxY) / 2;
  const longer = Math.max(spanX, spanY);
  return {
    width: cap,
    height: cap,
    pml,
    cellsPerLambda: n,
    metresPerCell: dx,
    originX: pml,
    originY: pml,
    planeMinX: planCx - hold / 2,
    planeMinY: planCy - hold / 2,
    marginM,
    lambdaM,
    note: `plan is ${longer.toFixed(1)} m across. this grid holds ${hold.toFixed(1)} m at 10 cells/λ. the outside is clipped.`,
    clipped: true,
  };
}

export function metreToCell(fit: PlanFit, x: number, y: number): Pt {
  return {
    x: fit.originX + (x - fit.planeMinX) / fit.metresPerCell,
    y: fit.originY + (y - fit.planeMinY) / fit.metresPerCell,
  };
}

export function cellToMetre(fit: PlanFit, x: number, y: number): Pt {
  return {
    x: fit.planeMinX + (x - fit.originX) * fit.metresPerCell,
    y: fit.planeMinY + (y - fit.originY) * fit.metresPerCell,
  };
}

const DRAW_ORDER: readonly WallMaterial[] = ['concrete', 'drywall', 'wood', 'glass', 'metal'];

/** Polylines in cell space. Later materials overwrite, so a door cuts a wall. */
export function wallsToShapes(doc: ApartmentDoc, fit: PlanFit): Shape[] {
  const shapes: Shape[] = [];
  for (const material of DRAW_ORDER) {
    for (const wall of doc.walls) {
      if (wall.material !== material) continue;
      const a = metreToCell(fit, wall.x1, wall.y1);
      const b = metreToCell(fit, wall.x2, wall.y2);
      const radius = Math.max(0.55, wall.thicknessM / fit.metresPerCell / 2);
      const metal = material === 'metal';
      const word = wallWord(material, doc.frequencyGhz, fit.metresPerCell);
      shapes.push({
        kind: 'polyline',
        material: metal ? 'pec' : 'dielectric',
        epsR: metal ? 1 : ((word >>> 8) & 0xffff) / 1000,
        sigma: metal ? 0 : ((word >>> 24) & 0xff) / 200,
        matKind: wallKind(material),
        x: a.x,
        y: a.y,
        radius,
        points: [
          [a.x, a.y],
          [b.x, b.y],
        ],
      });
    }
  }
  return shapes;
}

/**
 * Build the interactive scene for a plan. The router is a soft sine
 * (the leapfrog adds it to Ez; it does not clamp the cell).
 */
export function sceneFromApartment(doc: ApartmentDoc, budget: number, bounds?: Bounds): Scene {
  const box = bounds ?? planBounds(doc);
  const fit = fitPlan(box, lambdaMetres(doc.frequencyGhz), budget);
  const router = metreToCell(fit, doc.router.x, doc.router.y);
  return {
    version: 1,
    grid: { width: fit.width, height: fit.height },
    shapes: wallsToShapes(doc, fit),
    sources: [{ kind: 'sine', x: router.x, y: router.y, amplitude: 1.15 }],
    params: {
      cellsPerLambda: fit.cellsPerLambda,
      epsR: 2.94,
      stepsPerFrame: 4,
      view: 'energy',
      steerDeg: 0,
      preset: 'wifi',
      simTime: 0,
      gain: 1,
    },
    apartment: doc,
    apartmentFit: fit,
  };
}

/** Same formula as `pmlFor` in scene.ts. Kept here to avoid an import cycle. */
export function pmlDepth(grid: number): number {
  return Math.min(24, Math.max(8, Math.floor(grid / 20)));
}

function packAt(
  n: number,
  spanX: number,
  spanY: number,
  lambdaM: number,
  cap: number,
  marginM: number,
  bounds: Bounds,
): Omit<PlanFit, 'note' | 'clipped'> | null {
  const dx = lambdaM / n;
  const cellsX = spanX / dx;
  const cellsY = spanY / dx;
  let pml = 16;
  let width = 0;
  let height = 0;
  for (let k = 0; k < 4; k++) {
    width = ceil16(cellsX + 2 * pml);
    height = ceil16(cellsY + 2 * pml);
    pml = pmlDepth(Math.min(width, height));
  }
  width = ceil16(cellsX + 2 * pml);
  height = ceil16(cellsY + 2 * pml);
  if (width > cap || height > cap) return null;
  const extraX = (width - 2 * pml - cellsX) / 2;
  const extraY = (height - 2 * pml - cellsY) / 2;
  return {
    width,
    height,
    pml,
    cellsPerLambda: n,
    metresPerCell: dx,
    originX: pml + extraX,
    originY: pml + extraY,
    planeMinX: bounds.minX - marginM,
    planeMinY: bounds.minY - marginM,
    marginM,
    lambdaM,
  };
}

function ceil16(n: number): number {
  return Math.max(128, Math.ceil(n / 16 - 1e-9) * 16);
}

export function parseFit(value: unknown): PlanFit | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const o = value as Record<string, unknown>;
  const width = num(o.width);
  const height = num(o.height);
  const cellsPerLambda = num(o.cellsPerLambda);
  const metresPerCell = num(o.metresPerCell);
  if (!(width >= 16) || !(height >= 16) || !(cellsPerLambda > 0) || !(metresPerCell > 0)) return undefined;
  return {
    width,
    height,
    pml: num(o.pml) || pmlDepth(Math.min(width, height)),
    cellsPerLambda,
    metresPerCell,
    originX: num(o.originX) || 0,
    originY: num(o.originY) || 0,
    planeMinX: num(o.planeMinX) || 0,
    planeMinY: num(o.planeMinY) || 0,
    marginM: num(o.marginM) || 0,
    lambdaM: num(o.lambdaM) || 0,
    note: typeof o.note === 'string' ? o.note : null,
    clipped: Boolean(o.clipped),
  };
}

function parseRouter(value: unknown): Pt {
  if (Array.isArray(value)) return { x: need(value[0], 'router'), y: need(value[1], 'router') };
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return { x: need(o.x, 'router'), y: need(o.y, 'router') };
  }
  throw new Error('router must be [x, y]');
}

function parseWall(value: unknown, i: number): WallSeg {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    return parseWall([o.x1, o.y1, o.x2, o.y2, o.material, o.thicknessM ?? o.thickness_m], i);
  }
  if (!Array.isArray(value) || value.length < 6) {
    throw new Error(`wall ${i} must be [x1, y1, x2, y2, material, thickness_m]`);
  }
  const material = value[4];
  if (typeof material !== 'string' || !MATERIALS.has(material)) {
    throw new Error(`wall ${i} material must be drywall, concrete, glass, wood, or metal`);
  }
  const thickness = num(value[5]);
  if (!(thickness > 0) || thickness > 2) throw new Error(`wall ${i} thickness_m must be between 0 and 2`);
  return {
    x1: need(value[0], `wall ${i}`),
    y1: need(value[1], `wall ${i}`),
    x2: need(value[2], `wall ${i}`),
    y2: need(value[3], `wall ${i}`),
    material: material as WallMaterial,
    thicknessM: thickness,
  };
}

function parseMeasure(value: unknown, i: number): MeasurePoint {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    return parseMeasure([o.x, o.y, o.rssiDbm ?? o.rssi_dbm], i);
  }
  if (!Array.isArray(value) || value.length < 3) throw new Error(`measurement ${i} must be [x, y, rssi_dbm]`);
  const rssi = num(value[2]);
  if (rssi < -120 || rssi > 0) throw new Error(`measurement ${i} rssi_dbm looks wrong`);
  return { x: need(value[0], `measurement ${i}`), y: need(value[1], `measurement ${i}`), rssiDbm: rssi };
}

function need(value: unknown, label: string): number {
  const n = num(value);
  if (!Number.isFinite(n)) throw new Error(`${label} coordinate is not a number`);
  return n;
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : Number.NaN;
}

function r4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
