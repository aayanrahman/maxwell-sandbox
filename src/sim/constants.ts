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
export const DEFAULT_GAIN = 2.6;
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

/**
 * Pack kind + εr + σ into a u32.
 * bits 0–7 kind, bits 8–23 εr in milli-units (1–10), bits 24–31 σ in units of 1/200.
 * σ is the normalized conductivity used by Ca/Cb (ε0 = 1). 0 is lossless.
 */
export function packMaterial(kind: number, epsR = 1, sigma = 0): number {
  const milli = Math.max(0, Math.min(65535, Math.round(epsR * 1000)));
  const sig = Math.max(0, Math.min(255, Math.round(sigma * 200)));
  return ((kind & 0xff) | (milli << 8) | (sig << 24)) >>> 0;
}

export function unpackMaterial(word: number): { kind: number; epsR: number; sigma: number } {
  const kind = word & 0xff;
  const milli = (word >>> 8) & 0xffff;
  const sigma = ((word >>> 24) & 0xff) / 200;
  // kind 2 is the slider dielectric. 3–6 are apartment walls. All of them carry εr and σ.
  if (kind === MAT_AIR || kind === MAT_PEC) return { kind, epsR: 1, sigma: 0 };
  return { kind, epsR: Math.max(1, milli / 1000), sigma };
}

/**
 * Lossy dielectric coefficients.
 * Ca = (1 − σ dt / 2ε) / (1 + σ dt / 2ε), Cb = (dt / ε) / (1 + σ dt / 2ε).
 * σ = 0 recovers the lossless update. PEC forces Ez → 0.
 */
export function caCb(word: number, dt = DT): { ca: number; cb: number } {
  const { kind, epsR, sigma } = unpackMaterial(word);
  if (kind === MAT_PEC) return { ca: 0, cb: 0 };
  const s = (sigma * dt) / (2 * epsR);
  const den = 1 + s;
  return { ca: (1 - s) / den, cb: dt / epsR / den };
}

/** 2.4 GHz free-space wavelength, metres. */
export const WIFI_HZ = 2.4e9;
export const WIFI_LAMBDA_M = 0.125;
/** Cells per free-space wavelength on the floor-plan scale. Coarse enough to span a flat, fine enough to propagate. */
export const WIFI_CELLS_PER_LAMBDA = 16;

/** One cell, in metres, at the floor-plan scale. Independent of grid size: a bigger grid is a bigger plan. */
export function metresPerCell(): number {
  return WIFI_LAMBDA_M / WIFI_CELLS_PER_LAMBDA;
}

/**
 * Width of a square plan that fills `cells` cells, in metres.
 * 1024 → 8.0 m, 512 → 4.0 m, 256 → 2.0 m. Cell size does not change:
 * 16 cells stay one 12.5 cm wavelength, so a phone grid is a smaller room.
 */
export function planMetres(cells: number): number {
  return cells * metresPerCell();
}

/**
 * Brush presets at 2.4 GHz and 16 cells per 12.5 cm (dx = 7.8125 mm).
 * εr and the physical σ are ITU-R P.2040-1 (plasterboard, concrete).
 * σ here is the normalized code value σ·dx·Z0. The apartment importer
 * recomputes it when the cell size changes. See src/materials.ts.
 */
export const DRYWALL = { epsR: 2.94, sigma: 0.063 };
export const CONCRETE = { epsR: 5.31, sigma: 0.195 };
