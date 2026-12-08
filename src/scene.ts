import {
  DEFAULT_CELLS_PER_LAMBDA,
  DEFAULT_EPS,
  DEFAULT_GAIN,
  DEFAULT_STEPS_PER_FRAME,
  CONCRETE,
  DRYWALL,
  MAT_AIR,
  MAT_DIELECTRIC,
  MAT_PEC,
  WIFI_CELLS_PER_LAMBDA,
  arrayPhase,
  omegaFromCellsPerLambda,
  packMaterial,
} from './sim/constants';
import { base64urlDecode } from './codec';
import { layoutText, TEXT_LAMBDA } from './glyph';
import { paintDisk, paintPolyline, paintRect } from './sim/paint';
import type { SourceSpec } from './sim/types';

export type MaterialName = 'air' | 'pec' | 'dielectric';

export interface Shape {
  kind: 'rect' | 'disk' | 'polyline' | 'mask';
  material: MaterialName;
  epsR?: number;
  /** Normalized conductivity. 0 is lossless. See DRYWALL / CONCRETE. */
  sigma?: number;
  /** Row-major bitset, base64url. Set cells become this shape's material. */
  bits?: string;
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
  /**
   * Name cut through the metal wall when preset is `text`.
   * Copy link stores this in the hash; `?preset=text&t=` is the same string.
   */
  text?: string;
}

export interface Scene {
  version: 1;
  grid: { width: number; height: number };
  shapes: Shape[];
  sources: SceneSource[];
  params: SceneParams;
}

export function materialWord(material: MaterialName, epsR = 1, sigma = 0): number {
  if (material === 'pec') return packMaterial(MAT_PEC, 1, 0);
  if (material === 'dielectric') return packMaterial(MAT_DIELECTRIC, Math.min(10, Math.max(1, epsR)), sigma);
  return packMaterial(MAT_AIR, 1, 0);
}

function paintMask(mat: Uint32Array, width: number, height: number, bits: string, word: number) {
  let bytes: Uint8Array;
  try {
    bytes = base64urlDecode(bits);
  } catch {
    return;
  }
  const n = Math.min(mat.length, width * height);
  for (let i = 0; i < n; i++) {
    const byte = bytes[i >> 3];
    if (byte === undefined) break;
    if (byte & (1 << (i & 7))) mat[i] = word;
  }
}

