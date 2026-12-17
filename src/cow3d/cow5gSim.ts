/**
 * 2D TMz FDTD engine for Scene 3: "Cow Blocks 5G" at 3.5 GHz (5G NR n78 mid-band).
 *
 * Physics & dielectric constants at 3.5 GHz (lambda_0 = 8.57 cm):
 * - Gabriel, Lau & Gabriel, "The dielectric properties of biological tissues:
 *   II. Measurements in the frequency range 10 Hz to 20 GHz",
 *   Phys. Med. Biol. 41 (1996) 2251-2269; IT'IS Foundation Tissue Database v4.1:
 *     - Skeletal muscle (3.5 GHz): eps_r = 51.4, sigma = 2.56 S/m
 *     - Fat (infiltrated, 3.5 GHz): eps_r = 5.17, sigma = 0.16 S/m
 *     - Whole-body soft-tissue blend (~75% muscle, ~25% fat):
 *       eps_r = 40.0, sigma = 2.00 S/m (skin depth ~1.7 cm -> strong shadow)
 * - Grid: 320 x 200 cells at dx = 0.011 m (3.52 m x 2.20 m domain, ~7.8 cells/lambda
 *   in free space) with absorbing sponge boundaries on all 4 edges.
 */

import { C0, EPS0, MU0 } from './constants';
import { cowSdf } from './cowModel';

export const FREQ_5G_HZ = 3.5e9; // 3.5 GHz 5G NR n78 mid-band
export const OMEGA_5G = 2 * Math.PI * FREQ_5G_HZ;
export const LAMBDA_5G = C0 / FREQ_5G_HZ; // ~8.57 cm

export const COW5G_EPS_R = 40.0;
export const COW5G_SIGMA = 2.0; // S/m at 3.5 GHz (Gabriel et al. 1996; IT'IS DB v4.1)

export class Cow5gFdtd2D {
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly dt: number;

  readonly ez: Float32Array;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly env: Float32Array;
  readonly cowMask: Uint8Array;

  private readonly caAir: number;
  private readonly cbAir: number;
  private readonly caCow: number;
  private readonly cbCow: number;
  private readonly db: number;
  private readonly sponge: Float32Array;

  readonly towerX: number;
  readonly towerY: number;
  readonly phoneX: number;
  readonly phoneY: number;

  cowPresent = true;
  cowOffsetX = 0; // meters relative to domain center
  stepCount = 0;

