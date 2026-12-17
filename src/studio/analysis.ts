import { C_LIGHT, Z0 } from '../materials';
import { COURANT, DT, MU, caCb } from '../sim/constants';
import { buildPmlTables } from '../sim/pml';
import { lambdaMm, omegaFromGhz } from './materials';
import { fitStudioGrid, mmToCell, rasterizeStudioProject, resolvePortCells, type PortCell } from './raster';
import type {
  AnalysisResult,
  Complex,
  GridFit,
  PortSpec,
  RadiationPattern,
  ResonanceMarker,
  StudioProject,
} from './types';

export interface AnalyzeOptions {
  /** Max grid dimension on the longest side (default 192 for snappy <350ms runs). */
  maxCells?: number;
  /** Number of frequency points across [freqMinGhz, freqMaxGhz] (default 121). */
  numFreqs?: number;
  /** Override total time steps (auto-computed when omitted). */
  steps?: number;
  /** Number of far-field pattern frequencies cached across the band (default 17). */
  patternFreqCount?: number;
  /** Optional progress callback (0..1) and async yielding for smooth UI animation. */
  onProgress?: (fraction: number) => void;
  /** AbortSignal to cancel an in-flight analysis. */
  signal?: AbortSignal;
}

const EPS = 1e-12;

function cDiv(a: Complex, b: Complex): Complex {
  const den = b.re * b.re + b.im * b.im + 1e-30;
  return {
    re: (a.re * b.re + a.im * b.im) / den,
    im: (a.im * b.re - a.re * b.im) / den,
  };
}

function cMag(a: Complex): number {
  return Math.hypot(a.re, a.im);
}

function toDb(mag: number, floor = -60): number {
  if (mag <= 1e-6) return floor;
  return Math.max(floor, 20 * Math.log10(mag));
}

/**
 * Compute complex input impedance Z_in = Z0 * (1 + S11) / (1 - S11).
 * Clamps extreme open-circuit denominators cleanly.
 */
export function impedanceFromS11(s11: Complex, z0Ohm: number): Complex {
  const num: Complex = { re: 1 + s11.re, im: s11.im };
  const den: Complex = { re: 1 - s11.re, im: -s11.im };
  if (den.re * den.re + den.im * den.im < 1e-8) {
    return { re: z0Ohm * 1e4, im: 0 };
  }
  const ratio = cDiv(num, den);
  return { re: ratio.re * z0Ohm, im: ratio.im * z0Ohm };
}

/**
 * Evaluate exact DFT of a real time series `samples` sampled at `dtCode`
 * at normalized angular frequencies `omegas`.
 * Applies a smooth raised-cosine (Tukey) fade-out on the final 20% of steps
 * to suppress rectangular-window sidelobe leakage from slow cutoff/cavity modes.
 */
function dftReal(samples: Float64Array, dtCode: number, omegas: Float64Array, timeOffset = 0): Complex[] {
  const nFreq = omegas.length;
  const nSamp = samples.length;
  const taperStart = Math.floor(nSamp * 0.65);
  const taperLen = Math.max(1, nSamp - taperStart);
  const out: Complex[] = new Array(nFreq);
  for (let f = 0; f < nFreq; f++) {
    const w = omegas[f];
    const dw = w * dtCode;
    const cosD = Math.cos(dw);
    const sinD = Math.sin(dw);
    const t0 = timeOffset * dtCode;
    let c = Math.cos(w * t0);
    let s = -Math.sin(w * t0);
    let re = 0;
    let im = 0;
    for (let n = 0; n < nSamp; n++) {
      let v = samples[n];
      if (n >= taperStart) {
        const u = (n - taperStart) / taperLen;
        v *= 0.5 * (1 + Math.cos(Math.PI * u));
      }
      re += v * c;
      im += v * s;
      // Rotate by e^{-j w dt}
      const nextC = c * cosD + s * sinD;
      const nextS = s * cosD - c * sinD;
      c = nextC;
      s = nextS;
    }
    out[f] = { re, im };
  }
  return out;
}

interface ContourCell {
  i: number;
  j: number;
  /** Outward unit normal (nx, ny). */
  nx: number;
  ny: number;
  /** Relative position (rx, ry) in cells from contour center. */
  rx: number;
  ry: number;
}

function buildHuygensContour(fit: GridFit): ContourCell[] {
  const pad = fit.pml + 4;
  const x0 = Math.max(2, Math.min(fit.width - 4, pad));
  const x1 = Math.max(x0 + 2, fit.width - 1 - pad);
  const y0 = Math.max(2, Math.min(fit.height - 4, pad));
  const y1 = Math.max(y0 + 2, fit.height - 1 - pad);
  const cx = (x0 + x1) * 0.5;
  const cy = (y0 + y1) * 0.5;

  const cells: ContourCell[] = [];
  // Top edge (ny = -1)
  for (let i = x0; i <= x1; i++) {
    cells.push({ i, j: y0, nx: 0, ny: -1, rx: i - cx, ry: y0 - cy });
  }
  // Bottom edge (ny = +1)
  for (let i = x0; i <= x1; i++) {
    cells.push({ i, j: y1, nx: 0, ny: 1, rx: i - cx, ry: y1 - cy });
  }
  // Left edge (nx = -1), excluding corners already counted
  for (let j = y0 + 1; j < y1; j++) {
    cells.push({ i: x0, j, nx: -1, ny: 0, rx: x0 - cx, ry: j - cy });
  }
  // Right edge (nx = +1), excluding corners
  for (let j = y0 + 1; j < y1; j++) {
    cells.push({ i: x1, j, nx: 1, ny: 0, rx: x1 - cx, ry: j - cy });
  }
  return cells;
}

