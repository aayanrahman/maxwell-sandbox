import { COURANT, DT, DX, omegaFromCellsPerLambda } from '../../sim/constants';
import { buildPmlTables, pmlFace, pmlNode, type PmlTables } from '../../sim/pml';
import { rasterizeStealthTarget, type TargetKind } from './stealthShapes';

export const RCS_NUM_ANGLES = 180; // 2-degree angular bins covering [0, 360)

export interface TfSfBox {
  /** Inclusive Ez index bounds of the Total-Field region. */
  i0: number;
  i1: number;
  j0: number;
  j1: number;
}

export interface StealthSceneConfig {
  width: number;
  height: number;
  pml: number;
  target: TargetKind;
  yawDeg: number;
  /** Carrier wavelength in cells. */
  cellsPerLambda: number;
  /** Target center in cell coords. */
  cx: number;
  cy: number;
  /** Target half-span in cells (~1.6 lambda => ~3.2 lambda total length). */
  halfSpan: number;
  /** Total-field / Scattered-field box enclosing the target. */
  tfsf: TfSfBox;
  /** Circular probe ring radius in the Scattered-Field region. */
  probeRadius: number;
  /** Source injection x in the 1D auxiliary grid. */
  srcX: number;
  /** Pulse Gaussian width in sim-time units. */
  pulseTau: number;
  /** Pulse peak time in sim-time units. */
  pulseT0: number;
  /** Pulse amplitude. */
  pulseAmp: number;
}

/** Build a balanced Stealth/Cow RCS scene config for any grid size. */
export function makeStealthConfig(
  width: number,
  height: number,
  opts: {
    target: TargetKind;
    yawDeg?: number;
    pml?: number;
  },
): StealthSceneConfig {
  const minSide = Math.min(width, height);
  const pml = opts.pml ?? Math.min(24, Math.max(12, Math.floor(minSide / 16)));
  // Target ~3.5 wavelengths long so specular faceting is crisp & physical (high-frequency optical/radar regime).
  const cellsPerLambda = Math.max(12, Math.round(minSide * 0.048));
  const halfSpan = Math.round(cellsPerLambda * 1.85);
  const cx = Math.round(width * 0.5);
  const cy = Math.round(height * 0.5);

  const boxHalf = Math.min(
    Math.floor(minSide * 0.5) - pml - 14,
    Math.round(halfSpan + Math.max(10, cellsPerLambda * 0.8)),
  );
  const tfsf: TfSfBox = {
    i0: cx - boxHalf,
    i1: cx + boxHalf,
    j0: cy - boxHalf,
    j1: cy + boxHalf,
  };
  const probeRadius = Math.min(
    Math.floor(minSide * 0.5) - pml - 6,
    Math.ceil(boxHalf * Math.SQRT2) + 4,
  );
  // Make sure the probe ring stays strictly outside the TF/SF box on all 4 corners!
  // Shrink tfsf slightly if probeRadius wouldn't clear corners.
  const maxBoxForRing = Math.floor((probeRadius - 3) / Math.SQRT2);
  if (boxHalf > maxBoxForRing && maxBoxForRing > halfSpan + 3) {
    tfsf.i0 = cx - maxBoxForRing;
    tfsf.i1 = cx + maxBoxForRing;
    tfsf.j0 = cy - maxBoxForRing;
    tfsf.j1 = cy + maxBoxForRing;
  }

  const srcX = pml + 4;
  const pulseTau = cellsPerLambda * 1.15;
  const pulseT0 = 3.2 * pulseTau;

  return {
    width,
    height,
    pml,
    target: opts.target,
    yawDeg: opts.yawDeg ?? 0,
    cellsPerLambda,
    cx,
    cy,
    halfSpan,
    tfsf,
    probeRadius,
    srcX,
    pulseTau,
    pulseT0,
    pulseAmp: 1.0,
  };
}

/**
 * 1D auxiliary FDTD grid that propagates the exact incident planar radar pulse along +x
 * with the identical Yee dispersion and X-CPML as the 2D grid.
 * Shared between the CPU reference and the GPU backends (runs in <0.005 ms on CPU!).
 */
export class IncidentWave1D {
  readonly width: number;
  readonly dt = DT;
  readonly ez: Float32Array;
  readonly hy: Float32Array;
  readonly psiE: Float32Array;
  readonly psiH: Float32Array;
  readonly pml: PmlTables;

