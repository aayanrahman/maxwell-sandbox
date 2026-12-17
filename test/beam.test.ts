import { describe, expect, it } from 'vitest';
import {
  arrayFactor,
  beamArrayCenter,
  buildBeamScene,
  gratingLobeAngles,
  halfPowerBeamwidthDeg,
  steeringAngleFromPoint,
} from '../src/demos/beam/math';
import { pmlFor, rasterize, sourcesFromScene } from '../src/scene';
import { CpuSim } from '../src/sim/cpu';

describe('beam steering array factor', () => {
  it('peaks at 1.0 at the steering angle across angles and element counts', () => {
    for (const n of [4, 12, 32]) {
      for (const steer of [-60, -25, 0, 18, 55]) {
        expect(arrayFactor(steer, n, 0.5, steer)).toBeCloseTo(1, 6);
        // Slightly off the peak is strictly lower
        expect(arrayFactor(steer + 15, n, 0.5, steer)).toBeLessThan(0.95);
      }
    }
  });

  it('has no visible grating lobes when d <= λ/2', () => {
    for (const d of [0.25, 0.4, 0.5]) {
      for (const steer of [-70, -35, 0, 35, 70]) {
        expect(gratingLobeAngles(d, steer)).toEqual([]);
      }
    }
  });

  it('predicts exact grating lobe angles with |AF(θ_g)| = 1 when d > λ/2', () => {
    const lobes = gratingLobeAngles(1.1, 25);
    expect(lobes.length).toBeGreaterThanOrEqual(1);
    for (const g of lobes) {
      expect(Math.abs(g - 25)).toBeGreaterThan(10);
      expect(arrayFactor(g, 12, 1.1, 25)).toBeCloseTo(1, 5);
    }
    // At broadside with d = 1.2λ, symmetric grating lobes at ±asin(1/1.2) ≈ ±56.44°
    const sym = gratingLobeAngles(1.2, 0);
    expect(sym.length).toBe(2);
    expect(sym[0]).toBeCloseTo(-56.44, 1);
    expect(sym[1]).toBeCloseTo(56.44, 1);
  });

  it('narrows the half-power beamwidth as N increases', () => {
    const w4 = halfPowerBeamwidthDeg(4, 0.5, 0);
    const w16 = halfPowerBeamwidthDeg(16, 0.5, 0);
    const w32 = halfPowerBeamwidthDeg(32, 0.5, 0);
    expect(w16).toBeLessThan(w4);
    expect(w32).toBeLessThan(w16);
  });

  it('maps cursor position to steering angle and clamps to ±75°', () => {
    expect(steeringAngleFromPoint(100, 200, 300, 200)).toBeCloseTo(0, 5);
    expect(steeringAngleFromPoint(100, 200, 200, 300)).toBeCloseTo(45, 5);
    expect(steeringAngleFromPoint(100, 200, 200, 100)).toBeCloseTo(-45, 5);
    expect(steeringAngleFromPoint(100, 200, 50, 400)).toBe(75);
    expect(steeringAngleFromPoint(100, 200, 50, 0)).toBe(-75);
  });

  it('keeps all 32 elements inside the CPML even at 1.5λ spacing', () => {
    const w = 512;
    const h = 512;
    const pml = pmlFor(w);
    const scene = buildBeamScene(w, h, { elements: 32, spacingLambda: 1.5, steerDeg: 20 });
    expect(scene.sources.length).toBe(32);
    for (const s of scene.sources) {
      expect(s.y).toBeGreaterThanOrEqual(pml);
      expect(s.y).toBeLessThanOrEqual(h - pml);
    }
  });

  it('steers FDTD wave energy toward the commanded half-plane', () => {
    const w = 160;
    const h = 160;
    const run = (steerDeg: number) => {
      const scene = buildBeamScene(w, h, { elements: 8, spacingLambda: 0.5, steerDeg });
      const sim = new CpuSim(w, h, { pml: pmlFor(w) });
      sim.material.set(rasterize(scene));
      sim.sources = sourcesFromScene(scene);
      sim.step(140);
      const center = beamArrayCenter(w, h);
      let upper = 0;
      let lower = 0;
      for (let y = 16; y < h - 16; y++) {
        for (let x = Math.round(center.x + 25); x < w - 16; x++) {
          const e2 = sim.ez[y * w + x] ** 2;
          if (y < center.y) upper += e2;
          else lower += e2;
        }
      }
      return { upper, lower };
    };
    const down = run(35);
    const up = run(-35);
    expect(down.lower).toBeGreaterThan(down.upper * 2.5);
    expect(up.upper).toBeGreaterThan(up.lower * 2.5);
  });

  it('suppresses near-source Nyquist checkerboard modes to the analytic wave floor', () => {
    const w = 256;
    const h = 256;
    const scene = buildBeamScene(w, h, { elements: 12, spacingLambda: 0.5, steerDeg: 22 });
    const sim = new CpuSim(w, h, { pml: pmlFor(w) });
    sim.material.set(rasterize(scene));
    sim.sources = sourcesFromScene(scene);
    sim.step(200);

    const center = beamArrayCenter(w, h);
    let checkerSq = 0;
    let fieldSq = 0;
    for (let y = 70; y <= 186; y++) {
      for (let x = center.x - 3; x <= center.x + 40; x++) {
        const c = sim.ez[y * w + x];
        const avg4 = 0.25 * (
          sim.ez[y * w + x - 1] +
          sim.ez[y * w + x + 1] +
          sim.ez[(y - 1) * w + x] +
          sim.ez[(y + 1) * w + x]
        );
        checkerSq += (c - avg4) ** 2;
        fieldSq += c * c;
      }
    }
    const ratio = Math.sqrt(checkerSq / Math.max(fieldSq, 1e-12));
    // Smooth λ=14 wave floor is 0.5*(1 - cos(2π/14)) ≈ 0.0495; 1-cell delta sources exceed 0.13.
    expect(ratio).toBeLessThan(0.085);
  });
});
