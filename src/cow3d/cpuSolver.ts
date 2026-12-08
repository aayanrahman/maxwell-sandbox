import {
  FREQ_HZ,
  MAT_COW,
  OMEGA,
  hUpdateCoeff,
  makePlaneWaveSpec,
  materialUpdateCoeffs,
  type GridSpec,
  type PlaneWaveSpec,
} from './constants';
import { voxelizeCowScene, type VoxelizedScene } from './cowModel';

export class CpuCowFdtd {
  readonly spec: GridSpec;
  readonly wave: PlaneWaveSpec;
  readonly scene: VoxelizedScene;

  readonly ex: Float32Array;
  readonly ey: Float32Array;
  readonly ez: Float32Array;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly hz: Float32Array;
  // Time-averaged |E| envelope for jet colormap & surface field magnitude
  readonly eMag: Float32Array;

  private readonly caTable: Float32Array;
  private readonly cbTable: Float32Array;
  private readonly db: number;

  stepCount = 0;

  constructor(spec: GridSpec) {
    this.spec = spec;
    this.wave = makePlaneWaveSpec(spec);
    this.scene = voxelizeCowScene(spec);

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
    for (let id = 0; id < 3; id++) {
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
    const dYTop = ny - 1 - j;
    const dZ = Math.min(k, nz - 1 - k);
    const d = Math.min(dX, Math.min(dYTop, dZ));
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
      // 1. Update H fields
      for (let k = 0; k < nz - 1; k++) {
        const kOff = k * strideZ;
        for (let j = 0; j < ny - 1; j++) {
          const jkOff = kOff + j * strideY;
          for (let i = 0; i < nx - 1; i++) {
            const idx = jkOff + i;
            const damp = this.spongeDamping(i, j, k);
            const dEz_dy = ez[idx + strideY] - ez[idx];
            const dEy_dz = ey[idx + strideZ] - ey[idx];
            hx[idx] = damp * (hx[idx] - db * (dEz_dy - dEy_dz));

            const dEx_dz = ex[idx + strideZ] - ex[idx];
            const dEz_dx = ez[idx + 1] - ez[idx];
            hy[idx] = damp * (hy[idx] - db * (dEx_dz - dEz_dx));

            const dEy_dx = ey[idx + 1] - ey[idx];
            const dEx_dy = ex[idx + strideY] - ex[idx];
            hz[idx] = damp * (hz[idx] - db * (dEy_dx - dEx_dy));
          }
        }
      }

      // 2. Update E fields
      for (let k = 1; k < nz - 1; k++) {
        const kOff = k * strideZ;
        for (let j = 1; j < ny - 1; j++) {
          const jkOff = kOff + j * strideY;
          for (let i = 1; i < nx - 1; i++) {
            const idx = jkOff + i;
            const m = mat[idx];
            const ca = caTable[m];
            const cb = cbTable[m];
            const damp = this.spongeDamping(i, j, k);

            const dHz_dy = hz[idx] - hz[idx - strideY];
            const dHy_dz = hy[idx] - hy[idx - strideZ];
            const nxEx = damp * (ca * ex[idx] + cb * (dHz_dy - dHy_dz));

            const dHx_dz = hx[idx] - hx[idx - strideZ];
            const dHz_dx = hz[idx] - hz[idx - 1];
            const nxEy = damp * (ca * ey[idx] + cb * (dHx_dz - dHz_dx));

            const dHy_dx = hy[idx] - hy[idx - 1];
            const dHx_dy = hx[idx] - hx[idx - strideY];
            const nxEz = damp * (ca * ez[idx] + cb * (dHy_dx - dHx_dy));

            ex[idx] = nxEx;
            ey[idx] = nxEy;
            ez[idx] = nxEz;

            const mag = Math.sqrt(nxEx * nxEx + nxEy * nxEy + nxEz * nxEz);
            eMag[idx] = eMag[idx] * (1 - envAlpha) + mag * envAlpha;
          }
        }
      }

      // 3. Inject vertically polarized plane wave at front of EM wind tunnel (i = srcX)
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
    let cowSum = 0;
    let cowMax = 0;
    let cowCount = 0;
    let finite = true;

    for (let i = 0; i < ex.length; i++) {
      const e2 = ex[i] * ex[i] + ey[i] * ey[i] + ez[i] * ez[i];
      if (!Number.isFinite(e2)) {
        finite = false;
        break;
      }
      totalE2 += e2;
      if (e2 > maxE2) maxE2 = e2;
      if (mat[i] === MAT_COW) {
        const m = eMag[i];
        cowSum += m;
        if (m > cowMax) cowMax = m;
        cowCount++;
      }
    }

    return {
      totalE2,
      maxE: Math.sqrt(maxE2),
      cowMeanEMag: cowCount > 0 ? cowSum / cowCount : 0,
      cowMaxEMag: cowMax,
      finite,
    };
  }
}
