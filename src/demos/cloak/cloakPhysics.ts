import { COURANT, DT, DX, omegaFromCellsPerLambda } from '../../sim/constants';
import { buildPmlTables, pmlFace, pmlNode, type PmlTables } from '../../sim/pml';

/**
 * 2D TMz Transformation-Optics Invisibility Cloak (Pendry / Schurig-Pendry-Smith, 2006)
 * using the bilinear-transform dispersive Drude FDTD scheme (Zhao, Argyropoulos & Hao,
 * Optics Express 16(9), 6717-6730, 2008).
 *
 * Ideal cylindrical cloak mapping [0, R2] -> [R1, R2]:
 *   mu_r(r)  = (r - R1) / r                          (< 1, dispersive Drude)
 *   mu_t(r)  = r / (r - R1)                          (> 1, non-dispersive)
 *   eps_z(r) = (R2 / (R2 - R1))^2 * (r - R1) / r     (< 1 near R1: Drude; >= 1: standard)
 *
 * Bilinear-transform Drude constitutive relation for a sub-unity parameter chi(w) = 1 - wp^2 / (w^2 + i*gamma*w):
 *   (c0 + q) F^{n+1} = c0 G^{n+1} - 2 G^n + c2 G^{n-1} + (2 - 2q) F^n - (c2 + q) F^{n-1}
 * where c0 = 1 + gamma*dt/2, c2 = 1 - gamma*dt/2, q = (wp*dt/2)^2.
 * Setting wp^2 = (4 / dt^2) * tan^2(w0 * dt / 2) * (1 - chi) matches the exact target chi(w0)
 * on the discrete time grid with zero artificial phase error or numerical damping.
 */

export interface CloakGeometry {
  cx: number;
  cy: number;
  r1: number;
  r2: number;
  enabled: boolean;
}

export interface CloakMaterialBuffers {
  /** Per-cell E update: [ca, cb, qE, gammaDtHalf] (4 floats per cell). ca = 0 => PEC. */
  eMat: Float32Array;
  /** At Hx face (i, j+0.5): [cosT, sinT, invMuT, qM] (4 floats per cell). */
  hxMat: Float32Array;
  /** At Hy face (i+0.5, j): [cosT, sinT, invMuT, qM] (4 floats per cell). */
  hyMat: Float32Array;
  /** Visual material tag per cell: 0 air, 1 PEC core, 2 cloak shell (packed with radial t), 3 divider. */
  visMat: Uint32Array;
}

export interface CloakParams {
  width: number;
  height: number;
  pml: number;
  /** Design vacuum wavelength in cells (where Drude mu_r and eps_z match the TO profile). */
  designLambda: number;
  /** Active source wavelength in cells (equals designLambda when tuned; detuning degrades cloak). */
  sourceLambda: number;
  /** Drude damping ratio gamma / omega0. Tiny value keeps the cloak lossless yet long-time stable. */
  gammaRatio: number;
  /** Minimum regularized (r - R1)/r near inner boundary to avoid singularity. */
  muMin: number;
  /** List of objects (1 for single mode, 2 for split before/after mode). */
  objects: CloakGeometry[];
  /** Optional horizontal PEC divider y-coord for split before/after mode (-1 if none). */
  dividerY?: number;
}

export const DEFAULT_CLOAK_GAMMA = 0.0015;
export const DEFAULT_CLOAK_MU_MIN = 0.04;

/**
 * Regularized radial transformation ratio u = (r - R1) / r, clamped from below by muMin.
 * Keeps the outer cloak exact to Pendry's profile and only clamps the singular innermost cells.
 */
function radialRatio(r: number, r1: number, _r2: number, muMin: number): number {
  const raw = (r - r1) / Math.max(r, 1e-3);
  return Math.max(muMin, raw);
}

/**
 * Build per-cell material tables for E, Hx, and Hy.
 * Shared between the CPU reference solver and the WebGPU / WebGL2 backends.
 */
