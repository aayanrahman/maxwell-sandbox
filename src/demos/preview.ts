import { CpuSim } from '../sim/cpu';
import {
  MAT_AIR,
  MAT_DIELECTRIC,
  MAT_PEC,
  arrayPhase,
  omegaFromCellsPerLambda,
  packMaterial,
} from '../sim/constants';
import { paintDisk, paintPolyline, paintRect } from '../sim/paint';
import type { SourceSpec } from '../sim/types';
import { getColormapLut, type FieldColormapId } from '../ui-kit/colormaps';
import type { DemoPreviewKind } from './registry';

const PEC = packMaterial(MAT_PEC, 1, 0);
const AIR = packMaterial(MAT_AIR, 1, 0);
const GLASS = (epsR: number, sigma = 0) => packMaterial(MAT_DIELECTRIC, epsR, sigma);

export interface MiniSimHandle {
  stepAndRender: (steps?: number) => void;
  setColormap: (id: FieldColormapId) => void;
  setPaused: (paused: boolean) => void;
  dispose: () => void;
}

interface MiniScene {
  sim: CpuSim;
  energy: Float32Array;
  mode: 'ez' | 'energy';
  gain: number;
  warmSteps: number;
  /** Optional per-frame animation hook (e.g., beam steering sweep). */
  animate?: (sim: CpuSim, frame: number) => void;
}

function makeSource(partial: Partial<SourceSpec> & { x: number; y: number; omega: number }): SourceSpec {
  return {
    id: partial.id ?? 0,
    kind: partial.kind ?? 0,
    x: partial.x,
    y: partial.y,
    x2: partial.x2 ?? partial.x,
    y2: partial.y2 ?? partial.y,
    amplitude: partial.amplitude ?? 0.9,
    omega: partial.omega,
    phase: partial.phase ?? 0,
    t0: partial.t0 ?? 0,
    tau: partial.tau ?? 6,
  };
}

