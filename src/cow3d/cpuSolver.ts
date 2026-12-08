import {
  FREQ_HZ,
  MAT_COW,
  MAT_PEC,
  OMEGA,
  hUpdateCoeff,
  makePlaneWaveSpec,
  materialUpdateCoeffs,
  type GridSpec,
  type PlaneWaveSpec,
} from './constants';
import { loadHolsteinCowMesh, voxelizeTriMesh, type TriMesh, type VoxelizedMeshScene } from './mesh';

export interface CpuFdtdOptions {
  mesh?: TriMesh | null;
  targetMatId?: number;
  yawRad?: number;
  includeGround?: boolean;
}

export class CpuCowFdtd {
  readonly spec: GridSpec;
  readonly wave: PlaneWaveSpec;
  readonly scene: VoxelizedMeshScene;
  readonly targetMatId: number;

  readonly ex: Float32Array;
  readonly ey: Float32Array;
  readonly ez: Float32Array;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly hz: Float32Array;
  readonly eMag: Float32Array;

  private readonly caTable: Float32Array;
  private readonly cbTable: Float32Array;
  private readonly db: number;

  private readonly includeGround: boolean;
  stepCount = 0;

  constructor(spec: GridSpec, opts: CpuFdtdOptions = {}) {
    this.spec = spec;
    this.wave = makePlaneWaveSpec(spec);
    this.targetMatId = opts.targetMatId ?? MAT_COW;
    const includeGround = opts.includeGround ?? true;
    this.includeGround = includeGround;

    if (opts.mesh === null) {
      // Empty reference domain (incident field only, for scattered-field RCS extraction)
      const n = spec.nx * spec.ny * spec.nz;
      this.scene = {
        material: new Uint8Array(n),
        targetCellCount: 0,
        groundCellCount: 0,
        bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 },
      };
    } else {
      const mesh = opts.mesh ?? loadHolsteinCowMesh(2.6);
      this.scene = voxelizeTriMesh(mesh, spec, this.targetMatId, opts.yawRad ?? 0, includeGround);
    }

    const n = spec.nx * spec.ny * spec.nz;
    this.ex = new Float32Array(n);
    this.ey = new Float32Array(n);
    this.ez = new Float32Array(n);
    this.hx = new Float32Array(n);
    this.hy = new Float32Array(n);
    this.hz = new Float32Array(n);
    this.eMag = new Float32Array(n);