export function buildCloakMaterials(params: CloakParams): CloakMaterialBuffers {
  const { width, height, designLambda, gammaRatio, muMin, objects, dividerY = -1 } = params;
  const n = width * height;
  const eMat = new Float32Array(n * 4);
  const hxMat = new Float32Array(n * 4);
  const hyMat = new Float32Array(n * 4);
  const visMat = new Uint32Array(n);

  const w0 = omegaFromCellsPerLambda(designLambda);
  // Pre-warped bilinear Drude parameter: q = tan^2(w0 * dt / 2) * (1 - chi)
  const tanHalf = Math.tan(0.5 * w0 * DT);
  const qUnit = tanHalf * tanHalf;
  const gHalf = 0.5 * gammaRatio * w0 * DT;

  for (let i = 0; i < n; i++) {
    const o = i * 4;
    eMat[o] = 1;
    eMat[o + 1] = DT;
    eMat[o + 2] = 0;
    eMat[o + 3] = 0;

    hxMat[o] = 1;
    hxMat[o + 1] = 0;
    hxMat[o + 2] = 1;
    hxMat[o + 3] = 0;

    hyMat[o] = 1;
    hyMat[o + 1] = 0;
    hyMat[o + 2] = 1;
    hyMat[o + 3] = 0;
  }

  const evalCloakAt = (
    x: number,
    y: number,
  ): {
    insideCore: boolean;
    insideShell: boolean;
    cosT: number;
    sinT: number;
    muR: number;
    muT: number;
    epsZ: number;
    tShell: number;
  } => {
    for (const obj of objects) {
      const dx = x - obj.cx;
      const dy = y - obj.cy;
      const r = Math.hypot(dx, dy);
      if (r <= obj.r1) {
        return { insideCore: true, insideShell: false, cosT: 1, sinT: 0, muR: 1, muT: 1, epsZ: 1, tShell: 0 };
      }
      if (obj.enabled && r <= obj.r2) {
        const invR = r > 1e-6 ? 1 / r : 1;
        const cosT = dx * invR;
        const sinT = dy * invR;
        const scale = obj.r2 / Math.max(1e-3, obj.r2 - obj.r1);
        const u = radialRatio(r, obj.r1, obj.r2, muMin);
        const muR = Math.min(1, u);
        const muT = Math.min(1 / muMin, 1 / u);
        const epsZ = scale * scale * u;
        const tShell = Math.max(0, Math.min(1, (r - obj.r1) / Math.max(1e-3, obj.r2 - obj.r1)));
        return { insideCore: false, insideShell: true, cosT, sinT, muR, muT, epsZ, tShell };
      }
    }
    return { insideCore: false, insideShell: false, cosT: 1, sinT: 0, muR: 1, muT: 1, epsZ: 1, tShell: 0 };
  };

  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const id = j * width + i;
      const o = id * 4;

      if (dividerY >= 0 && Math.abs(j - dividerY) <= 1) {
        eMat[o] = 0;
        eMat[o + 1] = 0;
        visMat[id] = 3;
        continue;
      }

      const eInfo = evalCloakAt(i, j);
      if (eInfo.insideCore) {
        eMat[o] = 0;
        eMat[o + 1] = 0;
        eMat[o + 2] = 0;
        eMat[o + 3] = 0;
        visMat[id] = 1;
      } else if (eInfo.insideShell) {
        const shellByte = Math.max(1, Math.min(255, Math.round(eInfo.tShell * 255)));
        visMat[id] = 2 | (shellByte << 8);
        if (eInfo.epsZ >= 1) {
          eMat[o] = 1;
          eMat[o + 1] = DT / eInfo.epsZ;
          eMat[o + 2] = 0;
          eMat[o + 3] = 0;
        } else {
          eMat[o] = 1;
          eMat[o + 1] = DT;
          eMat[o + 2] = qUnit * Math.max(0, 1 - eInfo.epsZ);
          eMat[o + 3] = gHalf;
        }
      }

      const hxInfo = evalCloakAt(i, j + 0.5);
      if (hxInfo.insideShell) {
        hxMat[o] = hxInfo.cosT;
        hxMat[o + 1] = hxInfo.sinT;
        hxMat[o + 2] = 1 / hxInfo.muT;
        hxMat[o + 3] = qUnit * Math.max(0, 1 - hxInfo.muR);
      }

      const hyInfo = evalCloakAt(i + 0.5, j);
      if (hyInfo.insideShell) {
        hyMat[o] = hyInfo.cosT;
        hyMat[o + 1] = hyInfo.sinT;
        hyMat[o + 2] = 1 / hyInfo.muT;
        hyMat[o + 3] = qUnit * Math.max(0, 1 - hyInfo.muR);
      }
    }
  }

  return { eMat, hxMat, hyMat, visMat };
}

/**
 * Default cloak scene configuration scaled to grid size.
 */