/**
 * Compute 2D TMz far-field radiation pattern from accumulated Huygens contour phasors.
 *
 * For time convention e^{+jωt} (DFT with e^{-jωt}):
 *   J_sz = n_x H_y - n_y H_x
 *   E_z^{far}(φ) ∝ ∮ [ -Z_0 J_sz(r') + (r̂ · n̂) E_z(r') ] e^{+j k (r' · r̂)} dl'
 *
 * In normalized solver units Z_0 = 1 and k = ω / c = ω.
 */
function computeRadiationPattern(
  contour: readonly ContourCell[],
  ezRe: Float64Array,
  ezIm: Float64Array,
  jsRe: Float64Array,
  jsIm: Float64Array,
  kCode: number,
  freqGhz: number,
): RadiationPattern {
  const nAng = 180; // 2-degree steps around 360 deg
  const anglesDeg: number[] = new Array(nAng);
  const rawMag = new Float64Array(nAng);
  let maxMag = 0;

  for (let a = 0; a < nAng; a++) {
    const deg = a * 2;
    anglesDeg[a] = deg;
    const rad = (deg * Math.PI) / 180;
    const rHatX = Math.cos(rad);
    const rHatY = Math.sin(rad);

    let sumRe = 0;
    let sumIm = 0;
    for (let c = 0; c < contour.length; c++) {
      const cell = contour[c];
      const rDotN = rHatX * cell.nx + rHatY * cell.ny;
      // Integrand before phase factor: (-J_sz) + (rHat · nHat) * E_z
      const baseRe = -jsRe[c] + rDotN * ezRe[c];
      const baseIm = -jsIm[c] + rDotN * ezIm[c];

      const phase = kCode * (cell.rx * rHatX + cell.ry * rHatY);
      const cp = Math.cos(phase);
      const sp = Math.sin(phase);
      sumRe += baseRe * cp - baseIm * sp;
      sumIm += baseRe * sp + baseIm * cp;
    }
    const mag = Math.hypot(sumRe, sumIm);
    rawMag[a] = mag;
    if (mag > maxMag) maxMag = mag;
  }

  const norm = maxMag > 1e-20 ? maxMag : 1;
  const magLinear: number[] = new Array(nAng);
  const magDb: number[] = new Array(nAng);
  let sumPower = 0;
  let peakIdx = 0;

  for (let a = 0; a < nAng; a++) {
    const lin = rawMag[a] / norm;
    magLinear[a] = lin;
    magDb[a] = toDb(lin, -40);
    sumPower += lin * lin;
    if (rawMag[a] > rawMag[peakIdx]) peakIdx = a;
  }

  const avgPower = sumPower / nAng;
  const directivityLin = avgPower > 1e-12 ? 1 / avgPower : 1;
  const directivityDb = 10 * Math.log10(Math.max(1, directivityLin));

  let peakAngleDeg = anglesDeg[peakIdx];
  if (peakAngleDeg > 180) peakAngleDeg -= 360;

  // Front-to-back ratio (peak vs opposite direction)
  const backIdx = (peakIdx + nAng / 2) % nAng;
  const backLin = Math.max(magLinear[backIdx], 1e-4);
  const frontToBackDb = Math.min(40, Math.max(0, -20 * Math.log10(backLin)));

  // Half-power beamwidth (-3 dB = 0.7071 linear) walking out from peak
  const threshold = Math.SQRT1_2;
  let leftSteps = 0;
  let rightSteps = 0;
  while (leftSteps < nAng / 2 && magLinear[(peakIdx - leftSteps + nAng) % nAng] >= threshold) {
    leftSteps++;
  }
  while (rightSteps < nAng / 2 && magLinear[(peakIdx + rightSteps) % nAng] >= threshold) {
    rightSteps++;
  }
  const totalDeg = (leftSteps + rightSteps - 1) * 2;
  const hpbwDeg = totalDeg > 0 && totalDeg < 350 ? totalDeg : null;

  return {
    freqGhz,
    anglesDeg,
    magLinear,
    magDb,
    peakAngleDeg,
    directivityDb,
    hpbwDeg,
    frontToBackDb,
  };
}

