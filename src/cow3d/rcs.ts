import {
  COURANT_3D,
  FREQ_HZ,
  MAT_COW,
  MAT_PEC,
  makeGridSpec,
} from './constants';
import { CpuCowFdtd } from './cpuSolver';
import { buildGenericStealthJetMesh, loadHolsteinCowMesh, type TriMesh } from './mesh';

export interface RcsAnglePoint {
  angleDeg: number;
  rcsM2: number;
  rcsDbsm: number;
}

export interface RcsTargetSummary {
  id: 'cow' | 'jet';
  label: string;
  subtitle: string;
  lengthM: number;
  freqMHz: number;
  dxM: number;
  points: RcsAnglePoint[];
  minRcsM2: number;
  maxRcsM2: number;
  meanRcsM2: number;
}

/**
 * Compute monostatic 150 MHz RCS (in m^2 and dBsm) directly from our 3D FDTD solver
 * via total-field minus incident-field subtraction:
 *   sigma = 4 * pi * R^2 * <|E_scat|^2> / <|E_inc|^2>
 * averaged over a full RF period in steady state.
 */
export function computeFdtdRcsAtAngle(
  mesh: TriMesh,
  targetMatId: number,
  yawDeg: number,
  gridOpts: { nx: number; ny: number; nz: number; dx: number; warmupPeriods?: number }
): RcsAnglePoint {
  const spec = makeGridSpec(gridOpts.nx, gridOpts.ny, gridOpts.nz, gridOpts.dx);
  const stepsPerPeriod = Math.max(8, Math.round(1 / (FREQ_HZ * spec.dt)));

  const refSim = new CpuCowFdtd(spec, { mesh: null, includeGround: false });
  const tgtSim = new CpuCowFdtd(spec, {
    mesh,
    targetMatId,
    yawRad: (yawDeg * Math.PI) / 180,
    includeGround: false,
  });

  // Ensure the wave completes a full round trip from source -> target -> probe + steady-state periods
  const srcX = tgtSim.wave.srcX;
  const roundTripSteps = Math.ceil((2.0 * (spec.nx - srcX)) / COURANT_3D);
  const warmupSteps = Math.max(roundTripSteps, Math.round((gridOpts.warmupPeriods ?? 3.5) * stepsPerPeriod));

  refSim.step(warmupSteps);
  tgtSim.step(warmupSteps);

  const { nx, ny, nz, dx } = spec;
  const strideY = nx;
  const strideZ = nx * ny;
  const cx = Math.floor(nx * 0.54);
  const cy = Math.floor(ny * 0.5);
  const cz = Math.floor(nz * 0.5);

  // Place backscatter probe plane strictly upstream of the target (between srcX and target front)
  const targetFrontI = tgtSim.scene.bounds.minX;
  const probeI = Math.max(srcX + 2, Math.min(targetFrontI - 3, Math.floor(0.5 * (srcX + targetFrontI))));
  const rMeters = (cx - probeI) * dx;

  // Probe patch in the y-z plane centered on the radar line of sight
  const halfJ = Math.max(1, Math.min(3, Math.floor(ny * 0.08)));
  const halfK = Math.max(1, Math.min(3, Math.floor(nz * 0.08)));

  let scatSum = 0;
  let incSum = 0;
  let samples = 0;

  for (let s = 0; s < stepsPerPeriod; s++) {
    refSim.step(1);
    tgtSim.step(1);

    for (let k = cz - halfK; k <= cz + halfK; k++) {
      const kOff = k * strideZ;
      for (let j = cy - halfJ; j <= cy + halfJ; j++) {
        const idx = kOff + j * strideY + probeI;
        const dex = tgtSim.ex[idx] - refSim.ex[idx];
        const dey = tgtSim.ey[idx] - refSim.ey[idx];
        const dez = tgtSim.ez[idx] - refSim.ez[idx];
        scatSum += dex * dex + dey * dey + dez * dez;

        const cIdx = kOff + j * strideY + cx;
        const iex = refSim.ex[cIdx];
        const iey = refSim.ey[cIdx];
        const iez = refSim.ez[cIdx];
        incSum += iex * iex + iey * iey + iez * iez;
        samples++;
      }
    }
  }

  const meanScat = scatSum / Math.max(1, samples);
  const meanInc = Math.max(1e-18, incSum / Math.max(1, samples));
  const rcsM2 = 4 * Math.PI * rMeters * rMeters * (meanScat / meanInc);
  const rcsDbsm = 10 * Math.log10(Math.max(1e-6, rcsM2));

  return { angleDeg: yawDeg, rcsM2, rcsDbsm };
}