export function makeCloakParams(
  width: number,
  height: number,
  opts: {
    mode: 'on' | 'off' | 'split';
    detune?: number;
    pml?: number;
  },
): CloakParams {
  const pml = opts.pml ?? Math.min(24, Math.max(10, Math.floor(Math.min(width, height) / 16)));
  const designLambda = Math.max(16, Math.round(Math.min(width, height) * 0.085));
  const detune = opts.detune ?? 1.0;
  const sourceLambda = designLambda / Math.max(0.45, Math.min(1.85, detune));
  const cx = Math.round(width * 0.45);

  if (opts.mode === 'split') {
    const r1 = Math.max(10, Math.round(height * 0.068));
    const r2 = Math.round(r1 * 2.45);
    const dividerY = Math.floor(height / 2);
    return {
      width,
      height,
      pml,
      designLambda,
      sourceLambda,
      gammaRatio: DEFAULT_CLOAK_GAMMA,
      muMin: DEFAULT_CLOAK_MU_MIN,
      dividerY,
      objects: [
        { cx, cy: Math.round(height * 0.25), r1, r2, enabled: false },
        { cx, cy: Math.round(height * 0.75), r1, r2, enabled: true },
      ],
    };
  }

  const r1 = Math.max(12, Math.round(Math.min(width, height) * 0.088));
  const r2 = Math.round(r1 * 2.5);
  return {
    width,
    height,
    pml,
    designLambda,
    sourceLambda,
    gammaRatio: DEFAULT_CLOAK_GAMMA,
    muMin: DEFAULT_CLOAK_MU_MIN,
    dividerY: -1,
    objects: [{ cx, cy: Math.round(height * 0.5), r1, r2, enabled: opts.mode === 'on' }],
  };
}

/**
 * CPU reference solver for the anisotropic dispersive TMz cloak.
 * Uses the exact bilinear-transform Drude update on radial mu_r and sub-unity eps_z.
 */
export class CloakCpuSim {
  readonly width: number;
  readonly height: number;
  readonly pmlThickness: number;
  readonly dx = DX;
  readonly dt = DT;
  readonly courant = COURANT;
  readonly pml: PmlTables;

  time = 0;
  sourceX: number;
  sourceOmega: number;
  sourceAmp: number;
  gammaMHalf: number;

  readonly ez: Float32Array;
  readonly dz: Float32Array;
  /** Per-cell E Drude history: [dz1, dz2, ez1, ez2] */
  readonly eHist: Float32Array;

  readonly bx: Float32Array;
  readonly by: Float32Array;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  /** Per-cell Hx radial Drude history: [br1, br2, hr1, hr2] */
  readonly hxHist: Float32Array;
  /** Per-cell Hy radial Drude history: [br1, br2, hr1, hr2] */
  readonly hyHist: Float32Array;

  readonly psiE: Float32Array;
  readonly psiH: Float32Array;

  mats: CloakMaterialBuffers;

  constructor(params: CloakParams) {
    this.width = params.width;
    this.height = params.height;
    this.pmlThickness = params.pml;
    this.pml = buildPmlTables(params.width, params.height, params.pml, params.pml);
    const n = params.width * params.height;
    this.ez = new Float32Array(n);
    this.dz = new Float32Array(n);
    this.eHist = new Float32Array(n * 4);
    this.bx = new Float32Array(n);
    this.by = new Float32Array(n);
    this.hx = new Float32Array(n);
    this.hy = new Float32Array(n);
    this.hxHist = new Float32Array(n * 4);
    this.hyHist = new Float32Array(n * 4);
    this.psiE = new Float32Array(n * 2);
    this.psiH = new Float32Array(n * 2);

    this.sourceX = Math.max(params.pml + 8, Math.round(params.width * 0.14));
    this.sourceOmega = omegaFromCellsPerLambda(params.sourceLambda);
    this.sourceAmp = 0.085;
    this.gammaMHalf = 0.5 * params.gammaRatio * omegaFromCellsPerLambda(params.designLambda) * DT;
    this.mats = buildCloakMaterials(params);
  }

  idx(i: number, j: number): number {
    return j * this.width + i;
  }

  resetFields() {
    this.ez.fill(0);
    this.dz.fill(0);
    this.eHist.fill(0);
    this.bx.fill(0);
    this.by.fill(0);
    this.hx.fill(0);
    this.hy.fill(0);
    this.hxHist.fill(0);
    this.hyHist.fill(0);
    this.psiE.fill(0);
    this.psiH.fill(0);
    this.time = 0;
  }