export function rasterize(scene: Scene): Uint32Array {
  const { width, height } = scene.grid;
  const mat = new Uint32Array(width * height);
  for (const shape of scene.shapes) {
    const word = materialWord(shape.material, shape.epsR, shape.sigma ?? 0);
    if (shape.kind === 'mask' && shape.bits) {
      paintMask(mat, width, height, shape.bits, word);
    } else if (shape.kind === 'rect') {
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

/**
 * Opening frame of `?demo=1`: a line source already running, no wall yet.
 * The source sits close enough that, at 60fps and 4 steps, the wave reaches
 * the slit plane about a third of a second after the wall finishes.
 */
export function presetDemoOpen(w: number, h: number): Scene {
  const wall = wallGeom(w, h);
  const x = Math.max(Math.round(w * 0.08), wall.x - Math.round(w * 0.18));
  return {
    version: 1,
    grid: { width: w, height: h },
    shapes: [],
    sources: [
      {
        kind: 'line',
        x,
        y: Math.round(h * 0.06),
        x2: x,
        y2: Math.round(h * 0.94),
        amplitude: 0.055,
      },
    ],
    params: baseParams('double-slit', { cellsPerLambda: 28 }),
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

export function wallGeom(w: number, h: number) {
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

function wallBand(x: number, y: number, w: number, h: number, concrete: boolean): Shape {
  const spec = concrete ? CONCRETE : DRYWALL;
  return { kind: 'rect', material: 'dielectric', epsR: spec.epsR, sigma: spec.sigma, x, y, w, h };
}

/**
 * Sample apartment. The grid is the plan: 16 cells is one 12.5 cm wavelength,
 * so 1024 cells is 8.0 m. Outer walls and the structural wall are concrete;
 * the partitions are drywall. The router sits in the large room.
 */
export function presetWifi(w: number, h: number): Scene {
  const x0 = 0.08 * w;
  const y0 = 0.08 * h;
  const x1 = 0.92 * w;
  const y1 = 0.92 * h;
  const tC = Math.max(4, Math.round(0.016 * w));
  const tD = Math.max(2, Math.round(0.008 * w));
  const shapes: Shape[] = [
    wallBand(x0, y0, x1 - x0, tC, true),
    wallBand(x0, y1 - tC, 0.4 * w - x0, tC, true),
    wallBand(0.5 * w, y1 - tC, x1 - 0.5 * w, tC, true),
    wallBand(x0, y0, tC, y1 - y0, true),
    wallBand(x1 - tC, y0, tC, y1 - y0, true),
    wallBand(0.42 * w, y0, tC, 0.34 * h, true),
    wallBand(0.42 * w, 0.52 * h, tC, y1 - 0.52 * h, true),
    wallBand(x0, 0.5 * h, 0.28 * w, tD, false),
    wallBand(0.48 * w, 0.5 * h, 0.2 * w, tD, false),
    wallBand(0.76 * w, 0.5 * h, x1 - 0.76 * w, tD, false),
    wallBand(0.7 * w, y0, tD, 0.3 * h, false),
  ];
  return {
    version: 1,
    grid: { width: w, height: h },
    shapes,
    sources: [{ kind: 'sine', x: 0.62 * w, y: 0.3 * h, amplitude: 1.2 }],
    params: baseParams('wifi', {
      cellsPerLambda: WIFI_CELLS_PER_LAMBDA,
      epsR: DRYWALL.epsR,
      view: 'energy',
    }),
  };
}

/**
 * Typed text as solid PEC letters, plane wave from above.
 * In this 2D grid a slit is only a 1D exit profile, and a stroke along the
 * beam is a cutoff tunnel, so the letter never lights up. Metal letters
 * leave a shadow you can read and an edge wave that depends on the name.
 * `raw == null` uses the default name. Pass `allowEmpty` for a bare wave.
 */
export function presetText(w: number, h: number, raw?: string | null, allowEmpty = false): Scene {
  const pml = pmlFor(Math.min(w, h));
  const layout = layoutText({ raw, width: w, height: h, pml, allowEmpty });
  const shapes: Shape[] = layout.blocks.map(
    (block): Shape => ({ kind: 'rect', material: 'pec', x: block.x, y: block.y, w: block.w, h: block.h }),
  );
  return {
    version: 1,
    grid: { width: w, height: h },
    shapes,
    sources: [
      {
        kind: 'line',
        x: layout.source.x,
        y: layout.source.y,
        x2: layout.source.x2,
        y2: layout.source.y2,
        amplitude: 0.055,
      },
    ],
    params: baseParams('text', {
      cellsPerLambda: TEXT_LAMBDA,
      view: 'ez',
      gain: 1.7,
      text: layout.text,
    }),
  };
}

export const PRESETS: { id: string; label: string; blurb: string; build: (w: number, h: number) => Scene }[] = [
  {
    id: 'wifi',
    label: 'wi-fi',
    blurb: '2.4 GHz router. dark rooms are dead zones. 16 cells = 12.5 cm.',
    build: presetWifi,
  },
  {
    id: 'text',
    label: 'text',
    blurb: 'type a name. metal letters. the wave wraps them.',
    build: presetText,
  },
  {
    id: 'double-slit',
    label: 'double slit',
    blurb: 'two slits, then a glass slab',
    build: presetDoubleSlit,
  },
  {
    id: 'phased-array',
    label: 'phased array',
    blurb: 'nine elements. steer with the slider.',
    build: presetPhased,
  },
  {
    id: 'microstrip',
    label: 'pcb bend',
    blurb: '2d stand-in for a microstrip. the corner radiates.',
    build: presetMicrostrip,
  },
  {
    id: 'reflector',
    label: 'reflector',
    blurb: 'source at the focus.',
    build: presetReflector,
  },
  {
    id: 'patch',
    label: 'patch',
    blurb: 'metal on glass, fed at one edge.',
    build: presetPatch,
  },
];

const PRESET_ALIASES: Record<string, string> = {
  'pcb-bend': 'microstrip',
  pcb: 'microstrip',
  floorplan: 'wifi',
  'wi-fi': 'wifi',
};

export function presetById(id: string, w: number, h: number): Scene {
  const canonical = PRESET_ALIASES[id] ?? id;
  const found = PRESETS.find((p) => p.id === canonical) ?? PRESETS[0];
  return found.build(w, h);
}

export function presetBlurb(id: string): string {
  return PRESETS.find((p) => p.id === id)?.blurb ?? '';
}

export type GridBackend = 'webgpu' | 'webgl2';

/**
 * Interactive grid, in cells.
 *
 * The wi-fi scene keeps 16 cells per 12.5 cm on every size (`planMetres`),
 * so a smaller grid is a smaller floor, not a coarser wavelength:
 *   1024 → 8.0 m   WebGPU on a laptop
 *   512  → 4.0 m   WebGPU on a phone, WebGL2 on a laptop
 *   256  → 2.0 m   WebGL2 on a phone or a weak device
 * Holding the apartment at 8 m while dropping to 256 cells would leave
 * 2.4 GHz with 4 cells per wavelength, which does not propagate cleanly.
 * `?grid=` still wins (multiple of 16, minimum 128).
 */
export function resolveGridSize(
  search: string,
  backend: GridBackend,
  hints: { mobile?: boolean; weak?: boolean } = {},
): number {
  const requested = Number(new URLSearchParams(search).get('grid'));
  if (Number.isFinite(requested) && requested >= 128) {
    return Math.max(128, Math.round(requested / 16) * 16);
  }
  const tight = Boolean(hints.mobile || hints.weak);
  if (backend === 'webgl2') return tight ? 256 : 512;
  return tight ? 512 : 1024;
}

/** Desktop laptops get 1024² on WebGPU. Phones and WebGL2 get a smaller floor. */
export function chooseGridSize(search = '', backend: GridBackend = 'webgpu'): number {
  return resolveGridSize(search, backend, {
    mobile: preferHalfRes(),
    weak: lowPowerDevice(),
  });
}

/**
 * True on a phone (coarse pointer and a short side) or a narrow window.
 * Both backends use this. WebGL2 then drops one more step, to 256².
 */
export function preferHalfRes(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const shortSide = Math.min(window.innerWidth, window.innerHeight);
  return (coarse && shortSide < 900) || shortSide < 700;
}

/** Very small phones and data-saver sessions. A 4-core laptop is not this. */
function lowPowerDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
  if (nav.connection?.saveData) return true;
  const mem = nav.deviceMemory;
  if (typeof mem === 'number' && mem > 0 && mem <= 2) return true;
  const cores = nav.hardwareConcurrency ?? 8;
  return cores > 0 && cores <= 2;
}

/** CPML depth. Kept under a fifth of the short side so a tiny self-test grid still has an interior. */
export function pmlFor(grid: number): number {
  return Math.min(24, Math.max(8, Math.floor(grid / 20)));
}
