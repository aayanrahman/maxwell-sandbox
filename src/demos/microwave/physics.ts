import {
  MAT_AIR,
  MAT_DIELECTRIC,
  MAT_PEC,
  omegaFromCellsPerLambda,
  packMaterial,
} from '../../sim/constants';
import type { SourceSpec } from '../../sim/types';

/** Physical constants for a standard 2.45 GHz microwave oven. */
export const FREQ_HZ = 2.45e9;
export const C_LIGHT = 2.99792458e8;
export const LAMBDA_CM = (C_LIGHT / FREQ_HZ) * 100; // 12.2364 cm
export const HALF_LAMBDA_CM = LAMBDA_CM / 2; // 6.1182 cm

/**
 * Interior cavity dimensions in cm.
 * 31.6 cm x 24.5 cm matches a standard countertop microwave (~12.4" x 9.6")
 * and supports a clean TM_5,1 resonance right at 2.45 GHz:
 *   (5 / (2 * 31.6 / 12.2364))^2 + (1 / (2 * 24.5 / 12.2364))^2 = 0.9995
 * producing 5 standing-wave antinodes across x spaced ~6.32 cm (~lambda/2) apart.
 */
export const CAVITY_W_CM = 31.6;
export const CAVITY_H_CM = 24.5;
/** WR-340 waveguide aperture (8.6 cm > lambda/2 = 6.12 cm, single-mode TM1). */
export const WAVEGUIDE_H_CM = 8.6;
export const WAVEGUIDE_L_CM = 6.2;
export const WALL_THICK_CM = 1.0;
/** Total square simulation domain in cm (cavity + waveguide + walls + PML margin). */
export const DOMAIN_CM = 46.0;
/** Turntable glass platter radius in cm. */
export const TURNTABLE_R_CM = 10.8;

export type FoodKind = 'chocolate' | 'water' | 'plate' | 'fork' | 'empty';

export interface FoodSpec {
  id: FoodKind;
  label: string;
  shortLabel: string;
  epsR: number;
  tanDelta: number;
  caption: string;
}

export const FOOD_SPECS: Record<FoodKind, FoodSpec> = {
  chocolate: {
    id: 'chocolate',
    label: 'Chocolate bar',
    shortLabel: 'Chocolate',
    // Effective 2D permittivity for a thin (~5 mm) chocolate bar in a 3D cavity:
    // bulk chocolate is ~2.5, but a thin slab barely perturbs the air cavity mode,
    // preserving the classic free-space lambda/2 ≈ 6.1 cm melt-stripe spacing.
    epsR: 1.15,
    tanDelta: 0.22,
    caption: '2.45 GHz standing waves melt chocolate in stripes ~6 cm apart (λ/2) — measure c right off the bar.',
  },
  water: {
    id: 'water',
    label: 'Glass of water',
    shortLabel: 'Water',
    epsR: 28.0,
    tanDelta: 0.14,
    caption: 'Water compresses the wavelength and absorbs microwaves near the rim first (finite penetration depth).',
  },
  plate: {
    id: 'plate',
    label: 'Ceramic plate',
    shortLabel: 'Plate',
    epsR: 5.5,
    tanDelta: 0.015,
    caption: 'Low-loss ceramic stays cool while the food center absorbs energy — why microwave-safe plates work.',
  },
  fork: {
    id: 'fork',
    label: 'Metal fork',
    shortLabel: 'Metal Fork',
    epsR: 1.0,
    tanDelta: 0,
    caption: 'Sharp metal tines concentrate the field at their tips until the surrounding air breaks down.',
  },
  empty: {
    id: 'empty',
    label: 'Empty cavity',
    shortLabel: 'Empty',
    epsR: 1.0,
    tanDelta: 0,
    caption: 'Empty 2.45 GHz metal cavity: bright standing-wave hot spots spaced λ/2 ≈ 6.1 cm apart.',
  },
};

export interface MicrowaveLayout {
  grid: number;
  pml: number;
  dxCm: number;
  cellsPerLambda: number;
  omega: number;
  /** Cavity interior bounds in cm relative to domain origin (top-left). */
  cavLeftCm: number;
  cavRightCm: number;
  cavTopCm: number;
  cavBottomCm: number;
  cavCenterXCm: number;
  cavCenterYCm: number;
  /** Waveguide interior bounds in cm (attached to right wall). */
  wgLeftCm: number;
  wgRightCm: number;
  wgTopCm: number;
  wgBottomCm: number;
  /** Mode stirrer pivot in cm (inside cavity near waveguide mouth). */
  stirrerXCm: number;
  stirrerYCm: number;
  stirrerLenCm: number;
}

