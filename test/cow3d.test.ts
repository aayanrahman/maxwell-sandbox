import { describe, expect, it } from 'vitest';
import { DEFAULT_DX, DEFAULT_NX, DEFAULT_NY, DEFAULT_NZ, makeGridSpec } from '../src/cow3d/constants';
import { voxelizeCowScene } from '../src/cow3d/cowModel';
import { CpuCowFdtd } from '../src/cow3d/cpuSolver';

describe('cow3d voxelizer', () => {
  it('marks full-size ~2.4 m cow cells at default 4 cm resolution', () => {
    const spec = makeGridSpec(DEFAULT_NX, DEFAULT_NY, DEFAULT_NZ, DEFAULT_DX);
    const scene = voxelizeCowScene(spec);

    expect(scene.cowCellCount).toBeGreaterThan(8_000);
    expect(scene.groundCellCount).toBeGreaterThan(10_000);

    const lenM = (scene.cowBounds.maxX - scene.cowBounds.minX + 1) * spec.dx;
    const heightM = (scene.cowBounds.maxY - scene.cowBounds.minY + 1) * spec.dx;
    // Full-size cow should be ~2.4 m long (2.1–2.7 m) and ~1.5 m tall (1.3–1.7 m)
    expect(lenM).toBeGreaterThan(2.1);
    expect(lenM).toBeLessThan(2.7);
    expect(heightM).toBeGreaterThan(1.3);
    expect(heightM).toBeLessThan(1.7);
  });
});

describe('cow3d 3D FDTD EM wind tunnel', () => {
  it('injects a 150 MHz plane wave that illuminates the cow', () => {
    const spec = makeGridSpec(40, 26, 26, 0.128);
    const sim = new CpuCowFdtd(spec);

    expect(sim.scene.cowCellCount).toBeGreaterThan(150);

    sim.step(80);
    const m = sim.metrics();

    expect(m.finite).toBe(true);
    expect(m.totalE2).toBeGreaterThan(10);
    expect(m.cowMaxEMag).toBeGreaterThan(0.01);
    expect(m.cowMeanEMag).toBeGreaterThan(0);
  });

  it('keeps total electromagnetic energy bounded over hundreds of steps', () => {
    const spec = makeGridSpec(36, 24, 24, 0.14);
    const sim = new CpuCowFdtd(spec);

    sim.step(150);
    const m1 = sim.metrics();
    sim.step(150);
    const m2 = sim.metrics();

    expect(m1.finite).toBe(true);
    expect(m2.finite).toBe(true);
    expect(m2.totalE2).toBeGreaterThan(0);
    expect(m2.totalE2).toBeLessThan(m1.totalE2 * 10 + 1e5);
    expect(m2.maxE).toBeLessThan(1e4);
  });
});
