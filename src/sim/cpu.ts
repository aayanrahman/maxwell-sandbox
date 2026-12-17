import { C, COURANT, DT, DX, LINE_HIT, MU } from './constants';
import { caCb } from './constants';
import { buildPmlTables, pmlFace, pmlNode, type PmlTables } from './pml';
import type { SourceSpec } from './types';

export interface CpuSimOptions {
  /**
   * Periodic in y and no y-PML. Used by the planar pulse-speed and reflection
   * checks so a wave traveling in x is not shorted by the top and bottom PEC frame.
   * The interactive solver leaves this false; the GPU shader matches that path.
   */
  periodicY?: boolean;
  pml?: number;
}

/**
 * CPU reference for the same leapfrog the GPU runs.
 * Arithmetic is done in f64 and stored as f32, so a long GPU comparison
 * should tolerate ~1e-4 relative drift. One-step interior checks are exact.
 */
export class CpuSim {
  readonly width: number;
  readonly height: number;
  readonly dx = DX;
  readonly dt = DT;
  readonly courant = COURANT;
  readonly periodicY: boolean;
  readonly pmlThickness: number;

  time = 0;
  readonly ez: Float32Array;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly psiE: Float32Array; // vec2 per cell: x = ψ_Ez,x (on ∂Hy), y = ψ_Ez,y (on ∂Hx)
  readonly psiH: Float32Array; // vec2 per cell: x = ψ_Hy,x (on ∂Ez/∂x), y = ψ_Hx,y (on ∂Ez/∂y)
  readonly material: Uint32Array;
  readonly pml: PmlTables;
  sources: SourceSpec[] = [];

  constructor(width: number, height: number, options: CpuSimOptions = {}) {
    this.width = width;
    this.height = height;
    this.periodicY = options.periodicY ?? false;
    this.pmlThickness = options.pml ?? Math.min(24, Math.floor(Math.min(width, height) / 6));
    const n = width * height;
    this.ez = new Float32Array(n);
    this.hx = new Float32Array(n);
    this.hy = new Float32Array(n);
    this.psiE = new Float32Array(n * 2);
    this.psiH = new Float32Array(n * 2);
    this.material = new Uint32Array(n);
    this.pml = buildPmlTables(width, height, this.pmlThickness, this.periodicY ? 0 : this.pmlThickness);
  }

  resetFields() {
    this.ez.fill(0);
    this.hx.fill(0);
    this.hy.fill(0);
    this.psiE.fill(0);
    this.psiH.fill(0);
    this.time = 0;
  }

  idx(i: number, j: number): number {
    return j * this.width + i;
  }

  step(n = 1) {
    for (let s = 0; s < n; s++) this.stepOnce();
  }

