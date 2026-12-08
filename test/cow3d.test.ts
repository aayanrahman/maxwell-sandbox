import { describe, expect, it } from 'vitest';
import { DEFAULT_DX, DEFAULT_NX, DEFAULT_NY, DEFAULT_NZ, makeGridSpec } from '../src/cow3d/constants';
import { voxelizeCowScene } from '../src/cow3d/cowModel';
import { CpuCowFdtd } from '../src/cow3d/cpuSolver';
import { CpuGrapesFdtd, makeGrapeGridSpec, voxelizeGrapesScene } from '../src/cow3d/grapesSim';
import { Cow5gFdtd2D } from '../src/cow3d/cow5gSim';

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

describe('cow3d microwave grapes scene (Khattak et al., PNAS 2019)', () => {
  it('voxelizes two touching ~2.4 cm grapes inside a ~30x20x30 cm cavity', () => {
    const spec = makeGrapeGridSpec(144, 96, 144, 0.002);
    const scene = voxelizeGrapesScene(spec);
    // Two spheres of radius 1.2 cm => volume ~14.48 cm^3 => ~1810 cells at 2 mm
    expect(scene.grapeCellCount).toBeGreaterThan(1_200);
    expect(scene.grapeCellCount).toBeLessThan(2_600);
  });

  it('injects 2.45 GHz waveguide energy, excites the contact point, and stays bounded', () => {
    const spec = makeGrapeGridSpec(36, 26, 36, 0.008);
    const sim = new CpuGrapesFdtd(spec);

    sim.step(100);
    const m1 = sim.metrics();
    sim.step(100);
    const m2 = sim.metrics();

    expect(m1.finite).toBe(true);
    expect(m2.finite).toBe(true);
    expect(m1.totalE2).toBeGreaterThan(1.0);
    expect(m2.contactEMag).toBeGreaterThan(0);
    expect(m2.totalE2).toBeLessThan(m1.totalE2 * 20 + 1e4);
  });
});

describe('cow3d 3.5 GHz "cow blocks 5G" 2D FDTD scene', () => {
  it('casts a measurable radio shadow at the phone when the cow is present vs absent', () => {
    const withCow = new Cow5gFdtd2D(240, 150, 0.015);
    const noCow = new Cow5gFdtd2D(240, 150, 0.015);
    noCow.setCowPresent(false);

    withCow.step(650);
    noCow.step(650);

    const mCow = withCow.metrics();
    const mClear = noCow.metrics();

    expect(mCow.finite).toBe(true);
    expect(mClear.finite).toBe(true);
    expect(mCow.cowCells).toBeGreaterThan(2_000);
    expect(mClear.phonePower).toBeGreaterThan(0);
    // Cow must noticeably attenuate the 3.5 GHz signal at the phone (at least 3 dB drop)
    const dropDb = 10 * Math.log10(mCow.phonePower / mClear.phonePower);
    expect(dropDb).toBeLessThan(-3.0);
  });
});
