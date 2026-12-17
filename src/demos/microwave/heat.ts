import {
  FORK_TIPS_LOCAL_CM,
  measureHotSpotSpacing,
  sampleFoodLocal,
  type FoodKind,
  type MicrowaveLayout,
  type MicrowaveSimState,
  type SpacingMeasurement,
} from './physics';

/**
 * Local thermal buffer in the food item's own body frame.
 * Storing heat in food-local coordinates means rotating the turntable
 * genuinely sweeps each point on the chocolate/water/plate through the
 * cavity's standing-wave antinodes and evens out the heating.
 */
export const HEAT_GRID = 128;
/** Physical span of the local heat grid in cm (covers [-13, +13] cm). */
export const HEAT_SPAN_CM = 26.0;
export const HEAT_DX_CM = HEAT_SPAN_CM / HEAT_GRID;

export interface HeatStats {
  /** 0..1 heating uniformity across the food's heated cells (1 - cv). */
  uniformity: number;
  /** Peak simulated temperature in °C (ambient 22 °C). */
  peakTempC: number;
  /** Mean temperature of the primary food region in °C. */
  meanTempC: number;
  /** Peak normalized heat value (0..1+) used for visual melt scaling. */
  peakHeat: number;
  /** Measured melt-stripe spacing along the chocolate bar (if chocolate is active and heated). */
  spacing: SpacingMeasurement | null;
}

export class FoodHeatTracker {
  readonly size = HEAT_GRID;
  readonly heat = new Float32Array(HEAT_GRID * HEAT_GRID);
  private readonly scratch = new Float32Array(HEAT_GRID * HEAT_GRID);
  readonly sigmaMask = new Float32Array(HEAT_GRID * HEAT_GRID);
  readonly regionMask = new Uint8Array(HEAT_GRID * HEAT_GRID);
  private activeFood: FoodKind = 'chocolate';
  private activeOmega = 0;

  configure(food: FoodKind, omega: number, resetHeat = true) {
    const changed = food !== this.activeFood || Math.abs(omega - this.activeOmega) > 1e-6;
    this.activeFood = food;
    this.activeOmega = omega;
    if (resetHeat || changed) {
      this.heat.fill(0);
    }
    const half = HEAT_SPAN_CM / 2;
    for (let j = 0; j < HEAT_GRID; j++) {
      const ly = (j + 0.5) * HEAT_DX_CM - half;
      const row = j * HEAT_GRID;
      for (let i = 0; i < HEAT_GRID; i++) {
        const lx = (i + 0.5) * HEAT_DX_CM - half;
        const s = sampleFoodLocal(food, lx, ly, omega);
        this.sigmaMask[row + i] = s.sigma;
        this.regionMask[row + i] = s.region;
      }
    }
  }

  reset() {
    this.heat.fill(0);
  }

  /**
   * Accumulate absorbed power P = sigma * <|Ez|^2> into food-local coordinates.
   * `energy` is the FDTD grid's time-averaged Ez^2 buffer (width * height).
   */
  accumulate(
    energy: Float32Array,
    layout: MicrowaveLayout,
    state: MicrowaveSimState,
    dtSec: number,
  ): HeatStats {
    if (state.food === 'empty' || state.food === 'fork') {
      return {
        uniformity: 0,
        peakTempC: 22,
        meanTempC: 22,
        peakHeat: 0,
        spacing: null,
      };
    }

    const n = layout.grid;
    const dx = layout.dxCm;
    const half = HEAT_SPAN_CM / 2;
    const fcx = layout.cavCenterXCm + state.foodOffsetXCm;
    const fcy = layout.cavCenterYCm + state.foodOffsetYCm;
    const cos = Math.cos(state.foodAngleRad);
    const sin = Math.sin(state.foodAngleRad);

    // Gain calibrated so chocolate visibly melts (~50-75 °C) within 2 seconds of autoplay.
    const gain = state.food === 'chocolate' ? 140.0 : state.food === 'water' ? 32.0 : 52.0;
    const stepScale = gain * Math.min(dtSec, 0.25);

    for (let j = 0; j < HEAT_GRID; j++) {
      const ly = (j + 0.5) * HEAT_DX_CM - half;
      const row = j * HEAT_GRID;
      for (let i = 0; i < HEAT_GRID; i++) {
        const sig = this.sigmaMask[row + i];
        if (sig <= 0) continue;
        const lx = (i + 0.5) * HEAT_DX_CM - half;
        // Rotate food-local (lx, ly) into cavity world coordinates.
        const wx = fcx + lx * cos - ly * sin;
        const wy = fcy + lx * sin + ly * cos;
        const gx = Math.round(wx / dx);
        const gy = Math.round(wy / dx);
        if (gx < 1 || gx >= n - 1 || gy < 1 || gy >= n - 1) continue;
        const e2 = energy[gy * n + gx];
        // Gentle asymptotic saturation near 2.4 so prolonged heating stays readable and never blows out.
        const cur = this.heat[row + i];
        const next = cur + sig * e2 * stepScale;
        this.heat[row + i] = next > 2.4 ? 2.4 : next;
      }
    }

    // Light thermal conduction within the same food body so melt pools look smooth and physical.
    this.diffuse(0.06);

    return this.computeStats(state.food);
  }

