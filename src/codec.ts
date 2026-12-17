import { parseApartment, parseFit } from './plan';
import type { Scene, SceneSource, Shape } from './scene';

/**
 * Scene → deflate (zlib, CompressionStream) → base64url.
 * The hash is `#s=` plus that string. Presets and painted scenes use one format.
 */

export async function encodeScene(scene: Scene): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(scene));
  const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(new CompressionStream('deflate'));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  return base64urlEncode(buf);
}

export async function decodeScene(payload: string): Promise<Scene> {
  const bytes = base64urlDecode(payload);
  const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(new DecompressionStream('deflate'));
  const text = await new Response(stream).text();
  return parseScene(JSON.parse(text));
}

export function parseScene(value: unknown): Scene {
  if (!value || typeof value !== 'object') throw new Error('Scene is not an object');
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1) throw new Error('Unsupported scene version');
  const grid = raw.grid as { width?: unknown; height?: unknown } | undefined;
  const width = num(grid?.width);
  const height = num(grid?.height);
  if (!width || !height || width > 4096 || height > 4096) throw new Error('Bad grid');
  const params = (raw.params ?? {}) as Record<string, unknown>;
  const shapes = Array.isArray(raw.shapes) ? raw.shapes.map(parseShape).filter((s): s is Shape => !!s) : [];
  const sources = Array.isArray(raw.sources)
    ? raw.sources.map(parseSource).filter((s): s is SceneSource => !!s)
    : [];
  const view =
    params.view === 'energy' || params.view === 'h' || params.view === 'poynting' ? params.view : 'ez';
  const beam = parseBeamParams(params.beam);
  const lecture = parseLectureParams(params.lecture);
  return {
    version: 1,
    grid: { width, height },
    shapes,
    sources,
    params: {
      cellsPerLambda: clamp(num(params.cellsPerLambda) || 32, 8, 128),
      epsR: clamp(num(params.epsR) || 4, 1, 10),
      stepsPerFrame: clamp(Math.round(num(params.stepsPerFrame) || 4), 1, 16),
      view,
      steerDeg: clamp(num(params.steerDeg) || 0, -80, 80),
      preset: typeof params.preset === 'string' ? params.preset : 'custom',
      simTime: Math.max(0, num(params.simTime) || 0),
      gain: clamp(num(params.gain) || 2.6, 0.05, 20),
      ...(typeof params.text === 'string' ? { text: cleanText(params.text) } : {}),
      ...(beam ? { beam } : {}),
      ...(lecture ? { lecture } : {}),
    },
    ...(raw.apartment ? { apartment: parseApartment(raw.apartment) } : {}),
    ...(raw.apartmentFit ? { apartmentFit: parseFit(raw.apartmentFit) } : {}),
  };
}

function parseBeamParams(value: unknown) {
  if (!value || typeof value !== 'object') return undefined;
  const b = value as Record<string, unknown>;
  const elements = clamp(Math.round(num(b.elements) || 12), 4, 32);
  const spacingLambda = clamp(num(b.spacingLambda) || 0.5, 0.25, 1.5);
  return {
    elements,
    spacingLambda,
    ...(typeof b.autoSweep === 'boolean' ? { autoSweep: b.autoSweep } : {}),
    ...(typeof b.reflector === 'boolean' ? { reflector: b.reflector } : {}),
  };
}

function parseLectureParams(value: unknown) {
  if (!value || typeof value !== 'object') return undefined;
  const l = value as Record<string, unknown>;
  const out: { speed?: number; probes?: Array<{ x: number; y: number }> } = {};
  if (typeof l.speed === 'number' && Number.isFinite(l.speed)) {
    out.speed = clamp(l.speed, 0.05, 8);
  }
  if (Array.isArray(l.probes)) {
    out.probes = l.probes
      .filter((p): p is { x: number; y: number } => Boolean(p && typeof p === 'object' && typeof (p as { x?: unknown }).x === 'number' && typeof (p as { y?: unknown }).y === 'number'))
      .slice(0, 8)
      .map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
  }
  return Object.keys(out).length ? out : undefined;
}

/** Keep the diffracted name inside the hash. The stencil is rebuilt from shapes. */
function cleanText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, '')
    .replace(/ {2,}/g, ' ')
    .replace(/^ /, '')
    .slice(0, 18);
}

function parseShape(value: unknown): Shape | null {
  if (!value || typeof value !== 'object') return null;
  const s = value as Record<string, unknown>;
  const kind = s.kind;
  if (kind !== 'rect' && kind !== 'disk' && kind !== 'polyline' && kind !== 'mask') return null;
  const material = s.material === 'pec' || s.material === 'dielectric' || s.material === 'air' ? s.material : 'air';
  const shape: Shape = {
    kind,
    material,
    x: num(s.x) || 0,
    y: num(s.y) || 0,
  };
  if (typeof s.epsR === 'number') shape.epsR = s.epsR;
  if (typeof s.sigma === 'number') shape.sigma = s.sigma;
  if (typeof s.matKind === 'number') shape.matKind = s.matKind;
  if (typeof s.bits === 'string' && s.bits.length < 400_000) shape.bits = s.bits;
  if (typeof s.w === 'number') shape.w = s.w;
  if (typeof s.h === 'number') shape.h = s.h;
  if (typeof s.r === 'number') shape.r = s.r;
  if (typeof s.radius === 'number') shape.radius = s.radius;
  if (Array.isArray(s.points)) {
    shape.points = s.points
      .filter((p): p is [number, number] => Array.isArray(p) && p.length >= 2 && typeof p[0] === 'number')
      .slice(0, 8000)
      .map((p) => [p[0], Number(p[1])] as [number, number]);
  }
  return shape;
}

function parseSource(value: unknown): SceneSource | null {
  if (!value || typeof value !== 'object') return null;
  const s = value as Record<string, unknown>;
  const kind = s.kind === 'gaussian' || s.kind === 'line' || s.kind === 'sine' ? s.kind : null;
  if (!kind) return null;
  const src: SceneSource = { kind, x: num(s.x) || 0, y: num(s.y) || 0 };
  if (typeof s.id === 'number') src.id = s.id;
  if (typeof s.x2 === 'number') src.x2 = s.x2;
  if (typeof s.y2 === 'number') src.y2 = s.y2;
  if (typeof s.amplitude === 'number') src.amplitude = s.amplitude;
  if (typeof s.phase === 'number') src.phase = s.phase;
  if (typeof s.t0 === 'number') src.t0 = s.t0;
  if (typeof s.tau === 'number') src.tau = s.tau;
  if (s.array === true) src.array = true;
  return src;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function base64urlEncode(bytes: Uint8Array): string {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64urlDecode(payload: string): Uint8Array {
  const pad = payload.length % 4 === 0 ? '' : '='.repeat(4 - (payload.length % 4));
  const b64 = payload.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Replay a shared scene from t = 0, keeping a mid-run gaussian still ahead of the clock. */
export function normalizeTiming(scene: Scene): Scene {
  const t = scene.params.simTime ?? 0;
  for (const src of scene.sources) {
    if (src.kind !== 'gaussian') continue;
    const tau = src.tau ?? scene.params.cellsPerLambda * 0.45;
    const rel = (src.t0 ?? 3 * tau) - t;
    src.t0 = rel > tau * 0.25 ? rel : 3 * tau;
  }
  scene.params.simTime = 0;
  return scene;
}