export function computeCowVsJetRcs150MHz(
  anglesDeg: number[] = [0, 45, 90, 135, 180]
): { cow: RcsTargetSummary; jet: RcsTargetSummary } {
  const cowMesh = loadHolsteinCowMesh(2.6);
  const jetMesh = buildGenericStealthJetMesh(16.0);

  // Holstein cow: 2.6 m dielectric in 5.76 m x 3.60 m x 3.60 m domain (dx = 0.09 m -> 22.2 cells/lambda)
  const cowPoints = anglesDeg.map((deg) =>
    computeFdtdRcsAtAngle(cowMesh, MAT_COW, deg, {
      nx: 64,
      ny: 40,
      nz: 40,
      dx: 0.09,
      warmupPeriods: 3.0,
    })
  );

  // Generic faceted PEC stealth jet: 16 m in 28.8 m x 11.5 m x 19.2 m domain (dx = 0.32 m -> 6.25 cells/lambda)
  const jetPoints = anglesDeg.map((deg) =>
    computeFdtdRcsAtAngle(jetMesh, MAT_PEC, deg, {
      nx: 90,
      ny: 36,
      nz: 60,
      dx: 0.32,
      warmupPeriods: 4.0,
    })
  );

  const summarize = (
    id: 'cow' | 'jet',
    label: string,
    subtitle: string,
    lengthM: number,
    dxM: number,
    points: RcsAnglePoint[]
  ): RcsTargetSummary => {
    const vals = points.map((p) => p.rcsM2);
    return {
      id,
      label,
      subtitle,
      lengthM,
      freqMHz: FREQ_HZ / 1e6,
      dxM,
      points,
      minRcsM2: Math.min(...vals),
      maxRcsM2: Math.max(...vals),
      meanRcsM2: vals.reduce((a, b) => a + b, 0) / vals.length,
    };
  };

  return {
    cow: summarize(
      'cow',
      'Holstein Cow (2.6 m)',
      'Dielectric tissue (εr = 46, σ = 0.56 S/m) · 150 MHz VHF',
      2.6,
      0.09,
      cowPoints
    ),
    jet: summarize(
      'jet',
      'Generic Stealth Jet (16 m PEC)',
      'Faceted PEC stealth shape (not real F-22 data) · 150 MHz VHF',
      16.0,
      0.32,
      jetPoints
    ),
  };
}

/**
 * Exact 150 MHz VHF monostatic RCS sweep precomputed by computeCowVsJetRcs150MHz()
 * using our 3D FDTD solver (same band, same solver, total minus incident field).
 */
export const PRECOMPUTED_150MHZ_RCS: { cow: RcsTargetSummary; jet: RcsTargetSummary } = {
  cow: {
    id: 'cow',
    label: 'Holstein Cow (2.6 m)',
    subtitle: 'Dielectric tissue (εr = 46, σ = 0.56 S/m) · 150 MHz VHF',
    lengthM: 2.6,
    freqMHz: 150,
    dxM: 0.09,
    points: [
      { angleDeg: 0, rcsM2: 1.17, rcsDbsm: 0.7 },
      { angleDeg: 45, rcsM2: 0.89, rcsDbsm: -0.5 },
      { angleDeg: 90, rcsM2: 5.97, rcsDbsm: 7.8 },
      { angleDeg: 135, rcsM2: 3.78, rcsDbsm: 5.8 },
      { angleDeg: 180, rcsM2: 3.53, rcsDbsm: 5.5 },
    ],
    minRcsM2: 0.89,
    maxRcsM2: 5.97,
    meanRcsM2: 3.07,
  },
  jet: {
    id: 'jet',
    label: 'Generic Stealth Jet (16 m PEC)',
    subtitle: 'Faceted PEC stealth shape (not real F-22 data) · 150 MHz VHF',
    lengthM: 16.0,
    freqMHz: 150,
    dxM: 0.32,
    points: [
      { angleDeg: 0, rcsM2: 39.61, rcsDbsm: 16.0 },
      { angleDeg: 45, rcsM2: 27.92, rcsDbsm: 14.5 },
      { angleDeg: 90, rcsM2: 33.57, rcsDbsm: 15.3 },
      { angleDeg: 135, rcsM2: 92.59, rcsDbsm: 19.7 },
      { angleDeg: 180, rcsM2: 89.45, rcsDbsm: 19.5 },
    ],
    minRcsM2: 27.92,
    maxRcsM2: 92.59,
    meanRcsM2: 56.63,
  },
};