export interface MicrowaveSimState {
  food: FoodKind;
  /** Food center offset from cavity center, in cm. */
  foodOffsetXCm: number;
  foodOffsetYCm: number;
  /** Turntable / food rotation angle in radians. */
  foodAngleRad: number;
  turntableOn: boolean;
  stirrerOn: boolean;
  stirrerAngleRad: number;
}

export function makeLayout(grid: number): MicrowaveLayout {
  const pml = Math.min(20, Math.max(10, Math.floor(grid / 20)));
  const dxCm = DOMAIN_CM / grid;
  const cellsPerLambda = LAMBDA_CM / dxCm;
  const omega = omegaFromCellsPerLambda(cellsPerLambda);

  // Shift cavity slightly left of domain center to leave room for the right waveguide feed.
  const cavLeftCm = 4.2;
  const cavRightCm = cavLeftCm + CAVITY_W_CM;
  const cavTopCm = (DOMAIN_CM - CAVITY_H_CM) / 2;
  const cavBottomCm = cavTopCm + CAVITY_H_CM;
  const cavCenterXCm = (cavLeftCm + cavRightCm) / 2;
  const cavCenterYCm = (cavTopCm + cavBottomCm) / 2;

  const wgLeftCm = cavRightCm;
  const wgRightCm = Math.min(DOMAIN_CM - pml * dxCm - 0.6, wgLeftCm + WAVEGUIDE_L_CM);
  const wgTopCm = cavCenterYCm - WAVEGUIDE_H_CM / 2;
  const wgBottomCm = cavCenterYCm + WAVEGUIDE_H_CM / 2;

  // Mode stirrer sits inside the cavity just in front of the waveguide mouth.
  const stirrerXCm = cavRightCm - 2.3;
  const stirrerYCm = cavCenterYCm;
  const stirrerLenCm = 3.5;

  return {
    grid,
    pml,
    dxCm,
    cellsPerLambda,
    omega,
    cavLeftCm,
    cavRightCm,
    cavTopCm,
    cavBottomCm,
    cavCenterXCm,
    cavCenterYCm,
    wgLeftCm,
    wgRightCm,
    wgTopCm,
    wgBottomCm,
    stirrerXCm,
    stirrerYCm,
    stirrerLenCm,
  };
}

export function cmToCell(cm: number, layout: MicrowaveLayout): number {
  return cm / layout.dxCm;
}

export function cellToCm(cell: number, layout: MicrowaveLayout): number {
  return cell * layout.dxCm;
}

/** Normalized FDTD conductivity sigma_code = omega * epsR * tanDelta. */
export function normalizedSigma(omega: number, epsR: number, tanDelta: number): number {
  return Math.min(1.25, Math.max(0, omega * epsR * tanDelta));
}

/**
 * Sample a food item's material in its own local coordinates (lx, ly) in cm.
 * Returns { kind, epsR, sigma, heatWeight } where heatWeight > 0 marks cells that accumulate heat.
 */
export interface LocalFoodSample {
  kind: number;
  epsR: number;
  sigma: number;
  /** 0 = air/metal, 1 = chocolate/water/food, 2 = glass/ceramic container */
  region: 0 | 1 | 2;
}

