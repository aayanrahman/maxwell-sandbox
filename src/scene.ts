import {
  DEFAULT_CELLS_PER_LAMBDA,
  DEFAULT_EPS,
  DEFAULT_GAIN,
  DEFAULT_STEPS_PER_FRAME,
  MAT_AIR,
  MAT_DIELECTRIC,
  MAT_PEC,
  arrayPhase,
  omegaFromCellsPerLambda,
  packMaterial,
} from './sim/constants';
import { paintDisk, paintPolyline, paintRect } from './sim/paint';
import type { SourceSpec } from './sim/types';

export type MaterialName = 'air' | 'pec' | 'dielectric';

export interface Shape {
  kind: 'rect' | 'disk' | 'polyline';
  material: MaterialName;
  epsR?: number;
  x: number;
  y: number;
  w?: number;
  h?: number;
  r?: number;
  radius?: number;
  points?: Array<[number, number]>;
}

export interface SceneSource {
  id?: number;
  kind: 'sine' | 'gaussian' | 'line';
  x: number;
  y: number;
  x2?: number;
  y2?: number;
  amplitude?: number;
  phase?: number;
  /** Absolute sim-time of the gaussian peak. Omitted ⇒ fire at 3τ from t = 0. */
  t0?: number;
  tau?: number;
  /** Steer slider owns the phase of these elements. */
  array?: boolean;
}

export interface SceneParams {
  cellsPerLambda: number;
  epsR: number;
  stepsPerFrame: number;
  view: 'ez' | 'energy';
  steerDeg: number;
  preset: string;
  simTime?: number;
  gain?: number;
}

export interface Scene {
  version: 1;
  grid: { width: number; height: number };
  shapes: Shape[];
  sources: SceneSource[];
  params: SceneParams;
}

export function materialWord(material: MaterialName, epsR = 1): number {
  if (material === 'pec') return packMaterial(MAT_PEC, 1);
  if (material === 'dielectric') return packMaterial(MAT_DIELECTRIC, Math.min(10, Math.max(1, epsR)));
  return packMaterial(MAT_AIR, 1);
}

export function rasterize(scene: Scene): Uint32Array {
  const { width, height } = scene.grid;
  const mat = new Uint32Array(width * height);
  for (const shape of scene.shapes) {
    const word = materialWord(shape.material, shape.epsR);
    if (shape.kind === 'rect') {
      paintRect(mat, width, height, shape.x, shape.y, shape.w ?? 0, shape.h ?? 0, word);
    } else if (shape.kind === 'disk') {
      paintDisk(mat, width, height, shape.x, shape.y, shape.r ?? 4, word);
    } else if (shape.kind === 'polyline' && shape.points && shape.points.length) {
      paintPolyline(mat, width, height, shape.points, shape.radius ?? 4, word);
    }
  }
  return mat;
}

function defaultAmp(kind: SceneSource['kind']): number {
  if (kind === 'line') return 0.05;
  if (kind === 'gaussian') return 2.4;
  return 0.55;
}

/** Source buffer for the backend. Array phases follow params.steerDeg. */
export function sourcesFromScene(scene: Scene): SourceSpec[] {
  const lam = scene.params.cellsPerLambda;
  const omega = omegaFromCellsPerLambda(lam);
  const cy = arrayCenter(scene);
  return scene.sources.map((s, i) => {
    const kind: SourceSpec['kind'] = s.kind === 'gaussian' ? 1 : s.kind === 'line' ? 2 : 0;
    const tau = s.tau ?? lam * 0.45;
    const t0 = s.t0 ?? (kind === 1 ? 3 * tau : 0);
    const phase = s.array ? arrayPhase(s.y, cy, scene.params.steerDeg, lam) : (s.phase ?? 0);
    return {
      id: s.id ?? i,
      kind,
      x: s.x,
      y: s.y,
      x2: s.x2 ?? s.x,
      y2: s.y2 ?? s.y,
      amplitude: s.amplitude ?? defaultAmp(s.kind),
      omega,
      phase,
      t0,
      tau,
    };
  });
}

function arrayCenter(scene: Scene): number {
  const ys = scene.sources.filter((s) => s.array).map((s) => s.y);
  if (!ys.length) return (scene.grid.height - 1) / 2;
  return ys.reduce((a, b) => a + b, 0) / ys.length;
}