/** Build a real 2D FDTD mini-simulation for each gallery tile. */
export function buildMiniScene(kind: DemoPreviewKind, w = 104, h = 68): MiniScene {
  const pml = 8;
  const sim = new CpuSim(w, h, { pml });
  const energy = new Float32Array(w * h);
  const cx = w * 0.5;
  const cy = h * 0.5;

  if (kind === 'wifi') {
    const wall = GLASS(3.2, 0.012);
    const concrete = GLASS(5.2, 0.04);
    // Outer perimeter
    paintRect(sim.material, w, h, 12, 10, w - 24, 2, concrete);
    paintRect(sim.material, w, h, 12, h - 12, w - 24, 2, concrete);
    paintRect(sim.material, w, h, 12, 10, 2, h - 20, concrete);
    paintRect(sim.material, w, h, w - 14, 10, 2, h - 20, concrete);
    // Interior rooms with doorways
    paintRect(sim.material, w, h, Math.round(w * 0.44), 10, 2, Math.round(h * 0.34), wall);
    paintRect(sim.material, w, h, Math.round(w * 0.44), Math.round(h * 0.58), 2, Math.round(h * 0.3), wall);
    paintRect(sim.material, w, h, Math.round(w * 0.44), Math.round(h * 0.48), Math.round(w * 0.24), 2, wall);
    paintRect(sim.material, w, h, Math.round(w * 0.78), Math.round(h * 0.48), Math.round(w * 0.1), 2, wall);
    paintRect(sim.material, w, h, 12, Math.round(h * 0.54), Math.round(w * 0.22), 2, wall);

    const omega = omegaFromCellsPerLambda(9);
    sim.sources = [makeSource({ x: Math.round(w * 0.29), y: Math.round(h * 0.33), omega, amplitude: 1.4 })];
    return { sim, energy, mode: 'energy', gain: 1.85, warmSteps: 48 };
  }

  if (kind === 'beam') {
    const lam = 10;
    const omega = omegaFromCellsPerLambda(lam);
    const n = 7;
    const d = lam * 0.5;
    const sx = Math.round(w * 0.24);
    paintRect(sim.material, w, h, sx - 5, Math.round(cy - (n * d) * 0.6), 3, Math.round(n * d * 1.2), PEC);

    const updateArray = (deg: number) => {
      const sources: SourceSpec[] = [];
      for (let i = 0; i < n; i++) {
        const y = cy + (i - (n - 1) / 2) * d;
        sources.push(
          makeSource({
            id: i,
            x: sx,
            y,
            omega,
            amplitude: 0.45,
            phase: arrayPhase(y, cy, deg, lam),
          }),
        );
      }
      sim.sources = sources;
    };
    updateArray(22);

    return {
      sim,
      energy,
      mode: 'ez',
      gain: 2.1,
      warmSteps: 42,
      animate: (_s, frame) => {
        const deg = Math.sin(frame * 0.022) * 44;
        updateArray(deg);
      },
    };
  }

  if (kind === 'cloak') {
    // Graded-index concentric shell around a metallic core
    paintDisk(sim.material, w, h, cx + 4, cy, 17, GLASS(1.8));
    paintDisk(sim.material, w, h, cx + 4, cy, 13, GLASS(2.8));
    paintDisk(sim.material, w, h, cx + 4, cy, 9.5, GLASS(4.2));
    paintDisk(sim.material, w, h, cx + 4, cy, 6, PEC);

    const omega = omegaFromCellsPerLambda(11);
    sim.sources = [
      makeSource({
        kind: 2,
        x: 13,
        y: 10,
        x2: 13,
        y2: h - 10,
        omega,
        amplitude: 0.14,
      }),
    ];
    return { sim, energy, mode: 'ez', gain: 2.2, warmSteps: 46 };
  }

  if (kind === 'faraday') {
    // Perforated PEC cage ring (gaps << wavelength)
    const r = 15;
    const steps = 14;
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      paintDisk(sim.material, w, h, cx + 7 + Math.cos(a) * r, cy + Math.sin(a) * r, 2.3, PEC);
    }
    const omega = omegaFromCellsPerLambda(12);
    sim.sources = [
      makeSource({
        kind: 2,
        x: 13,
        y: 10,
        x2: 13,
        y2: h - 10,
        omega,
        amplitude: 0.15,
      }),
    ];
    return { sim, energy, mode: 'energy', gain: 2.4, warmSteps: 54 };
  }

  if (kind === 'microwave') {
    // Closed metallic resonant cavity with waveguide feed
    const x0 = 18;
    const y0 = 12;
    const bw = w - 36;
    const bh = h - 24;
    paintRect(sim.material, w, h, x0, y0, bw, 3, PEC);
    paintRect(sim.material, w, h, x0, y0 + bh - 3, bw, 3, PEC);
    paintRect(sim.material, w, h, x0, y0, 3, bh, PEC);
    paintRect(sim.material, w, h, x0 + bw - 3, y0, 3, bh, PEC);
    // Feed slot
    paintRect(sim.material, w, h, x0, Math.round(cy - 4), 4, 8, AIR);

    const omega = omegaFromCellsPerLambda(11.5);
    sim.sources = [makeSource({ x: x0 + 5, y: cy, omega, amplitude: 1.0 })];
    return { sim, energy, mode: 'energy', gain: 1.4, warmSteps: 64 };
  }

  if (kind === 'stealth') {
    // Angled stealth diamond deflecting a radar beam away from the emitter
    const pts: Array<[number, number]> = [
      [cx - 8, cy],
      [cx + 10, cy - 13],
      [cx + 22, cy],
      [cx + 10, cy + 13],
      [cx - 8, cy],
    ];
    paintPolyline(sim.material, w, h, pts, 2.2, PEC);
    const omega = omegaFromCellsPerLambda(9.5);
    sim.sources = [
      makeSource({
        kind: 2,
        x: 14,
        y: cy - 14,
        x2: 14,
        y2: cy + 14,
        omega,
        amplitude: 0.17,
      }),
    ];
    return { sim, energy, mode: 'ez', gain: 2.3, warmSteps: 44 };
  }

  if (kind === 'cow') {
    // Cavity + high-permittivity rounded dielectric target (spherical cow!)
    const x0 = 16;
    const y0 = 11;
    const bw = w - 32;
    const bh = h - 22;
    paintRect(sim.material, w, h, x0, y0, bw, 2, PEC);
    paintRect(sim.material, w, h, x0, y0 + bh - 2, bw, 2, PEC);
    paintRect(sim.material, w, h, x0, y0, 2, bh, PEC);
    paintRect(sim.material, w, h, x0 + bw - 2, y0, 2, bh, PEC);

    const tissue = GLASS(6.5, 0.025);
    // Body + head silhouette
    paintDisk(sim.material, w, h, cx + 2, cy + 1, 12, tissue);
    paintDisk(sim.material, w, h, cx + 15, cy - 5, 5.5, tissue);

    const omega = omegaFromCellsPerLambda(12);
    sim.sources = [makeSource({ x: x0 + 6, y: cy, omega, amplitude: 1.15 })];
    return { sim, energy, mode: 'energy', gain: 1.65, warmSteps: 60 };
  }

  if (kind === 'studio') {
    // Parabolic mirror + dielectric prism on an optical bench
    const f = w * 0.13;
    const vx = 16;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i <= 36; i++) {
      const y = cy - 22 + (44 * i) / 36;
      const x = vx + ((y - cy) ** 2) / (4 * f);
      pts.push([x, y]);
    }
    paintPolyline(sim.material, w, h, pts, 1.8, PEC);
    // Dielectric lens slab
    paintDisk(sim.material, w, h, cx + 14, cy, 13, GLASS(4.2));
    paintRect(sim.material, w, h, Math.round(cx + 14), Math.round(cy - 14), 14, 28, AIR);

    const omega = omegaFromCellsPerLambda(10);
    sim.sources = [makeSource({ x: vx + f, y: cy, omega, amplitude: 1.15 })];
    return { sim, energy, mode: 'ez', gain: 2.1, warmSteps: 48 };
  }

  // 'sandbox' (double slit + dielectric slab)
  const wx = Math.round(w * 0.39);
  paintRect(sim.material, w, h, wx, 0, 3, h, PEC);
  paintRect(sim.material, w, h, wx - 1, Math.round(cy - 12), 5, 6, AIR);
  paintRect(sim.material, w, h, wx - 1, Math.round(cy + 6), 5, 6, AIR);
  paintRect(sim.material, w, h, Math.round(w * 0.64), 10, Math.round(w * 0.16), h - 20, GLASS(4));

  const omega = omegaFromCellsPerLambda(10);
  sim.sources = [
    makeSource({
      kind: 2,
      x: 14,
      y: 10,
      x2: 14,
      y2: h - 10,
      omega,
      amplitude: 0.15,
    }),
  ];
  return { sim, energy, mode: 'ez', gain: 2.3, warmSteps: 48 };
}

