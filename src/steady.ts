import { diskMean, powerDb } from './metrics';
import { metreToCell, planBounds, type ApartmentDoc, type PlanFit } from './plan';
import { DT } from './sim/constants';

export type SteadyPhase = 'propagating' | 'converging' | 'steady';

export interface SteadyStatus {
  settled: boolean;
  phase: SteadyPhase;
  /** 0..1 indicator for the UI while waiting for steady state. */
  progress: number;
  /** Recent dB drift (max of interior p90 and measurement dots). NaN until two windows exist. */
  deltaDb: number;
  arrived: number;
  total: number;
}

export interface SteadyOptions {
  /** Minimum simTime between two snapshots compared for convergence. */
  minWindowDt?: number;
  /** Max dB drift per comparison window allowed to count as converged. */
  thresholdDb?: number;
  /** Consecutive converged windows required before declaring steady state. */
  requiredPasses?: number;
  /** EMA keep factor used for the running average of |Ez|². */
  persistKeep?: number;
}

const DEFAULT_KEEP = 0.992;
const ARRIVAL_FLOOR_DB = -100;
const ACTIVE_FLOOR_DB = -95;

/**
 * Maximum Euclidean distance (in cells) from the router to any point of the
 * apartment that lies inside the simulated interior (excluding the CPML).
 */
export function planMaxDistanceCells(doc: ApartmentDoc, fit: PlanFit): number {
  const router = metreToCell(fit, doc.router.x, doc.router.y);
  const xMin = fit.pml;
  const xMax = Math.max(fit.pml, fit.width - 1 - fit.pml);
  const yMin = fit.pml;
  const yMax = Math.max(fit.pml, fit.height - 1 - fit.pml);
  const clampX = (x: number) => Math.min(xMax, Math.max(xMin, x));
  const clampY = (y: number) => Math.min(yMax, Math.max(yMin, y));

  const rx = clampX(router.x);
  const ry = clampY(router.y);
  let maxD = 0;
  const consider = (mx: number, my: number) => {
    const c = metreToCell(fit, mx, my);
    const d = Math.hypot(clampX(c.x) - rx, clampY(c.y) - ry);
    if (d > maxD) maxD = d;
  };

  const box = planBounds(doc);
  consider(box.minX, box.minY);
  consider(box.maxX, box.minY);
  consider(box.minX, box.maxY);
  consider(box.maxX, box.maxY);
  for (const w of doc.walls) {
    consider(w.x1, w.y1);
    consider(w.x2, w.y2);
  }
  for (const m of doc.measurements) consider(m.x, m.y);
  return maxD;
}

/**
 * Causal lower bound on simulation time (in cell-lengths, c = 1) before the
 * field and its EMA can possibly reach steady state everywhere on the plan.
 * Accounts for indirect paths through doorways/dielectrics (1.5× direct transit)
 * plus ~3 EMA time constants so the running average has caught up.
 */
export function minSettleTime(
  maxDistCells: number,
  cellsPerLambda: number,
  persistKeep = DEFAULT_KEEP,
): number {
  const emaTau = DT / Math.max(1e-4, 1 - persistKeep);
  const indirectTransit = Math.max(0, maxDistCells) * 1.5;
  const settleTail = Math.max(3 * emaTau, 8 * Math.max(1, cellsPerLambda));
  return indirectTransit + settleTail;
}

/** Whether a metre coordinate lands inside the non-PML interior of the grid. */
export function isInPlanInterior(fit: PlanFit, xM: number, yM: number): boolean {
  const c = metreToCell(fit, xM, yM);
  return c.x >= fit.pml && c.x <= fit.width - 1 - fit.pml && c.y >= fit.pml && c.y <= fit.height - 1 - fit.pml;
}

/**
 * Deterministic grid of local-mean power samples (in dB) across the plan's
 * interior bounding box. Used to detect whether far rooms are still filling.
 */
export function samplePlanInteriorDb(
  energy: ArrayLike<number>,
  width: number,
  height: number,
  fit: PlanFit,
  doc: ApartmentDoc,
  cols = 12,
  rows = 9,
): number[] {
  const box = planBounds(doc);
  const p0 = metreToCell(fit, box.minX, box.minY);
  const p1 = metreToCell(fit, box.maxX, box.maxY);
  const x0 = Math.max(fit.pml, Math.min(width - 1 - fit.pml, p0.x));
  const x1 = Math.max(fit.pml, Math.min(width - 1 - fit.pml, p1.x));
  const y0 = Math.max(fit.pml, Math.min(height - 1 - fit.pml, p0.y));
  const y1 = Math.max(fit.pml, Math.min(height - 1 - fit.pml, p1.y));
  const radius = Math.max(1, fit.cellsPerLambda / 4);
  const out: number[] = [];
  for (let r = 0; r < rows; r++) {
    const ty = (r + 0.5) / rows;
    const y = y0 + (y1 - y0) * ty;
    for (let c = 0; c < cols; c++) {
      const tx = (c + 0.5) / cols;
      const x = x0 + (x1 - x0) * tx;
      out.push(powerDb(diskMean(energy, width, height, x, y, radius)));
    }
  }
  return out;
}