  /** H^{n+1/2} from Ez^n, including the CPML auxiliary on each derivative. */
  stepH() {
    const w = this.width;
    const h = this.height;
    const db = this.dt / MU;
    const yOff = w;

    const yMax = this.periodicY ? h : h - 1;
    for (let j = 0; j < yMax; j++) {
      const jn = this.periodicY ? (j + 1) % h : j + 1;
      const face = pmlFace(this.pml, yOff, j);
      for (let i = 0; i < w; i++) {
        const id = this.idx(i, j);
        const dEz = this.ez[this.idx(i, jn)] - this.ez[id];
        const psi = face.b * this.psiH[id * 2 + 1] + face.a * dEz;
        this.psiH[id * 2 + 1] = psi;
        this.hx[id] = this.hx[id] - db * (dEz * face.invK + psi);
      }
    }

    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w - 1; i++) {
        const face = pmlFace(this.pml, 0, i);
        const id = this.idx(i, j);
        const dEz = this.ez[this.idx(i + 1, j)] - this.ez[id];
        const psi = face.b * this.psiH[id * 2] + face.a * dEz;
        this.psiH[id * 2] = psi;
        this.hy[id] = this.hy[id] + db * (dEz * face.invK + psi);
      }
    }
  }

  /** Ez^{n+1} from H^{n+1/2}. Does not inject sources and does not advance time. */
  stepE() {
    const w = this.width;
    const h = this.height;
    const yOff = w;
    const j0 = this.periodicY ? 0 : 1;
    const j1 = this.periodicY ? h : h - 1;

    for (let j = j0; j < j1; j++) {
      const nodeY = pmlNode(this.pml, yOff, j);
      const jm = this.periodicY ? (j - 1 + h) % h : j - 1;
      for (let i = 1; i < w - 1; i++) {
        const nodeX = pmlNode(this.pml, 0, i);
        const id = this.idx(i, j);
        const { ca, cb } = caCb(this.material[id], this.dt);
        const dHy = this.hy[id] - this.hy[this.idx(i - 1, j)];
        const dHx = this.hx[id] - this.hx[this.idx(i, jm)];
        const psiX = nodeX.b * this.psiE[id * 2] + nodeX.a * dHy;
        const psiY = nodeY.b * this.psiE[id * 2 + 1] + nodeY.a * dHx;
        this.psiE[id * 2] = psiX;
        this.psiE[id * 2 + 1] = psiY;
        const curl = dHy * nodeX.invK + psiX - (dHx * nodeY.invK + psiY);
        let ez = ca * this.ez[id] + cb * curl;
        if (ca === 0) ez = 0;
        this.ez[id] = ez;
      }
    }

    this.inject(this.time + this.dt);

    for (let i = 0; i < w; i++) {
      if (!this.periodicY) {
        this.ez[this.idx(i, 0)] = 0;
        this.ez[this.idx(i, h - 1)] = 0;
      }
    }
    for (let j = 0; j < h; j++) {
      this.ez[this.idx(0, j)] = 0;
      this.ez[this.idx(w - 1, j)] = 0;
    }
  }

  stepOnce() {
    this.stepH();
    this.stepE();
    this.time += this.dt;
  }

  /**
   * Run the leapfrog backward one step.
   * Undo the source that was added at the current time, invert the E update,
   * then invert the H update. In lossless cells (σ = 0, outside the CPML,
   * where the auxiliary ψ stays 0) this is the exact inverse of stepOnce.
   * CPML is not time-reversible: energy that entered the absorber does not
   * come back, and ψ is left alone. This is the backward update, not a tape.
   */
  stepBackward(n = 1) {
    for (let s = 0; s < n; s++) this.stepBackwardOnce();
  }

  private stepBackwardOnce() {
    if (this.time < this.dt * 0.5) {
      this.time = 0;
      return;
    }
    this.inject(this.time, -1);
    this.reverseE();
    this.reverseH();
    this.time -= this.dt;
    if (this.time < this.dt * 0.5) this.time = 0;
  }

  /** Inverse of stepE in lossless media. Does not touch CPML auxiliaries. */
  private reverseE() {
    const w = this.width;
    const h = this.height;
    const yOff = w;
    const j0 = this.periodicY ? 0 : 1;
    const j1 = this.periodicY ? h : h - 1;

    for (let j = j0; j < j1; j++) {
      const nodeY = pmlNode(this.pml, yOff, j);
      const jm = this.periodicY ? (j - 1 + h) % h : j - 1;
      for (let i = 1; i < w - 1; i++) {
        const nodeX = pmlNode(this.pml, 0, i);
        const id = this.idx(i, j);
        const { ca, cb } = caCb(this.material[id], this.dt);
        const dHy = this.hy[id] - this.hy[this.idx(i - 1, j)];
        const dHx = this.hx[id] - this.hx[this.idx(i, jm)];
        const curl = dHy * nodeX.invK - dHx * nodeY.invK;
        let ez = this.ez[id];
        if (ca === 0) ez = 0;
        else ez = ca * ez - cb * curl;
        this.ez[id] = ez;
      }
    }

    for (let i = 0; i < w; i++) {
      if (!this.periodicY) {
        this.ez[this.idx(i, 0)] = 0;
        this.ez[this.idx(i, h - 1)] = 0;
      }
    }
    for (let j = 0; j < h; j++) {
      this.ez[this.idx(0, j)] = 0;
      this.ez[this.idx(w - 1, j)] = 0;
    }
  }

  /** Inverse of stepH in lossless media. Does not touch CPML auxiliaries. */
  private reverseH() {
    const w = this.width;
    const h = this.height;
    const db = this.dt / MU;
    const yOff = w;

    const yMax = this.periodicY ? h : h - 1;
    for (let j = 0; j < yMax; j++) {
      const jn = this.periodicY ? (j + 1) % h : j + 1;
      const face = pmlFace(this.pml, yOff, j);
      for (let i = 0; i < w; i++) {
        const id = this.idx(i, j);
        const dEz = this.ez[this.idx(i, jn)] - this.ez[id];
        this.hx[id] = this.hx[id] + db * (dEz * face.invK);
      }
    }

    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w - 1; i++) {
        const face = pmlFace(this.pml, 0, i);
        const id = this.idx(i, j);
        const dEz = this.ez[this.idx(i + 1, j)] - this.ez[id];
        this.hy[id] = this.hy[id] - db * (dEz * face.invK);
      }
    }
  }

  private inject(t: number, sign = 1) {
    const w = this.width;
    const h = this.height;
    for (const src of this.sources) {
      const wave = waveform(src, t);
      if (wave === 0) continue;
      if (src.kind === 2) {
        const x0 = Math.floor(Math.min(src.x, src.x2) - 1);
        const x1 = Math.ceil(Math.max(src.x, src.x2) + 1);
        const y0 = Math.floor(Math.min(src.y, src.y2) - 1);
        const y1 = Math.ceil(Math.max(src.y, src.y2) + 1);
        for (let j = Math.max(0, y0); j <= Math.min(h - 1, y1); j++) {
          for (let i = Math.max(0, x0); i <= Math.min(w - 1, x1); i++) {
            if (distToSeg(i, j, src.x, src.y, src.x2, src.y2) > LINE_HIT) continue;
            this.addSource(i, j, sign * src.amplitude * wave);
          }
        }
      } else {
        const cx = Math.round(src.x);
        const cy = Math.round(src.y);
        for (let dy = -1; dy <= 1; dy++) {
          const wy = dy === 0 ? 0.5 : 0.25;
          const j = cy + dy;
          if (j < 0 || j >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const wx = dx === 0 ? 0.5 : 0.25;
            const i = cx + dx;
            if (i >= 0 && i < w) this.addSource(i, j, sign * wx * wy * src.amplitude * wave);
          }
        }
      }
    }
  }

  private addSource(i: number, j: number, value: number) {
    if (i === 0 || i === this.width - 1) return;
    if (!this.periodicY && (j === 0 || j === this.height - 1)) return;
    const id = this.idx(i, j);
    const kind = this.material[id] & 0xff;
    if (kind === 1) return;
    this.ez[id] += value;
  }
}