  time = 0;
  /** Accumulated incident energy sum(Ez_inc(cx)^2) for exact RCS normalization. */
  incidentEnergy = 0;

  private readonly srcX: number;
  private readonly cx: number;
  private readonly omega: number;
  private readonly tau: number;
  private t0: number;
  private readonly amp: number;

  constructor(cfg: StealthSceneConfig) {
    this.width = cfg.width;
    this.ez = new Float32Array(cfg.width);
    this.hy = new Float32Array(cfg.width);
    this.psiE = new Float32Array(cfg.width);
    this.psiH = new Float32Array(cfg.width);
    this.pml = buildPmlTables(cfg.width, 4, cfg.pml, 0);
    this.srcX = cfg.srcX;
    this.cx = cfg.cx;
    this.omega = omegaFromCellsPerLambda(cfg.cellsPerLambda);
    this.tau = cfg.pulseTau;
    this.t0 = cfg.pulseT0;
    this.amp = cfg.pulseAmp;
  }

  reset() {
    this.ez.fill(0);
    this.hy.fill(0);
    this.psiE.fill(0);
    this.psiH.fill(0);
    this.time = 0;
    this.incidentEnergy = 0;
  }

  /** Re-fire a fresh pulse starting now. */
  triggerPulse() {
    this.t0 = this.time + 3.0 * this.tau;
  }

  /** Advance 1D H^{n+1/2} from E^n. */
  stepH() {
    const w = this.width;
    const dt = this.dt;
    for (let i = 0; i < w - 1; i++) {
      const face = pmlFace(this.pml, 0, i);
      const dEz = this.ez[i + 1] - this.ez[i];
      const psi = face.b * this.psiH[i] + face.a * dEz;
      this.psiH[i] = psi;
      this.hy[i] += dt * (dEz * face.invK + psi);
    }
  }

  /** Advance 1D E^{n+1} from H^{n+1/2} and inject radar pulse. */
  stepE() {
    const w = this.width;
    const dt = this.dt;
    this.time += dt;
    for (let i = 1; i < w - 1; i++) {
      const node = pmlNode(this.pml, 0, i);
      const dHy = this.hy[i] - this.hy[i - 1];
      const psi = node.b * this.psiE[i] + node.a * dHy;
      this.psiE[i] = psi;
      this.ez[i] += dt * (dHy * node.invK + psi);
    }
    const u = (this.time - this.t0) / this.tau;
    if (Math.abs(u) < 5.5) {
      const g = Math.exp(-u * u);
      const pulse = this.amp * g * Math.sin(this.omega * (this.time - this.t0));
      this.ez[this.srcX] += pulse;
    }
    this.ez[0] = 0;
    this.ez[w - 1] = 0;
    const ec = this.ez[this.cx];
    this.incidentEnergy += ec * ec;
  }
}

export interface RcsSummary {
  /** 2D bistatic RCS sigma_2D(phi) / lambda for angles phi_k = k * (360 / N) deg.
   *  phi = 0 deg is forward scatter (+x); phi = 180 deg is monostatic backscatter (-x, back to radar). */
  sigmaByAngle: Float32Array;
  /** Monostatic backscatter RCS sigma_2D(180 deg) / lambda (averaged over ±6 deg cone). */
  monostaticLambda: number;
  /** Monostatic RCS in dB relative to 1 wavelength (10 * log10(sigma / lambda)). */
  monostaticDbLambda: number;
  /** Peak bistatic RCS across all angles (usually forward scatter or specular lobe). */
  peakBistaticLambda: number;
  /** Angle (degrees, 0..360) of the strongest non-forward reflection (30..330 deg). */
  peakSideAngleDeg: number;
  /** Total integrated scattered energy (for sanity / progress checks). */
  totalScattered: number;
  /** Incident energy accumulated so far. */
  incidentEnergy: number;
}

/**
 * Circular probe ring accumulator in the Scattered-Field region.
 * Samples Ez_scat(R, phi) at 180 angles (2° spacing) and computes live 2D RCS.
 */
export class RcsProbeRing {
  readonly numAngles: number;
  readonly sampleX: Int32Array;
  readonly sampleY: Int32Array;
  readonly accum: Float64Array;
  readonly radius: number;
  readonly lambda: number;
  readonly width: number;