  private diffuse(alpha: number) {
    const N = HEAT_GRID;
    this.scratch.set(this.heat);
    for (let j = 1; j < N - 1; j++) {
      const row = j * N;
      for (let i = 1; i < N - 1; i++) {
        const idx = row + i;
        if (this.regionMask[idx] === 0) continue;
        const c = this.scratch[idx];
        let sum = 0;
        let cnt = 0;
        if (this.regionMask[idx - 1] !== 0) { sum += this.scratch[idx - 1]; cnt++; }
        if (this.regionMask[idx + 1] !== 0) { sum += this.scratch[idx + 1]; cnt++; }
        if (this.regionMask[idx - N] !== 0) { sum += this.scratch[idx - N]; cnt++; }
        if (this.regionMask[idx + N] !== 0) { sum += this.scratch[idx + N]; cnt++; }
        if (cnt > 0) {
          this.heat[idx] = c + alpha * (sum / cnt - c);
        }
      }
    }
  }

  computeStats(food: FoodKind): HeatStats {
    let count = 0;
    let sum = 0;
    let sum2 = 0;
    let peak = 0;
    const len = HEAT_GRID * HEAT_GRID;
    for (let idx = 0; idx < len; idx++) {
      // Measure primary food region (region === 1) for uniformity and temperature.
      if (this.regionMask[idx] !== 1) continue;
      const v = this.heat[idx];
      count++;
      sum += v;
      sum2 += v * v;
      if (v > peak) peak = v;
    }

    const mean = count > 0 ? sum / count : 0;
    const variance = count > 0 ? Math.max(0, sum2 / count - mean * mean) : 0;
    const std = Math.sqrt(variance);
    const uniformity = mean > 1e-4 ? Math.max(0, Math.min(1, 1 - std / mean)) : 0;

    // Map heat units (0..1.5) to realistic food temperature (22 °C .. 88 °C).
    const toTempC = (h: number) => 22 + 66 * (1 - Math.exp(-h * 1.45));
    const peakTempC = toTempC(peak);
    const meanTempC = toTempC(mean);

    let spacing: SpacingMeasurement | null = null;
    if (food === 'chocolate' && peak > 0.04) {
      // Average heat across the central 3 cm band of the chocolate bar along its length.
      const j0 = Math.floor(HEAT_GRID * 0.44);
      const j1 = Math.ceil(HEAT_GRID * 0.56);
      const half = HEAT_SPAN_CM / 2;
      const i0 = Math.max(0, Math.floor((half - 11.6) / HEAT_DX_CM));
      const i1 = Math.min(HEAT_GRID - 1, Math.ceil((half + 11.6) / HEAT_DX_CM));
      const profile = new Float32Array(i1 - i0 + 1);
      for (let i = i0; i <= i1; i++) {
        let s = 0;
        let c = 0;
        for (let j = j0; j <= j1; j++) {
          const idx = j * HEAT_GRID + i;
          if (this.regionMask[idx] === 1) {
            s += this.heat[idx];
            c++;
          }
        }
        profile[i - i0] = c > 0 ? s / c : 0;
      }
      const m = measureHotSpotSpacing(profile, HEAT_DX_CM);
      if (m) {
        // Shift peak positions into chocolate-local cm coordinates.
        const startCm = (i0 + 0.5) * HEAT_DX_CM - half;
        spacing = {
          ...m,
          peaksCm: m.peaksCm.map((p) => startCm + p),
        };
      }
    }

    return { uniformity, peakTempC, meanTempC, peakHeat: peak, spacing };
  }
}

export interface ForkTipReading {
  /** World cavity x, y in cm. */
  xCm: number;
  yCm: number;
  /** Local normalized field-gradient intensity at this sharp tip (0..1+). */
  intensity: number;
}

/**
 * Sample the local electric field gradient (proportional to surface current and tip
 * field concentration) just outside each sharp tine tip of the metal fork.
 */
export function measureForkTips(
  energy: Float32Array,
  layout: MicrowaveLayout,
  state: MicrowaveSimState,
): ForkTipReading[] {
  if (state.food !== 'fork') return [];
  const n = layout.grid;
  const dx = layout.dxCm;
  const fcx = layout.cavCenterXCm + state.foodOffsetXCm;
  const fcy = layout.cavCenterYCm + state.foodOffsetYCm;
  const cos = Math.cos(state.foodAngleRad);
  const sin = Math.sin(state.foodAngleRad);

  const readings: ForkTipReading[] = [];
  for (const [tx, ty] of FORK_TIPS_LOCAL_CM) {
    // Sample 0.45 cm past the sharp metal tip into the air.
    const wx = fcx + tx * cos - ty * sin;
    const wy = fcy + tx * sin + ty * cos;
    const sx = fcx + (tx + 0.5) * cos - ty * sin;
    const sy = fcy + (tx + 0.5) * sin + ty * cos;
    const gx = Math.max(2, Math.min(n - 3, Math.round(sx / dx)));
    const gy = Math.max(2, Math.min(n - 3, Math.round(sy / dx)));
    let peak = 0;
    for (let dy = -2; dy <= 2; dy++) {
      const row = (gy + dy) * n;
      for (let dxI = -2; dxI <= 2; dxI++) {
        const v = energy[row + gx + dxI];
        if (v > peak) peak = v;
      }
    }
    // Scale RMS field amplitude into 0..1.4 visual spark intensity.
    const intensity = Math.min(1.4, Math.sqrt(Math.max(0, peak)) * 7.5);
    readings.push({ xCm: wx, yCm: wy, intensity });
  }
  return readings;
}