function baseParams(preset: string, extra: Partial<SceneParams> = {}): SceneParams {
  return {
    cellsPerLambda: DEFAULT_CELLS_PER_LAMBDA,
    epsR: DEFAULT_EPS,
    stepsPerFrame: DEFAULT_STEPS_PER_FRAME,
    view: 'ez',
    steerDeg: 0,
    preset,
    simTime: 0,
    gain: DEFAULT_GAIN,
    ...extra,
  };
}

/** Solid PEC screen. The demo opens slits in it. */
export function presetSolidWall(w: number, h: number): Scene {
  const wall = wallGeom(w, h);
  return {
    version: 1,
    grid: { width: w, height: h },
    shapes: [{ kind: 'rect', material: 'pec', x: wall.x, y: 0, w: wall.w, h }],
    sources: [lineSource(w, h)],
    params: baseParams('double-slit', { cellsPerLambda: 30 }),
  };
}

export interface SlitRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function slitRects(w: number, h: number): SlitRect[] {
  const wall = wallGeom(w, h);
  const cy = (h - 1) / 2;
  const slitH = Math.max(18, Math.round(h * 0.055));
  const sep = Math.round(h * 0.15);
  const y1 = Math.round(cy - sep / 2 - slitH / 2);
  const y2 = Math.round(cy + sep / 2 - slitH / 2);
  const pad = { x: wall.x - 1, w: wall.w + 2, h: slitH };
  return [
    { ...pad, y: y1 },
    { ...pad, y: y2 },
  ];
}

function wallGeom(w: number, h: number) {
  return {
    x: Math.round(w * 0.4),
    w: Math.max(14, Math.round(w * 0.018)),
    h,
  };
}

function lineSource(w: number, h: number): SceneSource {
  const x = Math.round(w * 0.14);
  return {
    kind: 'line',
    x,
    y: Math.round(h * 0.08),
    x2: x,
    y2: Math.round(h * 0.92),
    amplitude: 0.055,
  };
}

/** Double slit plus a glass slab so the fringes compress on the far side. */
export function presetDoubleSlit(w: number, h: number): Scene {
  const scene = presetSolidWall(w, h);
  const slabX = Math.round(w * 0.64);
  scene.shapes.push(
    ...slitRects(w, h).map(
      (s): Shape => ({ kind: 'rect', material: 'air', x: s.x, y: s.y, w: s.w, h: s.h }),
    ),
    {
      kind: 'rect',
      material: 'dielectric',
      epsR: 4,
      x: slabX,
      y: Math.round(h * 0.08),
      w: Math.round(w * 0.18),
      h: Math.round(h * 0.84),
    },
  );
  scene.params.epsR = 4;
  return scene;
}

/** Nine-element array, PEC reflector a quarter-wave behind, steer ±60°. */
export function presetPhased(w: number, h: number, steerDeg = 0): Scene {
  const lam = 32;
  const n = 9;
  const d = lam / 2;
  const x = Math.round(w * 0.38);
  const cy = (h - 1) / 2;
  const face = x - lam / 4;
  const thick = Math.max(8, Math.round(w * 0.012));
  const sources: SceneSource[] = [];
  for (let i = 0; i < n; i++) {
    const y = cy + (i - (n - 1) / 2) * d;
    sources.push({
      kind: 'sine',
      x,
      y,
      amplitude: 0.4,
      array: true,
    });
  }
  const span = (n + 1) * d;
  return {
    version: 1,
    grid: { width: w, height: h },
    shapes: [
      {
        kind: 'rect',
        material: 'pec',
        x: face - thick,
        y: cy - span / 2,
        w: thick,
        h: span,
      },
    ],
    sources,
    params: baseParams('phased-array', { cellsPerLambda: lam, steerDeg }),
  };
}

/**
 * 2D dielectric-waveguide stand-in for a microstrip 90° bend.
 * A real microstrip is a 3D structure; this shows the same qualitative fact
 * that a sharp corner does not keep the guided wave bound.
 */
export function presetMicrostrip(w: number, h: number): Scene {
  const t = Math.max(14, Math.round(w * 0.02));
  const x0 = Math.round(w * 0.12);
  const x1 = Math.round(w * 0.56);
  const y0 = Math.round(h * 0.64);
  const y1 = Math.round(h * 0.2);
  return {
    version: 1,
    grid: { width: w, height: h },
    shapes: [
      { kind: 'rect', material: 'dielectric', epsR: 6, x: x0, y: y0 - t / 2, w: x1 - x0, h: t },
      { kind: 'rect', material: 'dielectric', epsR: 6, x: x1 - t / 2, y: y1, w: t, h: y0 - y1 + t / 2 },
    ],
    sources: [{ kind: 'sine', x: x0 + t, y: y0, amplitude: 0.9 }],
    params: baseParams('microstrip', { cellsPerLambda: 36, epsR: 6 }),
  };
}