export function sampleFoodLocal(
  food: FoodKind,
  lx: number,
  ly: number,
  omega: number,
): LocalFoodSample {
  if (food === 'empty') {
    return { kind: MAT_AIR, epsR: 1, sigma: 0, region: 0 };
  }

  if (food === 'chocolate') {
    // 24 cm x 5.2 cm chocolate bar — spans ~4 half-wavelengths so 4-5 melt stripes appear clearly.
    const halfW = 12.0;
    const halfH = 2.6;
    if (Math.abs(lx) <= halfW && Math.abs(ly) <= halfH) {
      const epsR = FOOD_SPECS.chocolate.epsR;
      const sigma = normalizedSigma(omega, epsR, FOOD_SPECS.chocolate.tanDelta);
      return { kind: MAT_DIELECTRIC, epsR, sigma, region: 1 };
    }
    return { kind: MAT_AIR, epsR: 1, sigma: 0, region: 0 };
  }

  if (food === 'water') {
    // Glass tumbler: outer radius 4.4 cm (glass wall 0.55 cm), inner radius 3.85 cm filled with water.
    const r = Math.hypot(lx, ly);
    if (r <= 3.85) {
      const epsR = FOOD_SPECS.water.epsR;
      const sigma = normalizedSigma(omega, epsR, FOOD_SPECS.water.tanDelta);
      return { kind: MAT_DIELECTRIC, epsR, sigma, region: 1 };
    }
    if (r <= 4.4) {
      const epsR = 4.6;
      const sigma = normalizedSigma(omega, epsR, 0.01);
      return { kind: MAT_DIELECTRIC, epsR, sigma, region: 2 };
    }
    return { kind: MAT_AIR, epsR: 1, sigma: 0, region: 0 };
  }

  if (food === 'plate') {
    // Ceramic dinner plate (radius 8.8 cm, low loss) with a savory food portion (radius 4.6 cm, lossy) on top.
    const r = Math.hypot(lx, ly);
    if (r <= 4.6) {
      const epsR = 11.5;
      const sigma = normalizedSigma(omega, epsR, 0.16);
      return { kind: MAT_DIELECTRIC, epsR, sigma, region: 1 };
    }
    if (r <= 8.8) {
      const epsR = FOOD_SPECS.plate.epsR;
      const sigma = normalizedSigma(omega, epsR, FOOD_SPECS.plate.tanDelta);
      return { kind: MAT_DIELECTRIC, epsR, sigma, region: 2 };
    }
    return { kind: MAT_AIR, epsR: 1, sigma: 0, region: 0 };
  }

  // Metal fork: handle on left (-7.5..-0.5 cm), neck (-0.5..1.5 cm), 4 sharp tines (1.5..6.8 cm).
  if (food === 'fork') {
    // Handle
    if (lx >= -7.5 && lx <= -0.4 && Math.abs(ly) <= 0.58) {
      return { kind: MAT_PEC, epsR: 1, sigma: 0, region: 0 };
    }
    // Bridge / shoulder connecting handle to tines
    if (lx >= -0.4 && lx <= 1.6) {
      const t = (lx + 0.4) / 2.0;
      const halfSpan = 0.58 + t * (2.15 - 0.58);
      if (Math.abs(ly) <= halfSpan) {
        return { kind: MAT_PEC, epsR: 1, sigma: 0, region: 0 };
      }
    }
    // 4 sharp tapered tines
    if (lx > 1.6 && lx <= 6.8) {
      const t = (lx - 1.6) / 5.2; // 0 at base, 1 at sharp tip
      const halfWidth = 0.24 * (1 - 0.72 * t);
      const tineYs = [-1.8, -0.6, 0.6, 1.8];
      for (const ty of tineYs) {
        if (Math.abs(ly - ty) <= halfWidth) {
          return { kind: MAT_PEC, epsR: 1, sigma: 0, region: 0 };
        }
      }
    }
  }

  return { kind: MAT_AIR, epsR: 1, sigma: 0, region: 0 };
}

/** Local coordinates of the 4 sharp fork tine tips (in cm). */
export const FORK_TIPS_LOCAL_CM: ReadonlyArray<readonly [number, number]> = [
  [6.8, -1.8],
  [6.8, -0.6],
  [6.8, 0.6],
  [6.8, 1.8],
];

/**
 * Clamp food offset so the food stays inside the metal cavity walls.
 */
export function clampFoodOffset(
  food: FoodKind,
  offsetXCm: number,
  offsetYCm: number,
): { x: number; y: number } {
  const marginX = food === 'chocolate' ? 3.2 : food === 'plate' ? 6.5 : 8.5;
  const marginY = food === 'plate' ? 3.0 : 5.5;
  return {
    x: Math.max(-marginX, Math.min(marginX, offsetXCm)),
    y: Math.max(-marginY, Math.min(marginY, offsetYCm)),
  };
}

/**
 * Build the 5-point TM1 waveguide feed source inside the right waveguide stub.
 * Weighted by sin(pi * y / a) so it launches a clean single-mode TM1 wave into the cavity.
 */
export function buildSources(layout: MicrowaveLayout): SourceSpec[] {
  const srcX = cmToCell(layout.wgLeftCm + 2.8, layout);
  const y0 = cmToCell(layout.wgTopCm, layout);
  const y1 = cmToCell(layout.wgBottomCm, layout);
  const count = 5;
  const sources: SourceSpec[] = [];
  for (let i = 0; i < count; i++) {
    const u = (i + 1) / (count + 1);
    const y = y0 + u * (y1 - y0);
    const weight = Math.sin(Math.PI * u);
    sources.push({
      id: i,
      kind: 0,
      x: srcX,
      y,
      x2: srcX,
      y2: y,
      amplitude: 1.05 * weight,
      omega: layout.omega,
      phase: 0,
      t0: 0,
      tau: 1,
    });
  }
  return sources;
}