export function waveform(src: SourceSpec, t: number): number {
  if (src.kind === 1) {
    const x = (t - src.t0) / Math.max(src.tau, 1e-6);
    const g = Math.exp(-x * x);
    if (src.omega === 0) return g;
    return g * Math.sin(src.omega * (t - src.t0));
  }
  return Math.sin(src.omega * t + src.phase);
}

export function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const abx = bx - ax;
  const aby = by - ay;
  const apx = px - ax;
  const apy = py - ay;
  const ab2 = abx * abx + aby * aby;
  const t = ab2 > 1e-8 ? Math.min(1, Math.max(0, (apx * abx + apy * aby) / ab2)) : 0;
  const dx = apx - abx * t;
  const dy = apy - aby * t;
  return Math.hypot(dx, dy);
}

/** One baseband gaussian at every y, so the launched wave is planar. Kind 2 is a sine line; it cannot carry this envelope. */
function gaussianSheet(x: number, height: number, t0: number, tau: number): SourceSpec[] {
  const sources: SourceSpec[] = [];
  for (let y = 0; y < height; y++) {
    sources.push({
      id: y,
      kind: 1,
      x,
      y,
      x2: x,
      y2: y,
      amplitude: 1,
      omega: 0,
      phase: 0,
      t0,
      tau,
    });
  }
  return sources;
}

/** Sub-cell peak of |Ez| along one row, between x0 and x1 inclusive. */
export function peakAlongRow(
  ez: Float32Array,
  width: number,
  y: number,
  x0: number,
  x1: number,
): { x: number; mag: number } {
  let best = x0;
  let bestV = -1;
  for (let x = x0; x <= x1; x++) {
    const v = Math.abs(ez[y * width + x]);
    if (v > bestV) {
      bestV = v;
      best = x;
    }
  }
  if (best <= x0 || best >= x1) return { x: best, mag: bestV };
  const ym = Math.abs(ez[y * width + best - 1]);
  const yp = Math.abs(ez[y * width + best + 1]);
  const denom = ym - 2 * bestV + yp;
  const delta = denom === 0 ? 0 : (0.5 * (ym - yp)) / denom;
  return { x: best + Math.max(-0.5, Math.min(0.5, delta)), mag: bestV };
}

export interface SpeedMeasurement {
  speed: number;
  error: number;
  x1: number;
  x2: number;
  n1: number;
  n2: number;
}

