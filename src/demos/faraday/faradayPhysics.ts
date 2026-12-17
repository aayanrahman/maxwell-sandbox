import { MAT_PEC, omegaFromCellsPerLambda, packMaterial } from '../../sim/constants';
import { paintDisk } from '../../sim/paint';
import type { SourceSpec } from '../../sim/types';

export type FaradayPlacement = 'outside' | 'inside';

export interface FaradayConfig {
  width: number;
  height: number;
  pml: number;
  /** Cage center in cell coords. */
  cx: number;
  cy: number;
  /** Cage radius in cells. */
  radius: number;
  /** Bar radius in cells. */
  barRadius: number;
  /** Physical gap between adjacent bars in cells (0 = solid PEC wall). */
  gapCells: number;
  /** Vacuum wavelength in cells. */
  cellsPerLambda: number;
  /** Whether the active transmitter is outside or inside the cage. */
  placement: FaradayPlacement;
  /** Custom dragged source position (optional). */
  sourcePos?: { x: number; y: number };
  /** Custom dragged probe position (optional). */
  probePos?: { x: number; y: number };
}

export interface FrequencyBand {
  id: 'fm' | 'wifi24' | 'wifi5' | 'microwave';
  label: string;
  freqLabel: string;
  wavelengthCm: number;
  cellsPerLambda: number;
  /** Recommended gap/lambda to illustrate this band's typical real-world behavior. */
  suggestedGapRatio?: number;
}

export const FREQUENCY_BANDS: readonly FrequencyBand[] = [
  {
    id: 'fm',
    label: 'FM radio',
    freqLabel: '100 MHz (λ = 3.0 m)',
    wavelengthCm: 300,
    cellsPerLambda: 56,
  },
  {
    id: 'wifi24',
    label: 'Wi-Fi 2.4',
    freqLabel: '2.4 GHz (λ = 12.5 cm)',
    wavelengthCm: 12.5,
    cellsPerLambda: 32,
  },
  {
    id: 'wifi5',
    label: 'Wi-Fi 5',
    freqLabel: '5.0 GHz (λ = 6.0 cm)',
    wavelengthCm: 6.0,
    cellsPerLambda: 18,
  },
  {
    id: 'microwave',
    label: 'Microwave',
    freqLabel: '2.45 GHz (λ = 12.2 cm)',
    wavelengthCm: 12.2,
    cellsPerLambda: 30,
    suggestedGapRatio: 0.1,
  },
];

export const FARADAY_SOURCE_AMP = 0.85;

/** Compute default source and probe positions for a given cage config. */
export function defaultFaradayPositions(cfg: Pick<FaradayConfig, 'width' | 'cx' | 'cy' | 'radius' | 'pml' | 'placement'>): {
  source: { x: number; y: number };
  probe: { x: number; y: number };
} {
  const outsideDist = Math.min(cfg.radius + Math.round(cfg.width * 0.17), cfg.cx - cfg.pml - 18);
  if (cfg.placement === 'outside') {
    return {
      source: { x: Math.round(cfg.cx - outsideDist), y: Math.round(cfg.cy) },
      probe: { x: Math.round(cfg.cx), y: Math.round(cfg.cy) },
    };
  }
  return {
    source: { x: Math.round(cfg.cx), y: Math.round(cfg.cy) },
    probe: { x: Math.round(cfg.cx + outsideDist), y: Math.round(cfg.cy) },
  };
}

/** Build a default FaradayConfig scaled nicely to any grid size. */
export function makeFaradayConfig(
  width: number,
  height: number,
  opts: {
    gapRatio?: number;
    cellsPerLambda?: number;
    placement?: FaradayPlacement;
    pml?: number;
  } = {},
): FaradayConfig {
  const pml = opts.pml ?? Math.min(24, Math.max(10, Math.floor(Math.min(width, height) / 18)));
  const cellsPerLambda = opts.cellsPerLambda ?? Math.max(18, Math.min(48, Math.round(width * 0.062)));
  const gapRatio = opts.gapRatio ?? 0.16;
  const radius = Math.round(Math.min(width, height) * 0.22);
  const barRadius = Math.max(2, Math.round(Math.min(width, height) * 0.006));
  const gapCells = Math.max(0, gapRatio * cellsPerLambda);
  return {
    width,
    height,
    pml,
    cx: Math.round(width * 0.5),
    cy: Math.round(height * 0.5),
    radius,
    barRadius,
    gapCells,
    cellsPerLambda,
    placement: opts.placement ?? 'outside',
  };
}

export interface CageBar {
  x: number;
  y: number;
  r: number;
}

/**
 * Compute the positions of the PEC wire posts around the circular Faraday cage.
 * When gapCells <= 0.5, returns a dense ring that overlaps into a solid PEC enclosure.
 */
export function computeCageBars(cfg: FaradayConfig): CageBar[] {
  const bars: CageBar[] = [];
  const circ = 2 * Math.PI * cfg.radius;
  const barDiam = Math.max(2, cfg.barRadius * 2);
  const pitch = cfg.gapCells <= 0.5 ? Math.max(1.5, cfg.barRadius * 1.1) : barDiam + cfg.gapCells;
  const count = 2 * Math.max(2, Math.round(circ / (2 * pitch)));

  // Even count + half-step offset keeps theta = 0 and theta = pi (line of sight)
  // symmetrically centered on open gaps, preventing parity jumps as the slider moves.
  const offset = Math.PI / count;
  for (let k = 0; k < count; k++) {
    const theta = offset + (2 * Math.PI * k) / count;
    bars.push({
      x: cfg.cx + cfg.radius * Math.cos(theta),
      y: cfg.cy + cfg.radius * Math.sin(theta),
      r: cfg.barRadius,
    });
  }
  return bars;
}