  constructor(cfg: StealthSceneConfig, numAngles = RCS_NUM_ANGLES) {
    this.numAngles = numAngles;
    this.sampleX = new Int32Array(numAngles);
    this.sampleY = new Int32Array(numAngles);
    this.accum = new Float64Array(numAngles);
    this.radius = cfg.probeRadius;
    this.lambda = cfg.cellsPerLambda;
    this.width = cfg.width;

    for (let k = 0; k < numAngles; k++) {
      const phi = (2 * Math.PI * k) / numAngles;
      const x = Math.round(cfg.cx + cfg.probeRadius * Math.cos(phi));
      const y = Math.round(cfg.cy + cfg.probeRadius * Math.sin(phi));
      this.sampleX[k] = Math.max(1, Math.min(cfg.width - 2, x));
      this.sampleY[k] = Math.max(1, Math.min(cfg.height - 2, y));
    }
  }

  reset() {
    this.accum.fill(0);
  }

  /** Sample the current Ez buffer (which is pure scattered field on the ring!) and accumulate. */
  sampleFromEz(ez: Float32Array, weight = 1) {
    const w = this.width;
    for (let k = 0; k < this.numAngles; k++) {
      const v = ez[this.sampleY[k] * w + this.sampleX[k]];
      this.accum[k] += v * v * weight;
    }
  }

  /** Accumulate directly from a pre-extracted array of ring Ez values (used by GPU readback). */
  sampleFromRingValues(ringEz: Float32Array, weight = 1) {
    const n = Math.min(this.numAngles, ringEz.length);
    for (let k = 0; k < n; k++) {
      const v = ringEz[k];
      this.accum[k] += v * v * weight;
    }
  }

  summarize(incidentEnergy: number): RcsSummary {
    const sigma = new Float32Array(this.numAngles);
    const scale = (2 * Math.PI * this.radius) / Math.max(this.lambda, 1);
    const denom = Math.max(incidentEnergy, 1e-12);

    let peakAll = 0;
    let peakSide = 0;
    let peakSideAngleDeg = 90;
    let totalScattered = 0;

    for (let k = 0; k < this.numAngles; k++) {
      const raw = this.accum[k];
      totalScattered += raw;
      const s = incidentEnergy > 1e-9 ? scale * (raw / denom) : 0;
      sigma[k] = s;
      if (s > peakAll) peakAll = s;
      const deg = (k * 360) / this.numAngles;
      if (deg >= 25 && deg <= 335 && s > peakSide) {
        peakSide = s;
        peakSideAngleDeg = deg;
      }
    }

    // Monostatic backscatter: average over ±6° cone around 180° (straight back to the radar)
    const halfConeBins = Math.max(1, Math.round((6 / 360) * this.numAngles));
    const backIdx = Math.round(this.numAngles / 2);
    let backSum = 0;
    let backCount = 0;
    for (let d = -halfConeBins; d <= halfConeBins; d++) {
      const idx = (backIdx + d + this.numAngles) % this.numAngles;
      backSum += sigma[idx];
      backCount++;
    }
    const monostaticLambda = backCount > 0 ? backSum / backCount : 0;
    const monostaticDbLambda = 10 * Math.log10(Math.max(1e-5, monostaticLambda));

    return {
      sigmaByAngle: sigma,
      monostaticLambda,
      monostaticDbLambda,
      peakBistaticLambda: peakAll,
      peakSideAngleDeg,
      totalScattered,
      incidentEnergy,
    };
  }
}

/**
 * CPU reference solver for the 2D TMz TF/SF Stealth vs Cow RCS simulation.
 * Verifies exact TF/SF cancellation and computes authoritative RCS comparison numbers.
 */
export class StealthCpuSim {
  readonly cfg: StealthSceneConfig;
  readonly width: number;
  readonly height: number;
  readonly dt = DT;
  readonly dx = DX;
  readonly courant = COURANT;
  readonly pml: PmlTables;

  readonly ez: Float32Array;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly psiE: Float32Array;
  readonly psiH: Float32Array;
  readonly ca: Float32Array;
  readonly cb: Float32Array;
  readonly visMat: Uint32Array;
  readonly inc: IncidentWave1D;
  readonly ring: RcsProbeRing;

