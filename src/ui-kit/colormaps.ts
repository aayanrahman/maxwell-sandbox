/**
 * Perceptual field colormaps for the Maxwell Sandbox design system.
 *
 * Includes a signature dark-lab diverging colormap (`lab`) plus perceptual
 * sequential and diverging alternatives (`inferno`, `plasma`, `viridis`,
 * `turbo`, `coolwarm`) with fast 256-entry RGBA lookup tables for 60fps
 * live preview rendering and CSS gradient helpers for swatches/legends.
 */

export type Rgb = readonly [number, number, number];

export type FieldColormapId = 'lab' | 'inferno' | 'plasma' | 'viridis' | 'turbo' | 'coolwarm';

export interface FieldColormap {
  id: FieldColormapId;
  label: string;
  kind: 'diverging' | 'sequential';
  description: string;
  stops: readonly Rgb[];
}

/**
 * Signature dark-lab diverging colormap:
 * Deep ice cyan (-) -> midnight obsidian (0) -> warm incandescent amber (+).
 * Designed so zero-field regions blend seamlessly into `#06080d` lab surfaces
 * while wavefronts pop with high perceptual luminance contrast.
 */
const LAB_STOPS: readonly Rgb[] = [
  [0.64, 0.95, 1.00],
  [0.18, 0.72, 0.96],
  [0.05, 0.30, 0.56],
  [0.03, 0.05, 0.09],
  [0.48, 0.16, 0.08],
  [0.95, 0.48, 0.14],
  [1.00, 0.91, 0.66],
];

const INFERNO_STOPS: readonly Rgb[] = [
  [0.015, 0.015, 0.045],
  [0.11, 0.045, 0.24],
  [0.34, 0.06, 0.43],
  [0.60, 0.13, 0.39],
  [0.83, 0.26, 0.23],
  [0.97, 0.52, 0.08],
  [0.99, 0.84, 0.35],
  [0.99, 0.99, 0.72],
];

const PLASMA_STOPS: readonly Rgb[] = [
  [0.05, 0.03, 0.35],
  [0.29, 0.01, 0.62],
  [0.54, 0.06, 0.64],
  [0.76, 0.23, 0.51],
  [0.91, 0.43, 0.36],
  [0.98, 0.68, 0.21],
  [0.94, 0.97, 0.13],
];

const VIRIDIS_STOPS: readonly Rgb[] = [
  [0.06, 0.04, 0.16],
  [0.26, 0.08, 0.41],
  [0.22, 0.32, 0.55],
  [0.13, 0.56, 0.55],
  [0.37, 0.79, 0.38],
  [0.99, 0.91, 0.15],
];

const TURBO_STOPS: readonly Rgb[] = [
  [0.12, 0.09, 0.24],
  [0.18, 0.44, 0.94],
  [0.11, 0.80, 0.75],
  [0.52, 0.96, 0.36],
  [0.96, 0.78, 0.17],
  [0.94, 0.33, 0.09],
  [0.58, 0.04, 0.03],
];

const COOLWARM_STOPS: readonly Rgb[] = [
  [0.23, 0.30, 0.75],
  [0.42, 0.57, 0.93],
  [0.71, 0.77, 0.91],
  [0.96, 0.95, 0.92],
  [0.95, 0.72, 0.62],
  [0.87, 0.40, 0.32],
  [0.71, 0.02, 0.15],
];

export const FIELD_COLORMAPS: readonly FieldColormap[] = [
  {
    id: 'lab',
    label: 'Lab Cyan/Amber',
    kind: 'diverging',
    description: 'Dark-centered diverging field map: cyan negative, obsidian zero, amber positive.',
    stops: LAB_STOPS,
  },
  {
    id: 'inferno',
    label: 'Inferno',
    kind: 'sequential',
    description: 'Perceptually uniform dark-to-incandescent energy map.',
    stops: INFERNO_STOPS,
  },
  {
    id: 'plasma',
    label: 'Plasma',
    kind: 'sequential',
    description: 'High-contrast violet-to-gold energy map.',
    stops: PLASMA_STOPS,
  },
  {
    id: 'viridis',
    label: 'Viridis',
    kind: 'sequential',
    description: 'Colorblind-safe blue-teal-yellow perceptual map.',
    stops: VIRIDIS_STOPS,
  },
  {
    id: 'turbo',
    label: 'Turbo',
    kind: 'sequential',
    description: 'Broad-spectrum perceptual rainbow for fine contour reading.',
    stops: TURBO_STOPS,
  },
  {
    id: 'coolwarm',
    label: 'Coolwarm',
    kind: 'diverging',
    description: 'Classic Moreland diverging signed-field map.',
    stops: COOLWARM_STOPS,
  },
];

const BY_ID = new Map<FieldColormapId, FieldColormap>(FIELD_COLORMAPS.map((c) => [c.id, c]));
const LUT_CACHE = new Map<FieldColormapId, Uint8ClampedArray>();

export function getColormap(id: FieldColormapId): FieldColormap {
  return BY_ID.get(id) ?? FIELD_COLORMAPS[0];
}

export function sampleColormap(id: FieldColormapId, t: number): [number, number, number] {
  const stops = getColormap(id).stops;
  const clamped = t < 0 ? 0 : t > 1 ? 1 : t;
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const f = scaled - idx;
  const a = stops[idx];
  const b = stops[idx + 1];
  return [
    a[0] + (b[0] - a[0]) * f,
    a[1] + (b[1] - a[1]) * f,
    a[2] + (b[2] - a[2]) * f,
  ];
}

/** 256-entry RGBA lookup table (length 1024) for zero-allocation 60fps canvas blits. */
export function getColormapLut(id: FieldColormapId): Uint8ClampedArray {
  const cached = LUT_CACHE.get(id);
  if (cached) return cached;
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = sampleColormap(id, i / 255);
    const o = i * 4;
    lut[o] = Math.round(r * 255);
    lut[o + 1] = Math.round(g * 255);
    lut[o + 2] = Math.round(b * 255);
    lut[o + 3] = 255;
  }
  LUT_CACHE.set(id, lut);
  return lut;
}

/** CSS `linear-gradient(90deg, ...)` string for UI swatches and legend bars. */
export function colormapGradientCss(id: FieldColormapId): string {
  const stops = getColormap(id).stops;
  const parts = stops.map((s, i) => {
    const pct = Math.round((i / (stops.length - 1)) * 100);
    return `rgb(${Math.round(s[0] * 255)} ${Math.round(s[1] * 255)} ${Math.round(s[2] * 255)}) ${pct}%`;
  });
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}