/** Rasterize the circular wire-mesh Faraday cage into a material buffer. */
export function rasterizeFaradayCage(cfg: FaradayConfig): Uint32Array {
  const mat = new Uint32Array(cfg.width * cfg.height);
  const pec = packMaterial(MAT_PEC);
  const bars = computeCageBars(cfg);
  for (const b of bars) {
    paintDisk(mat, cfg.width, cfg.height, b.x, b.y, b.r, pec);
  }
  return mat;
}

/** Build the single CW source spec for the Faraday cage demo. */
export function faradaySources(cfg: FaradayConfig): SourceSpec[] {
  const pos = cfg.sourcePos ?? defaultFaradayPositions(cfg).source;
  const omega = omegaFromCellsPerLambda(cfg.cellsPerLambda);
  return [
    {
      id: 1,
      kind: 0,
      x: pos.x,
      y: pos.y,
      x2: pos.x,
      y2: pos.y,
      amplitude: FARADAY_SOURCE_AMP,
      omega,
      phase: 0,
      t0: 0,
      tau: 1,
    },
  ];
}

/**
 * Expected free-space steady-state <Ez^2> at distance `dist` cells from a soft-injected
 * TMz Yee point source `ez += A * sin(omega * t)` with dt = 0.5, dx = 1.
 *
 * Derivation (2D TMz Green's function):
 * Soft source injects J_z * dt = A => I_eff = A / dt.
 * In 2D, |E_z(r)| ~ (omega * mu / 4) * sqrt(2 / (pi * k * r)) * I_eff
 *                 = (A / (2 * dt)) * sqrt(omega / (2 * pi * r))   (since k = omega, c = mu = 1)
 * Time average <Ez^2> = 0.5 * |E_z|^2 = A^2 * omega / (16 * pi * dt^2 * r).
 * With dt = 0.5, 16 * dt^2 = 4, so <Ez^2>_free = A^2 * omega / (4 * pi * r).
 * (Empirically accurate within ~1 dB in the radiation zone r > lambda/2.)
 */
export function freeSpaceMeanEz2(amplitude: number, cellsPerLambda: number, distCells: number): number {
  const omega = omegaFromCellsPerLambda(cellsPerLambda);
  const r = Math.max(4, distCells);
  return (amplitude * amplitude * omega) / (4 * Math.PI * r);
}

/**
 * Sample mean energy <Ez^2> over a small disk around the probe point and convert
 * to shielding/transmission dB relative to free space, plus 0–5 signal bars.
 */
export function evaluateFaradayProbe(
  energy: Float32Array,
  cfg: FaradayConfig,
): {
  meanEz2: number;
  refEz2: number;
  transmissionDb: number;
  signalBars: 0 | 1 | 2 | 3 | 4 | 5;
  statusLabel: string;
} {
  const defaults = defaultFaradayPositions(cfg);
  const src = cfg.sourcePos ?? defaults.source;
  const probe = cfg.probePos ?? defaults.probe;

  const rSample = Math.max(4, Math.round(cfg.cellsPerLambda * 0.42));
  const r2 = rSample * rSample;
  const x0 = Math.max(cfg.pml, Math.floor(probe.x - rSample));
  const x1 = Math.min(cfg.width - cfg.pml - 1, Math.ceil(probe.x + rSample));
  const y0 = Math.max(cfg.pml, Math.floor(probe.y - rSample));
  const y1 = Math.min(cfg.height - cfg.pml - 1, Math.ceil(probe.y + rSample));

  let sum = 0;
  let count = 0;
  for (let y = y0; y <= y1; y++) {
    const row = y * cfg.width;
    for (let x = x0; x <= x1; x++) {
      const dx = x - probe.x;
      const dy = y - probe.y;
      if (dx * dx + dy * dy <= r2) {
        sum += energy[row + x];
        count++;
      }
    }
  }
  const meanEz2 = count > 0 ? sum / count : 0;
  const dist = Math.hypot(probe.x - src.x, probe.y - src.y);
  const refEz2 = freeSpaceMeanEz2(FARADAY_SOURCE_AMP, cfg.cellsPerLambda, dist);
  const ratio = Math.max(1e-7, meanEz2 / Math.max(refEz2, 1e-12));
  const transmissionDb = Math.max(-60, Math.min(12, 10 * Math.log10(ratio)));

  let signalBars: 0 | 1 | 2 | 3 | 4 | 5 = 0;
  let statusLabel = 'NO SERVICE';
  if (transmissionDb >= -4) {
    signalBars = 5;
    statusLabel = 'FULL SIGNAL';
  } else if (transmissionDb >= -10) {
    signalBars = 4;
    statusLabel = 'STRONG';
  } else if (transmissionDb >= -17) {
    signalBars = 3;
    statusLabel = 'MODERATE';
  } else if (transmissionDb >= -24) {
    signalBars = 2;
    statusLabel = 'WEAK';
  } else if (transmissionDb >= -32) {
    signalBars = 1;
    statusLabel = 'BARELY THERE';
  }

  return { meanEz2, refEz2, transmissionDb, signalBars, statusLabel };
}