/**
 * Planar baseband pulse on a y-periodic strip. Differential peak motion
 * should match c = 1 within a couple percent (numerical dispersion of a
 * wide gaussian at S = 0.5 is well under that).
 */
export function measurePulseSpeed(): SpeedMeasurement {
  const width = 640;
  const height = 12;
  const pml = 24;
  const sim = new CpuSim(width, height, { periodicY: true, pml });
  const tau = 16;
  const t0 = 4 * tau;
  const srcX = 160;
  sim.sources = gaussianSheet(srcX, height, t0, tau);

  const y = height >> 1;
  const n1 = 420;
  const n2 = 700;
  sim.step(n1);
  const p1 = peakAlongRow(sim.ez, width, y, srcX + 30, width - pml - 8);
  sim.step(n2 - n1);
  const p2 = peakAlongRow(sim.ez, width, y, srcX + 30, width - pml - 8);
  const speed = (p2.x - p1.x) / ((n2 - n1) * DT);
  return {
    speed,
    error: Math.abs(speed - C) / C,
    x1: p1.x,
    x2: p2.x,
    n1,
    n2,
  };
}

export interface ReflectionMeasurement {
  ratio: number;
  incident: number;
  reflected: number;
}

/**
 * Normal-incidence pulse into the +x CPML. `ratio` is the peak |Ez| that
 * comes back to a probe divided by the incident peak at that probe.
 * The y boundaries are periodic so the only reflector is the x PML / back wall.
 */
export function measureReflection(): ReflectionMeasurement {
  const width = 800;
  const height = 8;
  const pml = 24;
  const sim = new CpuSim(width, height, { periodicY: true, pml });
  const tau = 12;
  const t0 = 4 * tau;
  // Source sits closer to the right wall than the left, so the right-hand
  // echo returns to the probe long before the left-hand echo does.
  const srcX = 520;
  const probe = 620;
  sim.sources = gaussianSheet(srcX, height, t0, tau);

  const y = height >> 1;
  const incidentEnd = Math.floor((t0 + (probe - srcX) + 6 * tau) / DT);
  const rightFace = width - 1 - pml;
  const echoTime = t0 + (rightFace - srcX) + (rightFace - probe);
  const reflectStart = Math.floor((echoTime - 3 * tau) / DT);
  const reflectEnd = Math.floor((echoTime + 6 * tau) / DT);

  let incident = 0;
  let reflected = 0;
  const steps = Math.max(reflectEnd, incidentEnd) + 2;
  for (let n = 0; n < steps; n++) {
    sim.step(1);
    const v = Math.abs(sim.ez[y * width + probe]);
    if (n < incidentEnd) incident = Math.max(incident, v);
    if (n >= reflectStart && n < reflectEnd) reflected = Math.max(reflected, v);
  }
  return { ratio: incident > 0 ? reflected / incident : 1, incident, reflected };
}

/** Group speed of a planar pulse once it is inside a dielectric of `epsR`. */
export function measureDielectricSpeed(epsR: number): SpeedMeasurement {
  const width = 720;
  const height = 8;
  const pml = 20;
  const sim = new CpuSim(width, height, { periodicY: true, pml });
  const milli = Math.round(epsR * 1000);
  const word = 2 | (milli << 8);
  const slab0 = 300;
  for (let j = 0; j < height; j++) {
    for (let i = slab0; i < width - pml; i++) sim.material[j * width + i] = word;
  }
  const tau = 14;
  const t0 = 4 * tau;
  const srcX = 80;
  sim.sources = gaussianSheet(srcX, height, t0, tau);
  const y = height >> 1;
  // Sample only after the peak is comfortably inside the slab.
  const cDielectric = C / Math.sqrt(epsR);
  const enter = slab0 + 40;
  const nEnter = Math.ceil((t0 + (enter - srcX) + 20) / DT);
  const n1 = nEnter + 40;
  const n2 = n1 + 160;
  sim.step(n1);
  const p1 = peakAlongRow(sim.ez, width, y, slab0 + 10, width - pml - 6);
  sim.step(n2 - n1);
  const p2 = peakAlongRow(sim.ez, width, y, slab0 + 10, width - pml - 6);
  const speed = (p2.x - p1.x) / ((n2 - n1) * DT);
  return {
    speed,
    error: Math.abs(speed - cDielectric) / cDielectric,
    x1: p1.x,
    x2: p2.x,
    n1,
    n2,
  };
}