    this.caTable = new Float32Array(4);
    this.cbTable = new Float32Array(4);
    for (let id = 0; id < 4; id++) {
      const { ca, cb } = materialUpdateCoeffs(id, spec.dx, spec.dt);
      this.caTable[id] = ca;
      this.cbTable[id] = cb;
    }
    this.db = hUpdateCoeff(spec.dx, spec.dt);
  }

  reset(): void {
    this.ex.fill(0);
    this.ey.fill(0);
    this.ez.fill(0);
    this.hx.fill(0);
    this.hy.fill(0);
    this.hz.fill(0);
    this.eMag.fill(0);
    this.stepCount = 0;
  }

  private spongeDamping(i: number, j: number, k: number): number {
    const { nx, ny, nz } = this.spec;
    const sp = this.wave.spongeCells;
    const dX = Math.min(i, nx - 1 - i);
    const dY = this.includeGround ? ny - 1 - j : Math.min(j, ny - 1 - j);
    const dZ = Math.min(k, nz - 1 - k);
    const d = Math.min(dX, Math.min(dY, dZ));
    if (d >= sp) return 1.0;
    const u = (sp - d) / sp;
    return 1.0 - 0.14 * u * u;
  }

  step(count = 1): void {
    const { nx, ny, nz, dt } = this.spec;
    const strideY = nx;
    const strideZ = nx * ny;
    const { ex, ey, ez, hx, hy, hz, eMag, caTable, cbTable, db } = this;
    const mat = this.scene.material;
    const { srcX, spongeCells, amp } = this.wave;
    const tau = 1.2 / FREQ_HZ;
    const envAlpha = 0.03;

    for (let s = 0; s < count; s++) {
      for (let k = 0; k < nz - 1; k++) {
        const kOff = k * strideZ;
        for (let j = 0; j < ny - 1; j++) {
          const jkOff = kOff + j * strideY;
          for (let i = 0; i < nx - 1; i++) {
            const idx = jkOff + i;
            const damp = this.spongeDamping(i, j, k);
            hx[idx] = damp * (hx[idx] - db * ((ez[idx + strideY] - ez[idx]) - (ey[idx + strideZ] - ey[idx])));
            hy[idx] = damp * (hy[idx] - db * ((ex[idx + strideZ] - ex[idx]) - (ez[idx + 1] - ez[idx])));
            hz[idx] = damp * (hz[idx] - db * ((ey[idx + 1] - ey[idx]) - (ex[idx + strideY] - ex[idx])));
          }
        }
      }

      for (let k = 1; k < nz - 1; k++) {
        const kOff = k * strideZ;
        for (let j = 1; j < ny - 1; j++) {
          const jkOff = kOff + j * strideY;
          for (let i = 1; i < nx - 1; i++) {
            const idx = jkOff + i;
            const m = mat[idx];
            if (m === MAT_PEC) {
              ex[idx] = 0;
              ey[idx] = 0;
              ez[idx] = 0;
              continue;
            }
            const ca = caTable[m];
            const cb = cbTable[m];
            const damp = this.spongeDamping(i, j, k);

            const nxEx = damp * (ca * ex[idx] + cb * ((hz[idx] - hz[idx - strideY]) - (hy[idx] - hy[idx - strideZ])));
            const nxEy = damp * (ca * ey[idx] + cb * ((hx[idx] - hx[idx - strideZ]) - (hz[idx] - hz[idx - 1])));
            const nxEz = damp * (ca * ez[idx] + cb * ((hy[idx] - hy[idx - 1]) - (hx[idx] - hx[idx - strideY])));

            ex[idx] = nxEx;
            ey[idx] = nxEy;
            ez[idx] = nxEz;

            const mag = Math.sqrt(nxEx * nxEx + nxEy * nxEy + nxEz * nxEz);
            eMag[idx] = eMag[idx] * (1 - envAlpha) + mag * envAlpha;
          }
        }
      }

      const t = (this.stepCount + 0.5) * dt;
      const ramp = 1 - Math.exp(-((t / tau) * (t / tau)));
      const drive = amp * ramp * Math.sin(OMEGA * t);
      for (let k = spongeCells; k < nz - spongeCells; k++) {
        const kOff = k * strideZ;
        for (let j = 2; j < ny - spongeCells; j++) {
          ey[kOff + j * strideY + srcX] += drive;
        }
      }

      this.stepCount++;
    }
  }

  metrics(): { totalE2: number; maxE: number; cowMeanEMag: number; cowMaxEMag: number; finite: boolean } {
    const { ex, ey, ez, eMag } = this;
    const mat = this.scene.material;
    let totalE2 = 0;
    let maxE2 = 0;
    let sum = 0;
    let max = 0;
    let count = 0;
    let finite = true;

    for (let i = 0; i < ex.length; i++) {
      const e2 = ex[i] * ex[i] + ey[i] * ey[i] + ez[i] * ez[i];
      if (!Number.isFinite(e2)) {
        finite = false;
        break;
      }
      totalE2 += e2;
      if (e2 > maxE2) maxE2 = e2;
      if (mat[i] === this.targetMatId) {
        const m = eMag[i];
        sum += m;
        if (m > max) max = m;
        count++;
      }
    }

    return {
      totalE2,
      maxE: Math.sqrt(maxE2),
      cowMeanEMag: count > 0 ? sum / count : 0,
      cowMaxEMag: max,
      finite,
    };
  }
}
