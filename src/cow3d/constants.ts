/**
 * Physical constants and simulation parameters for the 150 MHz 3D FDTD
 * electromagnetic "wind tunnel" around a full-size (~2.4 m) cow.
 *
 * Frequency choice:
 * - f = 150 MHz (VHF, lambda_0 = 2.00 m in free space).
 * - At dx = 0.04 m (4 cm/cell) on a 128 x 80 x 80 grid (5.12 m x 3.20 m x 3.20 m),
 *   free space is resolved at 50 cells/lambda and cow tissue at ~7.4 cells/lambda,
 *   putting the 2.4 m cow right in the Mie scattering regime (L ~ 1.2 lambda_0)
 *   while fitting comfortably in real-time WebGPU.
 *
 * Tissue dielectric properties at 150 MHz:
 * - Gabriel, Lau & Gabriel, "The dielectric properties of biological tissues:
 *   II. Measurements in the frequency range 10 Hz to 20 GHz",
 *   Phys. Med. Biol. 41 (1996) 2251-2269; IT'IS Foundation Tissue Database v4.1:
 *     - Skeletal muscle (150 MHz): eps_r = 62.2, sigma = 0.73 S/m
 *     - Fat (infiltrated, 150 MHz): eps_r = 5.8, sigma = 0.037 S/m
 *     - Whole-body soft-tissue blend (~75% muscle, ~25% fat):
 *       eps_r = 46.0, sigma = 0.56 S/m
 */

export const C0 = 299_792_458; // m/s
export const MU0 = 4 * Math.PI * 1e-7; // H/m
export const EPS0 = 1 / (MU0 * C0 * C0); // F/m

export const FREQ_HZ = 150e6; // 150 MHz VHF
export const OMEGA = 2 * Math.PI * FREQ_HZ;
export const LAMBDA0 = C0 / FREQ_HZ; // ~1.999 m

// Default WebGPU grid: 160 x 104 x 104 (~1.73M cells) at dx = 0.032 m
// Domain: 5.12 m (L) x 3.33 m (H) x 3.33 m (W) -> 62.5 cells/lambda in air, ~9.2 in tissue
export const DEFAULT_DX = 0.032; // 3.2 cm
export const DEFAULT_NX = 160;
export const DEFAULT_NY = 104;
export const DEFAULT_NZ = 104;

// 3D Courant stability factor S = c * dt / dx <= 1 / sqrt(3) (~0.57735)
export const COURANT_3D = 0.55 / Math.sqrt(3);

export const MAT_AIR = 0;
export const MAT_COW = 1;
export const MAT_GROUND = 2;
export const MAT_PEC = 3;

export interface MaterialProps {
  epsR: number;
  sigma: number; // S/m
}

export const MATERIALS: Record<number, MaterialProps> = {
  [MAT_AIR]: { epsR: 1.0, sigma: 0.0 },
  // Whole-body soft-tissue blend at 150 MHz (Gabriel et al. 1996; IT'IS DB v4.1)
  [MAT_COW]: { epsR: 46.0, sigma: 0.56 },
  // Moist soil / ground plane at 150 MHz (ITU-R P.527: medium dry/moist ground)
  [MAT_GROUND]: { epsR: 15.0, sigma: 0.05 },
  // Perfect Electric Conductor (generic faceted stealth-fighter body)
  [MAT_PEC]: { epsR: 1.0, sigma: 1e9 },
};

export interface GridSpec {
  nx: number;
  ny: number;
  nz: number;
  dx: number;
  dt: number;
}

export function makeGridSpec(nx = DEFAULT_NX, ny = DEFAULT_NY, nz = DEFAULT_NZ, dx = DEFAULT_DX): GridSpec {
  const dt = (COURANT_3D * dx) / C0;
  return { nx, ny, nz, dx, dt };
}

export function materialUpdateCoeffs(matId: number, dx: number, dt: number): { ca: number; cb: number } {
  if (matId === MAT_PEC) return { ca: 0, cb: 0 };
  const m = MATERIALS[matId] ?? MATERIALS[MAT_AIR];
  const eps = EPS0 * m.epsR;
  const halfSigmaDt = (0.5 * m.sigma * dt) / eps;
  const ca = (1 - halfSigmaDt) / (1 + halfSigmaDt);
  const cb = (dt / (eps * dx)) / (1 + halfSigmaDt);
  return { ca, cb };
}

export function hUpdateCoeff(dx: number, dt: number): number {
  return dt / (MU0 * dx);
}

/**
 * Plane-wave source plane at the front of the EM wind tunnel (i = srcX),
 * propagating in +x toward the cow facing -x (head-on illumination).
 */
export interface PlaneWaveSpec {
  srcX: number;
  spongeCells: number;
  amp: number;
}

export function makePlaneWaveSpec(spec: GridSpec): PlaneWaveSpec {
  const spongeCells = Math.max(4, Math.min(10, Math.round(spec.nx * 0.08)));
  return {
    srcX: spongeCells + 2,
    spongeCells,
    amp: 1.4,
  };
}