/**
 * Rasterize the metal cavity, waveguide feed, optional mode stirrer, and food item
 * into a Uint32Array material buffer for the FDTD solver.
 */
export function buildMaterials(
  layout: MicrowaveLayout,
  state: MicrowaveSimState,
  target?: Uint32Array,
): Uint32Array {
  const n = layout.grid;
  const mat = target ?? new Uint32Array(n * n);
  mat.fill(0);

  const pec = packMaterial(MAT_PEC, 1, 0);
  const dx = layout.dxCm;
  const wall = WALL_THICK_CM;

  const fillRectCm = (x0: number, y0: number, x1: number, y1: number, word: number) => {
    const ix0 = Math.max(0, Math.floor(x0 / dx));
    const iy0 = Math.max(0, Math.floor(y0 / dx));
    const ix1 = Math.min(n - 1, Math.ceil(x1 / dx));
    const iy1 = Math.min(n - 1, Math.ceil(y1 / dx));
    for (let j = iy0; j <= iy1; j++) {
      const row = j * n;
      for (let i = ix0; i <= ix1; i++) mat[row + i] = word;
    }
  };

  // Cavity metal walls (top, bottom, left, right split around waveguide aperture).
  fillRectCm(layout.cavLeftCm - wall, layout.cavTopCm - wall, layout.cavRightCm + wall, layout.cavTopCm, pec);
  fillRectCm(layout.cavLeftCm - wall, layout.cavBottomCm, layout.cavRightCm + wall, layout.cavBottomCm + wall, pec);
  fillRectCm(layout.cavLeftCm - wall, layout.cavTopCm - wall, layout.cavLeftCm, layout.cavBottomCm + wall, pec);
  // Right wall above and below waveguide mouth
  fillRectCm(layout.cavRightCm, layout.cavTopCm - wall, layout.cavRightCm + wall, layout.wgTopCm, pec);
  fillRectCm(layout.cavRightCm, layout.wgBottomCm, layout.cavRightCm + wall, layout.cavBottomCm + wall, pec);

  // Waveguide top and bottom metal walls (outer right end stays open to CPML as a matched magnetron port).
  fillRectCm(layout.wgLeftCm, layout.wgTopCm - wall, layout.wgRightCm, layout.wgTopCm, pec);
  fillRectCm(layout.wgLeftCm, layout.wgBottomCm, layout.wgRightCm, layout.wgBottomCm + wall, pec);

  // Mode stirrer: rotating metal blade near the waveguide mouth.
  if (state.stirrerOn) {
    const cos = Math.cos(state.stirrerAngleRad);
    const sin = Math.sin(state.stirrerAngleRad);
    const halfLen = layout.stirrerLenCm;
    const halfThick = 0.34;
    const pad = halfLen + 0.8;
    const ix0 = Math.max(0, Math.floor((layout.stirrerXCm - pad) / dx));
    const ix1 = Math.min(n - 1, Math.ceil((layout.stirrerXCm + pad) / dx));
    const iy0 = Math.max(0, Math.floor((layout.stirrerYCm - pad) / dx));
    const iy1 = Math.min(n - 1, Math.ceil((layout.stirrerYCm + pad) / dx));
    for (let j = iy0; j <= iy1; j++) {
      const yCm = j * dx;
      const dy = yCm - layout.stirrerYCm;
      const row = j * n;
      for (let i = ix0; i <= ix1; i++) {
        const xCm = i * dx;
        const dxC = xCm - layout.stirrerXCm;
        const u = dxC * cos + dy * sin;
        const v = -dxC * sin + dy * cos;
        // Two-blade metallic paddle (slightly asymmetric to stir modes effectively).
        if ((Math.abs(u) <= halfLen && Math.abs(v) <= halfThick) || Math.hypot(dxC, dy) <= 0.55) {
          mat[row + i] = pec;
        }
      }
    }
  }

  // Food / fork item inside the cavity.
  if (state.food !== 'empty') {
    const fcx = layout.cavCenterXCm + state.foodOffsetXCm;
    const fcy = layout.cavCenterYCm + state.foodOffsetYCm;
    const cos = Math.cos(-state.foodAngleRad);
    const sin = Math.sin(-state.foodAngleRad);
    const bound = state.food === 'chocolate' ? 13.0 : state.food === 'plate' ? 9.5 : 8.5;

    const ix0 = Math.max(Math.ceil((layout.cavLeftCm + 0.1) / dx), Math.floor((fcx - bound) / dx));
    const ix1 = Math.min(Math.floor((layout.cavRightCm - 0.1) / dx), Math.ceil((fcx + bound) / dx));
    const iy0 = Math.max(Math.ceil((layout.cavTopCm + 0.1) / dx), Math.floor((fcy - bound) / dx));
    const iy1 = Math.min(Math.floor((layout.cavBottomCm - 0.1) / dx), Math.ceil((fcy + bound) / dx));

    for (let j = iy0; j <= iy1; j++) {
      const dy = j * dx - fcy;
      const row = j * n;
      for (let i = ix0; i <= ix1; i++) {
        const dxC = i * dx - fcx;
        const lx = dxC * cos - dy * sin;
        const ly = dxC * sin + dy * cos;
        const s = sampleFoodLocal(state.food, lx, ly, layout.omega);
        if (s.kind !== MAT_AIR) {
          mat[row + i] = packMaterial(s.kind, s.epsR, s.sigma);
        }
      }
    }
  }

  return mat;
}