/** Detect clean local minima in |S11| dB as resonance markers. */
export function detectResonances(
  freqsGhz: readonly number[],
  s11Db: readonly number[],
  zIn: readonly Complex[],
): ResonanceMarker[] {
  const n = freqsGhz.length;
  if (n < 5) return [];

  const candidates: ResonanceMarker[] = [];
  for (let i = 1; i < n - 1; i++) {
    const v = s11Db[i];
    if (v > -3.0) continue;
    if (v <= s11Db[i - 1] && v < s11Db[i + 1]) {
      // Parabolic refinement for frequency
      const y0 = s11Db[i - 1];
      const y1 = v;
      const y2 = s11Db[i + 1];
      const denom = y0 - 2 * y1 + y2;
      const delta = Math.abs(denom) > 1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
      const df = freqsGhz[1] - freqsGhz[0];
      const fRes = freqsGhz[i] + delta * df;

      // Estimate -10 dB bandwidth (or +3 dB above minimum if dip is shallower than -10 dB)
      const level = y1 <= -10 ? -10 : y1 + 3;
      let fLo: number | null = null;
      let fHi: number | null = null;
      for (let k = i; k > 0; k--) {
        if (s11Db[k - 1] >= level && s11Db[k] < level) {
          const t = (level - s11Db[k]) / Math.max(EPS, s11Db[k - 1] - s11Db[k]);
          fLo = freqsGhz[k] - t * df;
          break;
        }
      }
      for (let k = i; k < n - 1; k++) {
        if (s11Db[k + 1] >= level && s11Db[k] < level) {
          const t = (level - s11Db[k]) / Math.max(EPS, s11Db[k + 1] - s11Db[k]);
          fHi = freqsGhz[k] + t * df;
          break;
        }
      }
      const bw = fLo !== null && fHi !== null && fHi > fLo ? fHi - fLo : null;
      const q = bw && bw > 1e-4 ? fRes / bw : null;

      candidates.push({
        freqGhz: fRes,
        s11Db: y1,
        bandwidthGhz: bw,
        qFactor: q,
        zIn: zIn[i],
      });
    }
  }

  // Sort deepest return loss first, keep top 4 well-separated dips
  candidates.sort((a, b) => a.s11Db - b.s11Db);
  const picked: ResonanceMarker[] = [];
  const minSep = (freqsGhz[n - 1] - freqsGhz[0]) * 0.06;
  for (const c of candidates) {
    if (picked.every((p) => Math.abs(p.freqGhz - c.freqGhz) >= minSep)) {
      picked.push(c);
      if (picked.length >= 4) break;
    }
  }
  picked.sort((a, b) => a.freqGhz - b.freqGhz);
  return picked;
}

interface SimRunConfig {
  fit: GridFit;
  material: Uint32Array;
  port1: PortSpec;
  port2: PortSpec | null;
  p1Cells: PortCell[];
  p2Cells: PortCell[];
  monitorCells: PortCell[];
  probeIndices: { id: string; idx: number }[];
  steps: number;
  omegaCenter: number;
  t0: number;
  tau: number;
  contour: ContourCell[];
  patternOmegas: Float64Array;
  collectContour: boolean;
  onProgress?: (f: number) => void;
  progressBase: number;
  progressSpan: number;
  signal?: AbortSignal;
}

interface SimRunOutput {
  es: Float64Array;
  v1: Float64Array;
  v2: Float64Array | null;
  mon: Float64Array;
  probes: Record<string, Float64Array>;
  contourEzRe: Float64Array[];
  contourEzIm: Float64Array[];
  contourJsRe: Float64Array[];
  contourJsIm: Float64Array[];
}

/**
 * Fast, flat-array 2D TMz FDTD runner using the exact same Yee + CPML stencil
 * as `src/sim/cpu.ts`, extended with:
 *   - Semi-implicit Thevenin resistive lumped port (mode === 'lumped')
 *   - Soft plane-wave excitation + reference monitor (mode === 'plane')
 *   - On-the-fly multi-frequency NTFF Huygens contour DFT
 *   - Point field probes
 */