/**
 * Render the mini-FDTD state into an ImageData buffer with material overlay.
 * Pure CPU blit — ~0.1ms at 104×68.
 */
export function renderMiniSceneToPixels(
  scene: MiniScene,
  lut: Uint8ClampedArray,
  pixels: Uint8ClampedArray,
): void {
  const { sim, energy, mode, gain } = scene;
  const n = sim.width * sim.height;
  const ez = sim.ez;
  const mat = sim.material;

  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const mKind = mat[i] & 0xff;
    if (mKind === MAT_PEC) {
      pixels[o] = 203;
      pixels[o + 1] = 213;
      pixels[o + 2] = 225;
      pixels[o + 3] = 255;
      continue;
    }

    let t: number;
    if (mode === 'energy') {
      const e = Math.sqrt(energy[i]) * gain;
      t = Math.tanh(e * 1.45);
    } else {
      const v = Math.tanh(ez[i] * gain);
      t = 0.5 + 0.5 * v;
    }

    const idx = Math.max(0, Math.min(255, (t * 255) | 0)) * 4;
    let r = lut[idx];
    let g = lut[idx + 1];
    let b = lut[idx + 2];

    if (mKind === MAT_DIELECTRIC) {
      // Subtle translucent glass tint so dielectrics read crisply on dark lab bg
      r = Math.min(255, (r * 0.84 + 34) | 0);
      g = Math.min(255, (g * 0.88 + 52) | 0);
      b = Math.min(255, (b * 0.92 + 72) | 0);
    }

    pixels[o] = r;
    pixels[o + 1] = g;
    pixels[o + 2] = b;
    pixels[o + 3] = 255;
  }
}

export function stepMiniScene(scene: MiniScene, steps: number, frame: number): void {
  scene.animate?.(scene.sim, frame);
  const { sim, energy } = scene;
  const n = sim.width * sim.height;
  for (let s = 0; s < steps; s++) {
    sim.step(1);
    const ez = sim.ez;
    for (let i = 0; i < n; i++) {
      const e2 = ez[i] * ez[i];
      energy[i] = energy[i] * 0.955 + e2 * 0.045;
    }
  }
}

/**
 * Mount a live animated FDTD preview onto a `<canvas>`.
 * Automatically pauses when scrolled offscreen via IntersectionObserver.
 */
export function mountMiniPreview(
  canvas: HTMLCanvasElement,
  kind: DemoPreviewKind,
  colormapId: FieldColormapId,
  opts: { width?: number; height?: number; stepsPerFrame?: number } = {},
): MiniSimHandle {
  const w = opts.width ?? 104;
  const h = opts.height ?? 68;
  const stepsPerFrame = opts.stepsPerFrame ?? 2;

  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { alpha: false });
  const scene = buildMiniScene(kind, w, h);
  let lut = getColormapLut(colormapId);
  const img = ctx ? ctx.createImageData(w, h) : null;

  // Pre-warm so waves are visibly moving on the very first painted frame (<100ms).
  stepMiniScene(scene, scene.warmSteps, 0);
  if (ctx && img) {
    renderMiniSceneToPixels(scene, lut, img.data);
    ctx.putImageData(img, 0, 0);
  }

  let frame = 1;
  let visible = true;
  let paused = false;
  let disposed = false;
  let raf = 0;

  const observer =
    typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(
          (entries) => {
            visible = entries.some((e) => e.isIntersecting);
          },
          { rootMargin: '80px' },
        )
      : null;
  observer?.observe(canvas);

  const stepAndRender = (steps = stepsPerFrame) => {
    if (!ctx || !img) return;
    stepMiniScene(scene, steps, frame++);
    renderMiniSceneToPixels(scene, lut, img.data);
    ctx.putImageData(img, 0, 0);
  };

  const loop = () => {
    if (disposed) return;
    if (visible && !paused) stepAndRender(stepsPerFrame);
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);

  return {
    stepAndRender,
    setColormap(id: FieldColormapId) {
      lut = getColormapLut(id);
      if (ctx && img) {
        renderMiniSceneToPixels(scene, lut, img.data);
        ctx.putImageData(img, 0, 0);
      }
    },
    setPaused(next: boolean) {
      paused = next;
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      observer?.disconnect();
    },
  };
}