export interface SpacingMeasurement {
  /** Positions of detected local peaks, in cm along the profile. */
  peaksCm: number[];
  /** Mean spacing between adjacent peaks, in cm. */
  meanSpacingCm: number;
  /** Estimated speed of light c = 2 * f * meanSpacing, in m/s. */
  estimatedC: number;
  /** Relative error vs exact c. */
  relativeError: number;
}

/**
 * Detect standing-wave hot-spot peaks along a 1D energy or heat profile
 * and estimate the speed of light c = 2 * f * deltaX.
 */
export function measureHotSpotSpacing(
  profile: ArrayLike<number>,
  stepCm: number,
  freqHz = FREQ_HZ,
): SpacingMeasurement | null {
  const len = profile.length;
  if (len < 12) return null;

  // Light 3-tap smoothing to ignore single-cell discretization jitter.
  const smooth = new Float32Array(len);
  let maxV = 0;
  for (let i = 0; i < len; i++) {
    const a = profile[Math.max(0, i - 1)];
    const b = profile[i];
    const c = profile[Math.min(len - 1, i + 1)];
    const v = 0.25 * a + 0.5 * b + 0.25 * c;
    smooth[i] = v;
    if (v > maxV) maxV = v;
  }
  if (maxV <= 1e-12) return null;

  // Minimum separation between distinct peaks: ~3.5 cm (> quarter wavelength).
  const minSepIdx = Math.max(2, Math.round(3.5 / stepCm));
  const threshold = maxV * 0.28;
  const rawPeaks: { idx: number; val: number; posCm: number }[] = [];

  for (let i = 2; i < len - 2; i++) {
    const v = smooth[i];
    if (v < threshold) continue;
    if (v >= smooth[i - 1] && v >= smooth[i + 1] && (v > smooth[i - 1] || v > smooth[i + 1])) {
      // Parabolic sub-sample peak refinement.
      const ym = smooth[i - 1];
      const yp = smooth[i + 1];
      const denom = ym - 2 * v + yp;
      const delta = denom < -1e-15 ? Math.max(-0.5, Math.min(0.5, (0.5 * (ym - yp)) / denom)) : 0;
      const posCm = (i + delta) * stepCm;
      if (rawPeaks.length > 0 && i - rawPeaks[rawPeaks.length - 1].idx < minSepIdx) {
        if (v > rawPeaks[rawPeaks.length - 1].val) {
          rawPeaks[rawPeaks.length - 1] = { idx: i, val: v, posCm };
        }
      } else {
        rawPeaks.push({ idx: i, val: v, posCm });
      }
    }
  }

  if (rawPeaks.length < 2) return null;
  let sumDiff = 0;
  for (let i = 1; i < rawPeaks.length; i++) {
    sumDiff += rawPeaks[i].posCm - rawPeaks[i - 1].posCm;
  }
  const meanSpacingCm = sumDiff / (rawPeaks.length - 1);
  const estimatedC = 2 * freqHz * (meanSpacingCm / 100);
  return {
    peaksCm: rawPeaks.map((p) => p.posCm),
    meanSpacingCm,
    estimatedC,
    relativeError: Math.abs(estimatedC - C_LIGHT) / C_LIGHT,
  };
}