async function runFdtdBroadband(cfg: SimRunConfig): Promise<SimRunOutput> {
  const { fit, material, port1, p1Cells, p2Cells, monitorCells, probeIndices, steps, omegaCenter, t0, tau } = cfg;
  const w = fit.width;
  const h = fit.height;
  const n = w * h;
  const dt = DT;
  const db = dt / MU;

  const ez = new Float32Array(n);
  const hx = new Float32Array(n);
  const hy = new Float32Array(n);
  const psiEx = new Float32Array(n);
  const psiEy = new Float32Array(n);
  const psiHx = new Float32Array(n);
  const psiHy = new Float32Array(n);

  // Precompute per-cell Ca, Cb for maximum JIT throughput
  const ca = new Float32Array(n);
  const cb = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const c = caCb(material[i], dt);
    ca[i] = c.ca;
    cb[i] = c.cb;
  }

  // Port 1 resistive Thevenin coefficients (mode === 'lumped')
  const isLumped = port1.mode === 'lumped';
  const rNorm1 = p1Cells.length > 1 ? 0.5 : Math.max(0.02, Math.min(5.0, port1.z0Ohm / Z0));
  const p1Idx = new Int32Array(p1Cells.length);
  const p1W = new Float64Array(p1Cells.length);
  const p1Cs = new Float32Array(p1Cells.length);
  let p1W2 = 0;

  for (let k = 0; k < p1Cells.length; k++) {
    const id = p1Cells[k].j * w + p1Cells[k].i;
    p1Idx[k] = id;
    p1W[k] = p1Cells[k].weight;
    p1W2 += p1Cells[k].weight * p1Cells[k].weight;
    if (isLumped) {
      const word = material[id];
      const kind = word & 0xff;
      const epsR = kind >= 2 ? Math.max(1, ((word >>> 8) & 0xffff) / 1000) : 1;
      const sigMat = kind >= 2 ? ((word >>> 24) & 0xff) / 200 : 0;
      const sigEff = sigMat + 1 / rNorm1;
      const s = (sigEff * dt) / (2 * epsR);
      const den = 1 + s;
      ca[id] = (1 - s) / den;
      cb[id] = dt / epsR / den;
      p1Cs[k] = dt / (epsR * rNorm1) / den;
    }
  }
  if (p1W2 <= 0) p1W2 = 1;

  // Port 2 setup (optional)
  const hasP2 = cfg.port2 !== null && p2Cells.length > 0;
  const p2Idx = new Int32Array(p2Cells.length);
  const p2W = new Float64Array(p2Cells.length);
  let p2W2 = 0;
  let p2UsePowerWave = false;
  let p2Nx = 1;
  let p2Ny = 0;
  if (hasP2 && cfg.port2) {
    const isSingleLoad = p2Cells.length === 1 && cfg.port2.mode === 'lumped';
    p2UsePowerWave = !isSingleLoad;
    if (p2UsePowerWave) {
      const dxp = cfg.port2.x - port1.x;
      const dyp = cfg.port2.y - port1.y;
      const len = Math.hypot(dxp, dyp);
      if (len > 1e-6) {
        p2Nx = dxp / len;
        p2Ny = dyp / len;
      }
    }
    const rNorm2 = Math.max(0.02, Math.min(5.0, cfg.port2.z0Ohm / Z0));
    for (let k = 0; k < p2Cells.length; k++) {
      const id = p2Cells[k].j * w + p2Cells[k].i;
      p2Idx[k] = id;
      p2W[k] = p2Cells[k].weight;
      p2W2 += p2Cells[k].weight * p2Cells[k].weight;
      if (isSingleLoad) {
        const word = material[id];
        const kind = word & 0xff;
        const epsR = kind >= 2 ? Math.max(1, ((word >>> 8) & 0xffff) / 1000) : 1;
        const sigMat = kind >= 2 ? ((word >>> 24) & 0xff) / 200 : 0;
        const sigEff = sigMat + 1 / rNorm2;
        const s = (sigEff * dt) / (2 * epsR);
        const den = 1 + s;
        ca[id] = (1 - s) / den;
        cb[id] = dt / epsR / den;
      }
    }
  }
  if (p2W2 <= 0) p2W2 = 1;

  // Monitor line cells (for plane-wave calibration)
  const monIdx = new Int32Array(monitorCells.length);
  const monW = new Float64Array(monitorCells.length);
  let monWSum = 0;
  for (let k = 0; k < monitorCells.length; k++) {
    monIdx[k] = monitorCells[k].j * w + monitorCells[k].i;
    monW[k] = monitorCells[k].weight;
    monWSum += monitorCells[k].weight;
  }
  if (monWSum <= 0) monWSum = 1;

  // Unpack CPML tables into flat 1D arrays for zero-allocation inner loops
  const pml = buildPmlTables(w, h, fit.pml, fit.pml).data;
  const xNodeA = new Float32Array(w);
  const xNodeB = new Float32Array(w);
  const xNodeK = new Float32Array(w);
  const xFaceA = new Float32Array(w);
  const xFaceB = new Float32Array(w);
  const xFaceK = new Float32Array(w);
  for (let i = 0; i < w; i++) {
    const o = i * 6;
    xNodeA[i] = pml[o];
    xNodeB[i] = pml[o + 1];
    xNodeK[i] = pml[o + 2];
    xFaceA[i] = pml[o + 3];
    xFaceB[i] = pml[o + 4];
    xFaceK[i] = pml[o + 5];
  }
  const yNodeA = new Float32Array(h);
  const yNodeB = new Float32Array(h);
  const yNodeK = new Float32Array(h);
  const yFaceA = new Float32Array(h);
  const yFaceB = new Float32Array(h);
  const yFaceK = new Float32Array(h);
  for (let j = 0; j < h; j++) {
    const o = (w + j) * 6;
    yNodeA[j] = pml[o];
    yNodeB[j] = pml[o + 1];
    yNodeK[j] = pml[o + 2];
    yFaceA[j] = pml[o + 3];
    yFaceB[j] = pml[o + 4];
    yFaceK[j] = pml[o + 5];
  }

  // Time series buffers
  const esSeries = new Float64Array(steps);
  const v1Series = new Float64Array(steps);
  const v2Series = hasP2 ? new Float64Array(steps) : null;
  const monSeries = new Float64Array(steps);
  const probeBuffers: Record<string, Float64Array> = {};
  for (const p of probeIndices) probeBuffers[p.id] = new Float64Array(steps);

  // NTFF Huygens contour running DFT accumulators
  const nPat = cfg.collectContour ? cfg.patternOmegas.length : 0;
  const nCon = cfg.contour.length;
  const contourEzRe: Float64Array[] = [];
  const contourEzIm: Float64Array[] = [];
  const contourJsRe: Float64Array[] = [];
  const contourJsIm: Float64Array[] = [];
  const conIdx = new Int32Array(nCon);
  const conNx = new Float32Array(nCon);
  const conNy = new Float32Array(nCon);
  for (let c = 0; c < nCon; c++) {
    conIdx[c] = cfg.contour[c].j * w + cfg.contour[c].i;
    conNx[c] = cfg.contour[c].nx;
    conNy[c] = cfg.contour[c].ny;
  }
  for (let f = 0; f < nPat; f++) {
    contourEzRe.push(new Float64Array(nCon));
    contourEzIm.push(new Float64Array(nCon));
    contourJsRe.push(new Float64Array(nCon));
    contourJsIm.push(new Float64Array(nCon));
  }

  // Running phasor oscillators for contour frequencies (at n+1 for Ez, and n+0.5 for H)
  const patCosE = new Float64Array(nPat);
  const patSinE = new Float64Array(nPat);
  const patCosH = new Float64Array(nPat);
  const patSinH = new Float64Array(nPat);
  const patCosD = new Float64Array(nPat);
  const patSinD = new Float64Array(nPat);
  for (let f = 0; f < nPat; f++) {
    const om = cfg.patternOmegas[f];
    patCosD[f] = Math.cos(om * dt);
    patSinD[f] = Math.sin(om * dt);
    // Step 0 evaluates H at t = 0.5*dt, E at t = 1.0*dt
    patCosH[f] = Math.cos(om * 0.5 * dt);
    patSinH[f] = -Math.sin(om * 0.5 * dt);
    patCosE[f] = Math.cos(om * 1.0 * dt);
    patSinE[f] = -Math.sin(om * 1.0 * dt);
  }

  const prevEzP1 = new Float64Array(p1Cells.length);
  const prevEzP2 = new Float64Array(p2Cells.length);

  // Yield periodically if onProgress is provided so the browser never drops a frame
  const chunkSize = cfg.onProgress ? 80 : steps;

  for (let stepStart = 0; stepStart < steps; stepStart += chunkSize) {
    if (cfg.signal?.aborted) throw new DOMException('Analysis cancelled', 'AbortError');
    const stepEnd = Math.min(steps, stepStart + chunkSize);

    for (let nStep = stepStart; nStep < stepEnd; nStep++) {
      // 1. Update H^{n+1/2} from Ez^n
      for (let j = 0; j < h - 1; j++) {
        const fa = yFaceA[j];
        const fb = yFaceB[j];
        const fk = yFaceK[j];
        const row = j * w;
        const rowNext = (j + 1) * w;
        for (let i = 0; i < w; i++) {
          const id = row + i;
          const dEz = ez[rowNext + i] - ez[id];
          const psi = fb * psiHy[id] + fa * dEz;
          psiHy[id] = psi;
          hx[id] -= db * (dEz * fk + psi);
        }
      }

      for (let j = 0; j < h; j++) {
        const row = j * w;
        for (let i = 0; i < w - 1; i++) {
          const id = row + i;
          const dEz = ez[id + 1] - ez[id];
          const psi = xFaceB[i] * psiHx[id] + xFaceA[i] * dEz;
          psiHx[id] = psi;
          hy[id] += db * (dEz * xFaceK[i] + psi);
        }
      }

      // Accumulate contour tangential H^{n+1/2} (spatially averaged onto integer node (i,j))
      if (nPat > 0) {
        for (let c = 0; c < nCon; c++) {
          const id = conIdx[c];
          const hyNode = 0.5 * (hy[id] + hy[id - 1]);
          const hxNode = 0.5 * (hx[id] + hx[id - w]);
          const js = conNx[c] * hyNode - conNy[c] * hxNode;
          for (let f = 0; f < nPat; f++) {
            contourJsRe[f][c] += js * patCosH[f];
            contourJsIm[f][c] += js * patSinH[f];
          }
        }
      }

      // Save Port Ez^n for exact half-step V^{n+1/2} = 0.5*(Ez^{n+1} + Ez^n)
      for (let k = 0; k < p1Idx.length; k++) prevEzP1[k] = ez[p1Idx[k]];
      if (hasP2) {
        for (let k = 0; k < p2Idx.length; k++) prevEzP2[k] = ez[p2Idx[k]];
      }

      // 2. Update Ez^{n+1} from H^{n+1/2}
      for (let j = 1; j < h - 1; j++) {
        const ya = yNodeA[j];
        const yb = yNodeB[j];
        const yk = yNodeK[j];
        const row = j * w;
        const rowPrev = (j - 1) * w;
        for (let i = 1; i < w - 1; i++) {
          const id = row + i;
          const cA = ca[id];
          const cB = cb[id];
          if (cA === 0 && cB === 0) {
            ez[id] = 0;
            continue;
          }
          const dHy = hy[id] - hy[id - 1];
          const dHx = hx[id] - hx[rowPrev + i];
          const px = xNodeB[i] * psiEx[id] + xNodeA[i] * dHy;
          const py = yb * psiEy[id] + ya * dHx;
          psiEx[id] = px;
          psiEy[id] = py;
          const curl = dHy * xNodeK[i] + px - (dHx * yk + py);
          ez[id] = cA * ez[id] + cB * curl;
        }
      }

      // 3. Inject excitation at t = (nStep + 0.5) * dt
      const tHalf = (nStep + 0.5) * dt;
      const u = (tHalf - t0) / tau;
      const esVal = Math.exp(-u * u) * Math.cos(omegaCenter * (tHalf - t0));
      esSeries[nStep] = esVal;

      if (isLumped) {
        for (let k = 0; k < p1Idx.length; k++) {
          const id = p1Idx[k];
          ez[id] += p1Cs[k] * p1W[k] * esVal;
        }
      } else {
        // Soft plane-wave source (for Bragg mirror / incidence calibration)
        for (let k = 0; k < p1Idx.length; k++) {
          const id = p1Idx[k];
          if ((material[id] & 0xff) !== 1) {
            ez[id] += 0.25 * p1W[k] * esVal;
          }
        }
      }

      // 4. Record Port 1, Port 2, Monitor, Probes
      let v1Sum = 0;
      for (let k = 0; k < p1Idx.length; k++) {
        v1Sum += p1W[k] * 0.5 * (ez[p1Idx[k]] + prevEzP1[k]);
      }
      v1Series[nStep] = v1Sum / p1W2;

      if (v2Series) {
        let v2Sum = 0;
        if (p2UsePowerWave) {
          // Exact Kurokawa outgoing power wave 0.5*(Ez + eta0 * H_out) at t=(n+0.5)*dt,
          // cancelling dispersive waveguide impedance Z_wg(f) identically above cutoff.
          for (let k = 0; k < p2Idx.length; k++) {
            const id = p2Idx[k];
            const ezHalf = 0.5 * (ez[id] + prevEzP2[k]);
            const hyNode = 0.5 * (hy[id] + hy[id - 1]);
            const hxNode = 0.5 * (hx[id] + hx[id - w]);
            const hOut = -p2Nx * hyNode + p2Ny * hxNode;
            v2Sum += p2W[k] * 0.5 * (ezHalf + hOut);
          }
        } else {
          for (let k = 0; k < p2Idx.length; k++) {
            v2Sum += p2W[k] * 0.5 * (ez[p2Idx[k]] + prevEzP2[k]);
          }
        }
        v2Series[nStep] = v2Sum / p2W2;
      }

      if (monIdx.length > 0) {
        let mSum = 0;
        for (let k = 0; k < monIdx.length; k++) mSum += monW[k] * ez[monIdx[k]];
        monSeries[nStep] = mSum / monWSum;
      }

      for (const p of probeIndices) {
        probeBuffers[p.id][nStep] = ez[p.idx];
      }

      // 5. Accumulate contour Ez^{n+1} and advance oscillators
      if (nPat > 0) {
        for (let c = 0; c < nCon; c++) {
          const eVal = ez[conIdx[c]];
          for (let f = 0; f < nPat; f++) {
            contourEzRe[f][c] += eVal * patCosE[f];
            contourEzIm[f][c] += eVal * patSinE[f];
          }
        }
        for (let f = 0; f < nPat; f++) {
          const cd = patCosD[f];
          const sd = patSinD[f];
          const nce = patCosE[f] * cd + patSinE[f] * sd;
          const nse = patSinE[f] * cd - patCosE[f] * sd;
          patCosE[f] = nce;
          patSinE[f] = nse;

          const nch = patCosH[f] * cd + patSinH[f] * sd;
          const nsh = patSinH[f] * cd - patCosH[f] * sd;
          patCosH[f] = nch;
          patSinH[f] = nsh;
        }
      }
    }

    if (cfg.onProgress) {
      cfg.onProgress(cfg.progressBase + cfg.progressSpan * (stepEnd / steps));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  return {
    es: esSeries,
    v1: v1Series,
    v2: v2Series,
    mon: monSeries,
    probes: probeBuffers,
    contourEzRe,
    contourEzIm,
    contourJsRe,
    contourJsIm,
  };
}

/**
 * Run full broadband S-parameter + Near-to-Far-Field radiation pattern analysis
 * on a StudioProject.
 */
export async function analyzeStudioProject(
  project: StudioProject,
  options: AnalyzeOptions = {},
): Promise<AnalysisResult> {
  const tStart = performance.now();
  const maxCells = options.maxCells ?? 192;
  const numFreqs = options.numFreqs ?? 121;
  const patternFreqCount = Math.max(3, options.patternFreqCount ?? 17);

  const fit = fitStudioGrid(project.domainMm, maxCells);
  const material = rasterizeStudioProject(project, fit);

  const port1: PortSpec = project.ports[0] ?? {
    id: 'port-default',
    name: 'P1',
    x: project.domainMm.width * 0.5,
    y: project.domainMm.height * 0.5,
    lengthMm: 0,
    angleDeg: 90,
    z0Ohm: 50,
    mode: 'lumped',
  };
  const port2: PortSpec | null = project.ports.length >= 2 ? project.ports[1] : null;

  const fMin = Math.max(0.2, Math.min(project.freqMinGhz, project.freqMaxGhz - 0.2));
  const fMax = Math.max(fMin + 0.2, project.freqMaxGhz);
  const fCenter = 0.5 * (fMin + fMax);
  const bwGhz = Math.max(0.5, fMax - fMin);

  // Build frequency grid
  const freqsGhz: number[] = new Array(numFreqs);
  const omegas = new Float64Array(numFreqs);
  for (let i = 0; i < numFreqs; i++) {
    const f = fMin + (i / (numFreqs - 1)) * (fMax - fMin);
    freqsGhz[i] = f;
    omegas[i] = omegaFromGhz(f, fit.dxMm);
  }

  // Build pattern frequency sample grid (including activeFreqGhz)
  const patFreqs: number[] = [];
  for (let i = 0; i < patternFreqCount; i++) {
    patFreqs.push(fMin + (i / (patternFreqCount - 1)) * (fMax - fMin));
  }
  const patternOmegas = new Float64Array(patFreqs.map((f) => omegaFromGhz(f, fit.dxMm)));

  // Gaussian pulse width tuned so band edges remain at ~-10 dB (clean SNR, snappy ringdown)
  const omegaCenter = omegaFromGhz(fCenter, fit.dxMm);
  const tauPhysSec = 0.65 / (bwGhz * 1e9);
  const dtPhysSec = (COURANT * fit.dxMm * 1e-3) / C_LIGHT;
  const tauCode = Math.max(6, (tauPhysSec / dtPhysSec) * DT);
  const t0Code = 3.8 * tauCode;

  // Choose enough steps for full pulse emission + transit + cavity ringdown
  const diag = Math.hypot(fit.width, fit.height);
  const autoSteps = Math.max(
    1100,
    Math.min(2400, Math.round((t0Code + 4.5 * tauCode + 5.0 * diag) / DT)),
  );
  const steps = options.steps ?? autoSteps;

  const p1Cells = resolvePortCells(port1, fit, material);
  const p2Cells = port2 ? resolvePortCells(port2, fit, material) : [];

  // Plane-wave monitor line (central 45% of aperture between Port 1 and DUT, avoiding edge diffraction)
  const monitorPort: PortSpec = {
    ...port1,
    x: port1.x + (port1.monitorOffsetMm ?? 20),
    lengthMm: Math.max(8, port1.lengthMm * 0.45),
  };
  const monitorCells = port1.mode === 'plane' ? resolvePortCells(monitorPort, fit) : [];

  const probeIndices = project.probes.map((p) => {
    const c = mmToCell(fit, p.x, p.y);
    const i = Math.max(1, Math.min(fit.width - 2, Math.round(c.x)));
    const j = Math.max(1, Math.min(fit.height - 2, Math.round(c.y)));
    return { id: p.id, idx: j * fit.width + i };
  });

  const contour = buildHuygensContour(fit);

  const needsRef = port1.mode === 'plane';
  let refOut: SimRunOutput | null = null;
  if (needsRef) {
    const emptyMat = new Uint32Array(fit.width * fit.height);
    refOut = await runFdtdBroadband({
      fit,
      material: emptyMat,
      port1,
      port2: null,
      p1Cells: resolvePortCells(port1, fit),
      p2Cells: [],
      monitorCells,
      probeIndices: [],
      steps,
      omegaCenter,
      t0: t0Code,
      tau: tauCode,
      contour: [],
      patternOmegas: new Float64Array(0),
      collectContour: false,
      onProgress: options.onProgress,
      progressBase: 0,
      progressSpan: 0.45,
      signal: options.signal,
    });
  }

  const dutOut = await runFdtdBroadband({
    fit,
    material,
    port1,
    port2,
    p1Cells,
    p2Cells,
    monitorCells,
    probeIndices,
    steps,
    omegaCenter,
    t0: t0Code,
    tau: tauCode,
    contour,
    patternOmegas,
    collectContour: true,
    onProgress: options.onProgress,
    progressBase: needsRef ? 0.45 : 0,
    progressSpan: needsRef ? 0.55 : 1.0,
    signal: options.signal,
  });

  // Extract S11, S21, Z_in
  const s11: Complex[] = new Array(numFreqs);
  const s11Db: number[] = new Array(numFreqs);
  const zIn: Complex[] = new Array(numFreqs);
  let s21: Complex[] | null = null;
  let s21Db: number[] | null = null;

  if (port1.mode === 'plane' && refOut) {
    // Reference-subtracted normal-incidence reflection: S11 = F{E_tot - E_inc} / F{E_inc}
    const diff = new Float64Array(steps);
    for (let k = 0; k < steps; k++) diff[k] = dutOut.mon[k] - refOut.mon[k];
    const incF = dftReal(refOut.mon, DT, omegas, 1.0);
    const refF = dftReal(diff, DT, omegas, 1.0);
    for (let f = 0; f < numFreqs; f++) {
      const gamma = cDiv(refF[f], incF[f]);
      // Passive clamp only for tiny numerical overshoot (> 1.02) at extreme edges
      const mag = cMag(gamma);
      const scale = mag > 1.02 ? 1.0 / mag : 1;
      const g: Complex = { re: gamma.re * scale, im: gamma.im * scale };
      s11[f] = g;
      s11Db[f] = toDb(cMag(g), -60);
      zIn[f] = impedanceFromS11(g, port1.z0Ohm);
    }
    if (dutOut.v2) {
      const v2F = dftReal(dutOut.v2, DT, omegas, 0.5);
      s21 = new Array(numFreqs);
      s21Db = new Array(numFreqs);
      for (let f = 0; f < numFreqs; f++) {
        const t = cDiv(v2F[f], incF[f]);
        s21[f] = t;
        s21Db[f] = toDb(cMag(t), -80);
      }
    }
  } else {
    // Exact half-step Thevenin lumped/waveguide port: S11 = 2*V1/Es - 1
    const esF = dftReal(dutOut.es, DT, omegas, 0.5);
    const v1F = dftReal(dutOut.v1, DT, omegas, 0.5);
    for (let f = 0; f < numFreqs; f++) {
      const ratio = cDiv(v1F[f], esF[f]);
      const gamma: Complex = { re: 2 * ratio.re - 1, im: 2 * ratio.im };
      s11[f] = gamma;
      s11Db[f] = toDb(cMag(gamma), -60);
      zIn[f] = impedanceFromS11(gamma, port1.z0Ohm);
    }
    if (dutOut.v2 && port2) {
      const v2F = dftReal(dutOut.v2, DT, omegas, 0.5);
      const zScale = p1Cells.length === 1 && p2Cells.length === 1 ? Math.sqrt(port1.z0Ohm / port2.z0Ohm) : 1;
      s21 = new Array(numFreqs);
      s21Db = new Array(numFreqs);
      for (let f = 0; f < numFreqs; f++) {
        const r2 = cDiv(v2F[f], esF[f]);
        const t: Complex = { re: 2 * r2.re * zScale, im: 2 * r2.im * zScale };
        s21[f] = t;
        s21Db[f] = toDb(cMag(t), -80);
      }
    }
  }

  // Probe spectra
  const probeSpectra: Record<string, number[]> = {};
  for (const p of probeIndices) {
    const pf = dftReal(dutOut.probes[p.id], DT, omegas, 1.0);
    let maxP = 0;
    const mags = pf.map((c) => {
      const m = cMag(c);
      if (m > maxP) maxP = m;
      return m;
    });
    const norm = maxP > 1e-20 ? maxP : 1;
    probeSpectra[p.id] = mags.map((m) => toDb(m / norm, -60));
  }

  const resonances = detectResonances(freqsGhz, s11Db, zIn);

  // Build far-field patterns across the sampled frequencies
  const patternsByFreq: RadiationPattern[] = [];
  for (let f = 0; f < patFreqs.length; f++) {
    patternsByFreq.push(
      computeRadiationPattern(
        contour,
        dutOut.contourEzRe[f],
        dutOut.contourEzIm[f],
        dutOut.contourJsRe[f],
        dutOut.contourJsIm[f],
        patternOmegas[f],
        patFreqs[f],
      ),
    );
  }

  // Pick pattern closest to primary resonance (or activeFreqGhz)
  const targetFreq = resonances.length > 0 ? resonances[0].freqGhz : project.activeFreqGhz;
  let bestPat = patternsByFreq[0];
  let bestDist = Infinity;
  for (const pat of patternsByFreq) {
    const d = Math.abs(pat.freqGhz - targetFreq);
    if (d < bestDist) {
      bestDist = d;
      bestPat = pat;
    }
  }

  const elapsedMs = performance.now() - tStart;
  const cellsPerLambdaMin = lambdaMm(fMax) / fit.dxMm;

  return {
    freqsGhz,
    s11,
    s11Db,
    s21,
    s21Db,
    zIn,
    z0Ohm: port1.z0Ohm,
    resonances,
    pattern: bestPat,
    patternsByFreq,
    probeSpectra,
    meta: {
      gridWidth: fit.width,
      gridHeight: fit.height,
      dxMm: fit.dxMm,
      steps,
      elapsedMs,
      cellsPerLambdaMin,
    },
  };
}