  step(n = 1) {
    for (let s = 0; s < n; s++) this.stepOnce();
  }

  stepOnce() {
    const w = this.width;
    const h = this.height;
    const dt = this.dt;
    const yOff = w;

    // 1. Update B from curl(E) with CPML.
    for (let j = 0; j < h - 1; j++) {
      const faceY = pmlFace(this.pml, yOff, j);
      for (let i = 0; i < w; i++) {
        const id = j * w + i;
        const dEz = this.ez[(j + 1) * w + i] - this.ez[id];
        const psi = faceY.b * this.psiH[id * 2 + 1] + faceY.a * dEz;
        this.psiH[id * 2 + 1] = psi;
        this.bx[id] -= dt * (dEz * faceY.invK + psi);
      }
    }
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w - 1; i++) {
        const faceX = pmlFace(this.pml, 0, i);
        const id = j * w + i;
        const dEz = this.ez[id + 1] - this.ez[id];
        const psi = faceX.b * this.psiH[id * 2] + faceX.a * dEz;
        this.psiH[id * 2] = psi;
        this.by[id] += dt * (dEz * faceX.invK + psi);
      }
    }

    // 2. Convert B -> H via local cylindrical bilinear-transform Drude on mu_r + static 1/mu_theta.
    const c0 = 1 + this.gammaMHalf;
    const c2 = 1 - this.gammaMHalf;

    for (let j = 0; j < h - 1; j++) {
      for (let i = 0; i < w; i++) {
        const id = j * w + i;
        const o = id * 4;
        const qM = this.mats.hxMat[o + 3];
        const invMuT = this.mats.hxMat[o + 2];
        if (qM === 0 && invMuT === 1) {
          this.hx[id] = this.bx[id];
          continue;
        }
        const cosT = this.mats.hxMat[o];
        const sinT = this.mats.hxMat[o + 1];
        const bx = this.bx[id];
        const im = i > 0 ? i - 1 : 0;
        const byAvg =
          0.25 * (this.by[id] + this.by[j * w + im] + this.by[(j + 1) * w + i] + this.by[(j + 1) * w + im]);
        const br = bx * cosT + byAvg * sinT;
        const bt = -bx * sinT + byAvg * cosT;

        const br1 = this.hxHist[o];
        const br2 = this.hxHist[o + 1];
        const hr1 = this.hxHist[o + 2];
        const hr2 = this.hxHist[o + 3];
        const hr = (c0 * br - 2 * br1 + c2 * br2 + (2 - 2 * qM) * hr1 - (c2 + qM) * hr2) / (c0 + qM);
        this.hxHist[o] = br;
        this.hxHist[o + 1] = br1;
        this.hxHist[o + 2] = hr;
        this.hxHist[o + 3] = hr1;

        const ht = bt * invMuT;
        this.hx[id] = hr * cosT - ht * sinT;
      }
    }

    for (let j = 0; j < h; j++) {
      const jm = j > 0 ? j - 1 : 0;
      for (let i = 0; i < w - 1; i++) {
        const id = j * w + i;
        const o = id * 4;
        const qM = this.mats.hyMat[o + 3];
        const invMuT = this.mats.hyMat[o + 2];
        if (qM === 0 && invMuT === 1) {
          this.hy[id] = this.by[id];
          continue;
        }
        const cosT = this.mats.hyMat[o];
        const sinT = this.mats.hyMat[o + 1];
        const by = this.by[id];
        const bxAvg =
          0.25 * (this.bx[id] + this.bx[id + 1] + this.bx[jm * w + i] + this.bx[jm * w + i + 1]);
        const br = bxAvg * cosT + by * sinT;
        const bt = -bxAvg * sinT + by * cosT;

        const br1 = this.hyHist[o];
        const br2 = this.hyHist[o + 1];
        const hr1 = this.hyHist[o + 2];
        const hr2 = this.hyHist[o + 3];
        const hr = (c0 * br - 2 * br1 + c2 * br2 + (2 - 2 * qM) * hr1 - (c2 + qM) * hr2) / (c0 + qM);
        this.hyHist[o] = br;
        this.hyHist[o + 1] = br1;
        this.hyHist[o + 2] = hr;
        this.hyHist[o + 3] = hr1;

        const ht = bt * invMuT;
        this.hy[id] = hr * sinT + ht * cosT;
      }
    }

    // 3. Update E from curl(H) with CPML + bilinear Drude ADE where epsZ < 1.
    this.time += dt;
    const ramp = Math.min(1, this.time / (2.5 * ((2 * Math.PI) / this.sourceOmega)));
    const wave = ramp * Math.sin(this.sourceOmega * this.time);

    for (let j = 1; j < h - 1; j++) {
      const nodeY = pmlNode(this.pml, yOff, j);
      for (let i = 1; i < w - 1; i++) {
        const nodeX = pmlNode(this.pml, 0, i);
        const id = j * w + i;
        const o = id * 4;
        const ca = this.mats.eMat[o];
        const cb = this.mats.eMat[o + 1];
        if (ca === 0) {
          this.ez[id] = 0;
          this.dz[id] = 0;
          continue;
        }
        const dHy = this.hy[id] - this.hy[id - 1];
        const dHx = this.hx[id] - this.hx[(j - 1) * w + i];
        const psiX = nodeX.b * this.psiE[id * 2] + nodeX.a * dHy;
        const psiY = nodeY.b * this.psiE[id * 2 + 1] + nodeY.a * dHx;
        this.psiE[id * 2] = psiX;
        this.psiE[id * 2 + 1] = psiY;
        const curl = dHy * nodeX.invK + psiX - (dHx * nodeY.invK + psiY);

        const qE = this.mats.eMat[o + 2];
        let ez: number;
        if (qE > 0) {
          const gEh = this.mats.eMat[o + 3];
          const ec0 = 1 + gEh;
          const ec2 = 1 - gEh;
          const dzNext = this.dz[id] + dt * curl;
          this.dz[id] = dzNext;
          const dz1 = this.eHist[o];
          const dz2 = this.eHist[o + 1];
          const ez1 = this.eHist[o + 2];
          const ez2 = this.eHist[o + 3];
          ez = (ec0 * dzNext - 2 * dz1 + ec2 * dz2 + (2 - 2 * qE) * ez1 - (ec2 + qE) * ez2) / (ec0 + qE);
          this.eHist[o] = dzNext;
          this.eHist[o + 1] = dz1;
          this.eHist[o + 2] = ez;
          this.eHist[o + 3] = ez1;
        } else {
          ez = ca * this.ez[id] + cb * curl;
        }

        if (i === this.sourceX) {
          const margin = this.pmlThickness + 4;
          let taper = 1;
          if (j < margin + 12) {
            const u = Math.max(0, (j - margin) / 12);
            taper = 0.5 * (1 - Math.cos(Math.PI * u));
          } else if (j > h - 1 - margin - 12) {
            const u = Math.max(0, (h - 1 - margin - j) / 12);
            taper = 0.5 * (1 - Math.cos(Math.PI * u));
          }
          ez += this.sourceAmp * taper * wave;
        }

        this.ez[id] = ez;
      }
    }
  }
}