  constructor(nx = 320, ny = 200, dx = 0.015) {
    this.nx = nx;
    this.ny = ny;
    this.dx = dx;
    this.dt = (0.48 * dx) / C0;

    const n = nx * ny;
    this.ez = new Float32Array(n);
    this.hx = new Float32Array(n);
    this.hy = new Float32Array(n);
    this.env = new Float32Array(n);
    this.cowMask = new Uint8Array(n);
    this.sponge = new Float32Array(n);

    this.caAir = 1.0;
    this.cbAir = this.dt / (EPS0 * dx);

    const epsCow = EPS0 * COW5G_EPS_R;
    const half = (0.5 * COW5G_SIGMA * this.dt) / epsCow;
    this.caCow = (1 - half) / (1 + half);
    this.cbCow = (this.dt / (epsCow * dx)) / (1 + half);
    this.db = this.dt / (MU0 * dx);

    const sp = 18;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const d = Math.min(i, nx - 1 - i, j, ny - 1 - j);
        if (d >= sp) {
          this.sponge[j * nx + i] = 1.0;
        } else {
          const u = (sp - d) / sp;
          this.sponge[j * nx + i] = 1.0 - 0.14 * u * u;
        }
      }
    }

    this.towerX = Math.round(nx * 0.10);
    this.towerY = Math.round(ny * 0.46);
    this.phoneX = Math.round(nx * 0.89);
    this.phoneY = Math.round(ny * 0.46);

    this.rebuildCowMask();
  }

  rebuildCowMask(): void {
    const { nx, ny, dx, cowMask } = this;
    cowMask.fill(0);
    if (!this.cowPresent) return;

    const domW = nx * dx;
    const cx = domW * 0.50 + this.cowOffsetX;
    const baseY = 0.28; // ground level in meters from bottom

    for (let j = 1; j < ny - 1; j++) {
      const wy = (j + 0.5) * dx;
      const ly = wy - baseY;
      if (ly < -0.02 || ly > 1.65) continue;
      for (let i = 1; i < nx - 1; i++) {
        const wx = (i + 0.5) * dx;
        const lx = wx - cx;
        if (lx < -1.4 || lx > 1.25) continue;
        // Evaluate 2D side silhouette (z = 0, plus legs at z = 0.23 so legs show clearly)
        const dBody = cowSdf(lx, ly, 0.0);
        const dLeg = cowSdf(lx, ly, 0.23);
        if (Math.min(dBody, dLeg) <= 0) {
          cowMask[j * nx + i] = 1;
        }
      }
    }
  }

  setCowPresent(present: boolean): void {
    if (this.cowPresent !== present) {
      this.cowPresent = present;
      this.rebuildCowMask();
    }
  }

  reset(): void {
    this.ez.fill(0);
    this.hx.fill(0);
    this.hy.fill(0);
    this.env.fill(0);
    this.stepCount = 0;
  }

  step(count = 1): void {
    const { nx, ny, dt, ez, hx, hy, env, cowMask, sponge, caAir, cbAir, caCow, cbCow, db } = this;
    const tau = 1.5 / FREQ_5G_HZ;
    const alpha = 0.02;

    for (let s = 0; s < count; s++) {
      // Update Hx, Hy
      for (let j = 0; j < ny - 1; j++) {
        const row = j * nx;
        const rowNext = row + nx;
        for (let i = 0; i < nx - 1; i++) {
          const idx = row + i;
          const sp = sponge[idx];
          hx[idx] = sp * (hx[idx] - db * (ez[rowNext + i] - ez[idx]));
          hy[idx] = sp * (hy[idx] + db * (ez[idx + 1] - ez[idx]));
        }
      }

      // Update Ez
      for (let j = 1; j < ny - 1; j++) {
        const row = j * nx;
        const rowPrev = row - nx;
        for (let i = 1; i < nx - 1; i++) {
          const idx = row + i;
          const isCow = cowMask[idx] === 1;
          const ca = isCow ? caCow : caAir;
          const cb = isCow ? cbCow : cbAir;
          const curlH = (hy[idx] - hy[idx - 1]) - (hx[idx] - hx[rowPrev + i]);
          const next = sponge[idx] * (ca * ez[idx] + cb * curlH);
          ez[idx] = next;
          env[idx] = env[idx] * (1 - alpha) + next * next * alpha;
        }
      }

      // 3.5 GHz 5G small-cell directional 3-element phased array source on the left
      const t = (this.stepCount + 0.5) * dt;
      const ramp = 1 - Math.exp(-((t / tau) * (t / tau)));
      const drive = 1.6 * ramp * Math.sin(OMEGA_5G * t);
      for (let dy = -4; dy <= 4; dy++) {
        const w = Math.cos((dy / 5) * Math.PI * 0.5);
        const y = this.towerY + dy;
        if (y > 1 && y < ny - 1) {
          ez[y * nx + this.towerX] += drive * w;
        }
      }

      this.stepCount++;
    }
  }

  /**
   * Time-averaged received power <Ez^2> sampled in a small patch at the phone.
   */
  phonePower(): number {
    const { nx, ny, env, phoneX, phoneY } = this;
    let sum = 0;
    let n = 0;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const x = phoneX + dx;
        const y = phoneY + dy;
        if (x > 0 && x < nx && y > 0 && y < ny) {
          sum += env[y * nx + x];
          n++;
        }
      }
    }
    return n > 0 ? sum / n : 0;
  }

  metrics(): { totalE2: number; cowCells: number; phonePower: number; finite: boolean } {
    const { ez, cowMask } = this;
    let totalE2 = 0;
    let cowCells = 0;
    let finite = true;
    for (let i = 0; i < ez.length; i++) {
      const e2 = ez[i] * ez[i];
      if (!Number.isFinite(e2)) {
        finite = false;
        break;
      }
      totalE2 += e2;
      if (cowMask[i] === 1) cowCells++;
    }
    return { totalE2, cowCells, phonePower: this.phonePower(), finite };
  }
}