/**
 * Tracks whether the apartment's time-averaged |E|² has reached steady state.
 * Requires both:
 *   1. Elapsed simTime >= causal minimum transit + EMA settling time, and
 *   2. All in-bounds measurement points have received signal, and
 *   3. Two consecutive comparison windows show <= thresholdDb drift across
 *      both the plan interior (90th percentile) and every measurement point.
 */
export class SteadyStateTracker {
  readonly minTime: number;
  readonly minWindowDt: number;
  readonly thresholdDb: number;
  readonly requiredPasses: number;

  private startTime: number;
  private settled = false;
  private passes = 0;
  private prevTime = -Infinity;
  private prevGridDb: number[] | null = null;
  private prevDotDb: number[] | null = null;
  private lastDeltaDb = Number.NaN;

  constructor(maxDistCells: number, cellsPerLambda: number, startTime = 0, options: SteadyOptions = {}) {
    const keep = options.persistKeep ?? DEFAULT_KEEP;
    this.minTime = minSettleTime(maxDistCells, cellsPerLambda, keep);
    this.minWindowDt = options.minWindowDt ?? Math.max(40, 4 * cellsPerLambda);
    this.thresholdDb = options.thresholdDb ?? 0.5;
    this.requiredPasses = options.requiredPasses ?? 2;
    this.startTime = startTime;
  }

  get isSettled(): boolean {
    return this.settled;
  }

  reset(startTime = 0) {
    this.startTime = startTime;
    this.settled = false;
    this.passes = 0;
    this.prevTime = -Infinity;
    this.prevGridDb = null;
    this.prevDotDb = null;
    this.lastDeltaDb = Number.NaN;
  }

  update(simTime: number, gridDb: readonly number[], dotDb: readonly number[]): SteadyStatus {
    const elapsed = Math.max(0, simTime - this.startTime);
    const total = dotDb.length;
    let arrived = 0;
    for (let i = 0; i < total; i++) {
      if (dotDb[i] > ARRIVAL_FLOOR_DB) arrived++;
    }

    if (this.settled) {
      return {
        settled: true,
        phase: 'steady',
        progress: 1,
        deltaDb: this.lastDeltaDb,
        arrived,
        total,
      };
    }

    if (elapsed < this.minTime) {
      // Seed a baseline just before minTime so the first post-transit window can compare immediately.
      if (elapsed >= this.minTime - this.minWindowDt && !this.prevGridDb) {
        this.prevTime = simTime;
        this.prevGridDb = Array.from(gridDb);
        this.prevDotDb = Array.from(dotDb);
      }
      const progress = this.minTime > 0 ? Math.min(0.95, elapsed / this.minTime) : 0.95;
      return {
        settled: false,
        phase: 'propagating',
        progress,
        deltaDb: Number.NaN,
        arrived,
        total,
      };
    }

    if (!this.prevGridDb || !this.prevDotDb) {
      this.prevTime = simTime;
      this.prevGridDb = Array.from(gridDb);
      this.prevDotDb = Array.from(dotDb);
      return {
        settled: false,
        phase: 'converging',
        progress: 0.95,
        deltaDb: this.lastDeltaDb,
        arrived,
        total,
      };
    }

    if (simTime - this.prevTime < this.minWindowDt) {
      return {
        settled: false,
        phase: 'converging',
        progress: Math.min(0.99, 0.95 + 0.02 * this.passes),
        deltaDb: this.lastDeltaDb,
        arrived,
        total,
      };
    }

    const activeDeltas: number[] = [];
    const nGrid = Math.min(gridDb.length, this.prevGridDb.length);
    for (let i = 0; i < nGrid; i++) {
      if (gridDb[i] > ACTIVE_FLOOR_DB || this.prevGridDb[i] > ACTIVE_FLOOR_DB) {
        activeDeltas.push(Math.abs(gridDb[i] - this.prevGridDb[i]));
      }
    }

    let maxDotDelta = 0;
    const nDot = Math.min(dotDb.length, this.prevDotDb.length);
    for (let i = 0; i < nDot; i++) {
      const d = Math.abs(dotDb[i] - this.prevDotDb[i]);
      if (d > maxDotDelta) maxDotDelta = d;
    }

    const p90 = percentile(activeDeltas, 0.9);
    const activeEnough = nGrid === 0 || activeDeltas.length >= Math.max(4, Math.floor(nGrid * 0.25));
    const allDotsArrived = arrived === total;
    const delta = Number.isFinite(p90) ? Math.max(p90, maxDotDelta) : Number.NaN;
    this.lastDeltaDb = delta;

    this.prevTime = simTime;
    this.prevGridDb = Array.from(gridDb);
    this.prevDotDb = Array.from(dotDb);

    if (activeEnough && allDotsArrived && Number.isFinite(delta) && delta <= this.thresholdDb) {
      this.passes++;
      if (this.passes >= this.requiredPasses) {
        this.settled = true;
        return {
          settled: true,
          phase: 'steady',
          progress: 1,
          deltaDb: delta,
          arrived,
          total,
        };
      }
    } else {
      this.passes = 0;
    }

    return {
      settled: false,
      phase: 'converging',
      progress: Math.min(0.99, 0.95 + 0.02 * this.passes),
      deltaDb: delta,
      arrived,
      total,
    };
  }
}

function percentile(values: readonly number[], p: number): number {
  if (!values.length) return Number.NaN;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}
