/**
 * Normalized units for the 2D TMz solver.
 *
 *   c = 1,  μ = μ0 = 1,  ε0 = 1,  dx = dy = 1 cell.
 *
 * Time is in cell-lengths (a wave in air moves one cell per unit time).
 * Courant number S = c dt / dx = 0.5, under the 2D limit 1/sqrt(2) ≈ 0.707.
 */

export const C = 1;
export const DX = 1;
export const MU = 1;
export const EPS0 = 1;

/** Courant number. TRD locks this at 0.5. */
export const COURANT = 0.5;

/** dt = S * dx / c. */
export const DT = (COURANT * DX) / C;

export const MAT_AIR = 0;
export const MAT_PEC = 1;
export const MAT_DIELECTRIC = 2;

/** Polynomial order of the CPML conductivity grading. */
export const PML_M = 3;
/** κ at the outer edge of the PML. */
export const PML_KAPPA_MAX = 8;
/** CFS stretching at the inner edge of the PML. */
export const PML_ALPHA_MAX = 0.02;
/** Target normal-incidence amplitude reflection used to set σ_max. */
export const PML_R0 = 1e-6;
export const DEFAULT_PML = 24;

export const WORKGROUP = 16;
export const MAX_SOURCES = 32;

/**
 * A cell belongs to a line source when its center is at most this far from the segment.
 * 0.71 keeps axis-aligned lines one cell thick and diagonal lines 4-connected.
 */
export const LINE_HIT = 0.71;

export const DEFAULT_CELLS_PER_LAMBDA = 32;
export const DEFAULT_STEPS_PER_FRAME = 4;
export const DEFAULT_GAIN = 1.35;
export const DEFAULT_EPS = 4;

/** ω such that the vacuum wavelength is `cellsPerLambda` cells. */
export function omegaFromCellsPerLambda(cellsPerLambda: number): number {
  return (2 * Math.PI * C) / (cellsPerLambda * DX);
}

/**
 * Positive θ steers a y-aligned array toward +y (down the screen).
 * φ = −k (y − y0) sin θ, with k = 2π / λ.
 */
export function arrayPhase(y: number, y0: number, steerDeg: number, cellsPerLambda: number): number {
  const theta = (steerDeg * Math.PI) / 180;
  const k = (2 * Math.PI) / cellsPerLambda;
  return -k * (y - y0) * Math.sin(theta);
}

/** Pack kind + εr into a u32. εr is milli-units in bits 8..23 (range 1..10). */
export function packMaterial(kind: number, epsR = 1): number {
  const milli = Math.max(0, Math.min(65535, Math.round(epsR * 1000)));
  return (kind & 0xff) | (milli << 8);
}

export function unpackMaterial(word: number): { kind: number; epsR: number } {
  const kind = word & 0xff;
  const milli = (word >>> 8) & 0xffff;
  if (kind !== MAT_DIELECTRIC) return { kind, epsR: 1 };
  return { kind, epsR: Math.max(1, milli / 1000) };
}

/** Lossless Ca, Cb. PEC forces Ez → 0. */
export function caCb(word: number, dt = DT): { ca: number; cb: number } {
  const { kind, epsR } = unpackMaterial(word);
  if (kind === MAT_PEC) return { ca: 0, cb: 0 };
  return { ca: 1, cb: dt / epsR };
}