/** PEC parabola, source at the focus, beam leaves to the right. */
export function presetReflector(w: number, h: number): Scene {
  const f = w * 0.11;
  const vertexX = w * 0.18;
  const yc = (h - 1) / 2;
  const aperture = h * 0.62;
  const points: Array<[number, number]> = [];
  const steps = 80;
  for (let i = 0; i <= steps; i++) {
    const y = yc - aperture / 2 + (aperture * i) / steps;
    const x = vertexX + (y - yc) ** 2 / (4 * f);
    points.push([x, y]);
  }
  return {
    version: 1,
    grid: { width: w, height: h },
    shapes: [
      {
        kind: 'polyline',
        material: 'pec',
        x: 0,
        y: 0,
        radius: Math.max(3.2, w * 0.0055),
        points,
      },
    ],
    sources: [{ kind: 'sine', x: vertexX + f, y: yc, amplitude: 0.75 }],
    params: baseParams('reflector', { cellsPerLambda: 28 }),
  };
}

/** 2D scattering analogue of a patch: metal rectangle on a dielectric, fed at one edge. */
export function presetPatch(w: number, h: number): Scene {
  const pw = Math.round(w * 0.14);
  const ph = Math.round(h * 0.1);
  const px = Math.round(w * 0.42);
  const py = Math.round(h * 0.44);
  const marginX = Math.round(w * 0.045);
  const marginY = Math.round(h * 0.07);
  return {
    version: 1,
    grid: { width: w, height: h },
    shapes: [
      {
        kind: 'rect',
        material: 'dielectric',
        epsR: 4,
        x: px - marginX,
        y: py - marginY,
        w: pw + marginX * 2,
        h: ph + marginY * 2,
      },
      { kind: 'rect', material: 'pec', x: px, y: py, w: pw, h: ph },
    ],
    sources: [{ kind: 'sine', x: px + pw * 0.72, y: py + ph + 5, amplitude: 0.75 }],
    params: baseParams('patch', { cellsPerLambda: 28, epsR: 4 }),
  };
}

export const PRESETS: { id: string; label: string; blurb: string; build: (w: number, h: number) => Scene }[] = [
  {
    id: 'double-slit',
    label: 'Double slit',
    blurb: 'Two slits, then a glass slab that shortens the wavelength',
    build: presetDoubleSlit,
  },
  {
    id: 'phased-array',
    label: 'Phased array',
    blurb: 'Nine elements, reflector a quarter-wave back. Steer with the slider.',
    build: presetPhased,
  },
  {
    id: 'microstrip',
    label: 'Microstrip bend',
    blurb: '2D stand-in for a microstrip: the 90° corner radiates',
    build: presetMicrostrip,
  },
  {
    id: 'reflector',
    label: 'Parabolic reflector',
    blurb: 'Source at the focus. The parabola sends a beam to the right.',
    build: presetReflector,
  },
  {
    id: 'patch',
    label: 'Patch',
    blurb: '2D analogue of a patch: metal on glass, fed at one edge',
    build: presetPatch,
  },
];

export function presetById(id: string, w: number, h: number): Scene {
  const found = PRESETS.find((p) => p.id === id) ?? PRESETS[0];
  return found.build(w, h);
}

export function presetBlurb(id: string): string {
  return PRESETS.find((p) => p.id === id)?.blurb ?? '';
}

/** Desktop laptops get 1024². A phone (coarse pointer and a short side) gets 512². */
export function chooseGridSize(search = ''): number {
  const requested = Number(new URLSearchParams(search).get('grid'));
  if (Number.isFinite(requested) && requested >= 128) {
    return Math.max(128, Math.round(requested / 16) * 16);
  }
  if (preferHalfRes()) return 512;
  return 1024;
}

/**
 * Hint for a WebGL2 backend: use a 512² grid (or smaller) on phones and
 * narrow windows. The WebGPU path already does this via chooseGridSize.
 */
export function preferHalfRes(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const shortSide = Math.min(window.innerWidth, window.innerHeight);
  return (coarse && shortSide < 900) || shortSide < 700;
}

/** CPML depth. Kept under a fifth of the short side so a tiny self-test grid still has an interior. */
export function pmlFor(grid: number): number {
  return Math.min(24, Math.max(8, Math.floor(grid / 20)));
}