/**
 * Measure downstream wave-perturbation error relative to an empty-air reference
 * in the shadow region behind the object. Lower = better invisibility.
 */
export function measureCloakScatteringError(
  ezTest: Float32Array,
  ezRef: Float32Array,
  width: number,
  height: number,
  obj: CloakGeometry,
  pml: number,
): { rmsError: number; relError: number; shadowRatio: number } {
  const x0 = Math.min(width - pml - 4, Math.ceil(obj.cx + obj.r2 + 4));
  const x1 = width - pml - 6;
  const y0 = Math.max(pml + 4, Math.floor(obj.cy - obj.r1 * 1.4));
  const y1 = Math.min(height - pml - 4, Math.ceil(obj.cy + obj.r1 * 1.4));

  let diff2 = 0;
  let ref2 = 0;
  let test2 = 0;
  let count = 0;
  for (let j = y0; j <= y1; j++) {
    for (let i = x0; i <= x1; i++) {
      const id = j * width + i;
      const t = ezTest[id];
      const r = ezRef[id];
      const d = t - r;
      diff2 += d * d;
      ref2 += r * r;
      test2 += t * t;
      count++;
    }
  }
  const rmsError = count > 0 ? Math.sqrt(diff2 / count) : 0;
  const relError = ref2 > 1e-12 ? Math.sqrt(diff2 / ref2) : 0;
  const shadowRatio = ref2 > 1e-12 ? Math.sqrt(test2 / ref2) : 0;
  return { rmsError, relError, shadowRatio };
}