  constructor(cfg: StealthSceneConfig, includeTarget = true) {
    this.cfg = cfg;
    this.width = cfg.width;
    this.height = cfg.height;
    this.pml = buildPmlTables(cfg.width, cfg.height, cfg.pml, cfg.pml);
    const n = cfg.width * cfg.height;
    this.ez = new Float32Array(n);
    this.hx = new Float32Array(n);
    this.hy = new Float32Array(n);
    this.psiE = new Float32Array(n * 2);
    this.psiH = new Float32Array(n * 2);

    const mat = rasterizeStealthTarget(
      cfg.width,
      cfg.height,
      DT,
      includeTarget
        ? [{ kind: cfg.target, cx: cfg.cx, cy: cfg.cy, halfSpan: cfg.halfSpan, yawDeg: cfg.yawDeg }]
        : [],
    );
    this.ca = mat.ca;
    this.cb = mat.cb;
    this.visMat = mat.visMat;
    this.inc = new IncidentWave1D(cfg);
    this.ring = new RcsProbeRing(cfg);
  }

  step(n = 1) {
    for (let s = 0; s < n; s++) this.stepOnce();
  }

  stepOnce() {
    const w = this.width;
    const h = this.height;
    const dt = this.dt;
    const yOff = w;
    const { i0, i1, j0, j1 } = this.cfg.tfsf;

    // 1. Standard 2D H update from Ez^n
    for (let j = 0; j < h - 1; j++) {
      const faceY = pmlFace(this.pml, yOff, j);
      for (let i = 0; i < w; i++) {
        const id = j * w + i;
        const dEz = this.ez[(j + 1) * w + i] - this.ez[id];
        const psi = faceY.b * this.psiH[id * 2 + 1] + faceY.a * dEz;
        this.psiH[id * 2 + 1] = psi;
        this.hx[id] -= dt * (dEz * faceY.invK + psi);
      }
    }
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w - 1; i++) {
        const faceX = pmlFace(this.pml, 0, i);
        const id = j * w + i;
        const dEz = this.ez[id + 1] - this.ez[id];
        const psi = faceX.b * this.psiH[id * 2] + faceX.a * dEz;
        this.psiH[id * 2] = psi;
        this.hy[id] += dt * (dEz * faceX.invK + psi);
      }
    }

    // 2. Exact TF/SF H corrections using Ez_inc^n (BEFORE advancing 1D Ez!)
    const ezInc = this.inc.ez;
    for (let j = j0; j <= j1; j++) {
      this.hy[j * w + (i0 - 1)] -= dt * ezInc[i0];
      this.hy[j * w + i1] += dt * ezInc[i1];
    }
    for (let i = i0; i <= i1; i++) {
      this.hx[(j0 - 1) * w + i] += dt * ezInc[i];
      this.hx[j1 * w + i] -= dt * ezInc[i];
    }

    // Advance 1D auxiliary H^{n+1/2}
    this.inc.stepH();

    // 3. Standard 2D E update from H^{n+1/2}
    for (let j = 1; j < h - 1; j++) {
      const nodeY = pmlNode(this.pml, yOff, j);
      for (let i = 1; i < w - 1; i++) {
        const nodeX = pmlNode(this.pml, 0, i);
        const id = j * w + i;
        const ca = this.ca[id];
        if (ca === 0) {
          this.ez[id] = 0;
          continue;
        }
        const dHy = this.hy[id] - this.hy[id - 1];
        const dHx = this.hx[id] - this.hx[(j - 1) * w + i];
        const psiX = nodeX.b * this.psiE[id * 2] + nodeX.a * dHy;
        const psiY = nodeY.b * this.psiE[id * 2 + 1] + nodeY.a * dHx;
        this.psiE[id * 2] = psiX;
        this.psiE[id * 2 + 1] = psiY;
        const curl = dHy * nodeX.invK + psiX - (dHx * nodeY.invK + psiY);
        this.ez[id] = ca * this.ez[id] + this.cb[id] * curl;
      }
    }

    // 4. Exact TF/SF E corrections using Hy_inc^{n+1/2}
    const hyInc = this.inc.hy;
    for (let j = j0; j <= j1; j++) {
      this.ez[j * w + i0] -= dt * hyInc[i0 - 1];
      this.ez[j * w + i1] += dt * hyInc[i1];
    }

    // Advance 1D auxiliary E^{n+1}
    this.inc.stepE();

    // 5. Sample pure scattered field on the circular probe ring
    this.ring.sampleFromEz(this.ez);
  }
}
