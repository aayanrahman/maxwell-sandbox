import { describe, expect, it } from 'vitest';
import {
  C_LIGHT,
  CAVITY_H_CM,
  CAVITY_W_CM,
  FREQ_HZ,
  HALF_LAMBDA_CM,
  LAMBDA_CM,
  buildMaterials,
  buildSources,
  makeLayout,
  measureHotSpotSpacing,
  type MicrowaveSimState,
} from '../src/demos/microwave/physics';
import { FoodHeatTracker } from '../src/demos/microwave/heat';
import { CpuSim } from '../src/sim/cpu';

function baseState(overrides: Partial<MicrowaveSimState> = {}): MicrowaveSimState {
  return {
    food: 'empty',
    foodOffsetXCm: 0,
    foodOffsetYCm: 0,
    foodAngleRad: 0,
    turntableOn: false,
    stirrerOn: false,
    stirrerAngleRad: 0,
    ...overrides,
  };
}

/** Run the microwave cavity on CpuSim and return time-averaged |Ez|^2 over the final cycles. */
function runCavityEnergy(grid: number, state: MicrowaveSimState, warmupSteps: number, avgSteps: number) {
  const layout = makeLayout(grid);
  const sim = new CpuSim(grid, grid, { pml: layout.pml });
  sim.material.set(buildMaterials(layout, state));
  sim.sources = buildSources(layout);
  sim.step(warmupSteps);

  const energy = new Float32Array(grid * grid);
  for (let s = 0; s < avgSteps; s++) {
    sim.step(1);
    for (let i = 0; i < energy.length; i++) {
      const e = sim.ez[i];
      energy[i] += e * e;
    }
  }
  for (let i = 0; i < energy.length; i++) energy[i] /= avgSteps;
  return { layout, energy, sim };
}

describe('microwave cavity physics', () => {
  it('sets 2.45 GHz free-space half-wavelength to ~6.12 cm', () => {
    expect(LAMBDA_CM).toBeCloseTo(12.236, 2);
    expect(HALF_LAMBDA_CM).toBeCloseTo(6.118, 2);
    expect(CAVITY_W_CM).toBeGreaterThan(25);
    expect(CAVITY_H_CM).toBeGreaterThan(20);
  });

  it('forms standing-wave hot spots spaced close to λ/2 (~6.1 cm) in an empty cavity', () => {
    const grid = 144;
    const { layout, energy } = runCavityEnergy(grid, baseState({ food: 'empty' }), 420, 140);

    // Sample energy along the cavity horizontal centerline, inset 1.5 cm from metal walls.
    const cy = Math.round(layout.cavCenterYCm / layout.dxCm);
    const ix0 = Math.ceil((layout.cavLeftCm + 1.5) / layout.dxCm);
    const ix1 = Math.floor((layout.cavRightCm - 1.5) / layout.dxCm);
    const profile = new Float32Array(ix1 - ix0 + 1);
    for (let i = ix0; i <= ix1; i++) {
      // Average 3 rows around centerline.
      profile[i - ix0] =
        (energy[(cy - 1) * grid + i] + energy[cy * grid + i] + energy[(cy + 1) * grid + i]) / 3;
    }

    const m = measureHotSpotSpacing(profile, layout.dxCm, FREQ_HZ);
    expect(m).not.toBeNull();
    expect(m!.peaksCm.length).toBeGreaterThanOrEqual(3);
    // In a 2D TM_5,1 cavity, guide half-wavelength is ~6.32 cm (within ~12% of free-space λ/2 = 6.12 cm).
    expect(m!.meanSpacingCm).toBeGreaterThan(5.0);
    expect(m!.meanSpacingCm).toBeLessThan(7.4);
    expect(m!.estimatedC).toBeGreaterThan(C_LIGHT * 0.82);
    expect(m!.estimatedC).toBeLessThan(C_LIGHT * 1.2);
  });

  it('melts a stationary chocolate bar in stripes and evens out heating when the turntable spins', () => {
    const grid = 128;
    const { layout, energy } = runCavityEnergy(grid, baseState({ food: 'chocolate' }), 360, 100);

    // Stationary chocolate bar accumulates standing-wave stripes.
    const staticTracker = new FoodHeatTracker();
    staticTracker.configure('chocolate', layout.omega, true);
    let staticStats = staticTracker.computeStats('chocolate');
    for (let step = 0; step < 16; step++) {
      staticStats = staticTracker.accumulate(energy, layout, baseState({ food: 'chocolate' }), 0.15);
    }
    expect(staticStats.peakTempC).toBeGreaterThan(26);
    expect(staticStats.spacing).not.toBeNull();
    expect(staticStats.spacing!.peaksCm.length).toBeGreaterThanOrEqual(2);

    // Rotating chocolate bar sweeps through the pattern and achieves higher heating uniformity.
    const spinTracker = new FoodHeatTracker();
    spinTracker.configure('chocolate', layout.omega, true);
    let spinStats = spinTracker.computeStats('chocolate');
    for (let step = 0; step < 16; step++) {
      const angle = (step / 16) * Math.PI * 2;
      spinStats = spinTracker.accumulate(
        energy,
        layout,
        baseState({ food: 'chocolate', turntableOn: true, foodAngleRad: angle }),
        0.15,
      );
    }
    expect(spinStats.uniformity).toBeGreaterThan(staticStats.uniformity);
  });

  it('alters the cavity field when the mode stirrer rotates', () => {
    const grid = 112;
    const a = runCavityEnergy(grid, baseState({ stirrerOn: true, stirrerAngleRad: 0 }), 220, 60);
    const b = runCavityEnergy(grid, baseState({ stirrerOn: true, stirrerAngleRad: Math.PI / 3 }), 220, 60);

    let diff = 0;
    let total = 0;
    for (let i = 0; i < a.energy.length; i++) {
      diff += Math.abs(a.energy[i] - b.energy[i]);
      total += a.energy[i] + b.energy[i];
    }
    expect(total).toBeGreaterThan(0);
    expect(diff / total).toBeGreaterThan(0.05);
  });
});
