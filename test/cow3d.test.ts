import { describe, expect, it } from 'vitest';
import { DEFAULT_DX, DEFAULT_NX, DEFAULT_NY, DEFAULT_NZ, MAT_COW, MAT_PEC, makeGridSpec } from '../src/cow3d/constants';
import { buildGenericStealthJetMesh, loadHolsteinCowMesh, voxelizeTriMesh } from '../src/cow3d/mesh';
import { CpuCowFdtd } from '../src/cow3d/cpuSolver';
import { computeCowVsJetRcs150MHz } from '../src/cow3d/rcs';
import { CpuGrapesFdtd, makeGrapeGridSpec, voxelizeGrapesScene } from '../src/cow3d/grapesSim';
import { Cow5gFdtd2D } from '../src/cow3d/cow5gSim';

describe('Realistic CC0 Holstein cow mesh & voxelizer', () => {
  it('loads realistic CC0 Holstein cow voxelizer proxy and scales to ~2.6 m length / ~1.5 m height', () => {
    const cow = loadHolsteinCowMesh(2.6);
    expect(cow.positions.length / 3).toBeGreaterThan(5_000);
    expect(cow.indices.length / 3).toBeGreaterThan(8_000);
    const len = cow.bounds.maxX - cow.bounds.minX;
    const height = cow.bounds.maxY - cow.bounds.minY;
    expect(len).toBeCloseTo(2.6, 2);
    expect(height).toBeGreaterThan(1.3);
    expect(height).toBeLessThan(1.7);
  });

  it('voxelizes Holstein cow at default 3.2 cm WebGPU grid resolution (160x104x104)', () => {
    const spec = makeGridSpec(DEFAULT_NX, DEFAULT_NY, DEFAULT_NZ, DEFAULT_DX);
    const cow = loadHolsteinCowMesh(2.6);
    const scene = voxelizeTriMesh(cow, spec, MAT_COW, 0, true);

    expect(scene.targetCellCount).toBeGreaterThan(10_000);
    expect(scene.groundCellCount).toBeGreaterThan(15_000);
  });

  it('builds and voxelizes generic faceted PEC stealth fighter mesh', () => {
    const jet = buildGenericStealthJetMesh(16.0);
    expect(jet.indices.length / 3).toBeGreaterThan(20);
    const spec = makeGridSpec(64, 32, 48, 0.35);
    const scene = voxelizeTriMesh(jet, spec, MAT_PEC, 0, false);
    expect(scene.targetCellCount).toBeGreaterThan(300);
  });
});

describe('cow3d 3D FDTD EM wind tunnel & 150 MHz fair Cow vs Stealth Jet RCS', () => {
  it('illuminates Spot cow with 150 MHz plane wave and keeps energy bounded', () => {
    const spec = makeGridSpec(40, 26, 26, 0.128);
    const sim = new CpuCowFdtd(spec);

    expect(sim.scene.targetCellCount).toBeGreaterThan(150);

    sim.step(120);
    const m1 = sim.metrics();
    sim.step(120);
    const m2 = sim.metrics();

    expect(m1.finite).toBe(true);
    expect(m2.finite).toBe(true);
    expect(m1.totalE2).toBeGreaterThan(10);
    expect(m1.cowMaxEMag).toBeGreaterThan(0.01);
    expect(m2.totalE2).toBeLessThan(m1.totalE2 * 10 + 1e5);
  });

  it('computes finite 150 MHz VHF RCS for both Spot cow and generic PEC stealth jet', () => {
    const angles = process.env.FULL_RCS ? [0, 45, 90, 135, 180] : [0];
    const { cow, jet } = computeCowVsJetRcs150MHz(angles);
    console.log('150 MHz COW RCS:', cow.points.map((p) => `${p.angleDeg}°: ${p.rcsM2.toFixed(2)} m² (${p.rcsDbsm.toFixed(1)} dBsm)`).join(' | '));
    console.log('150 MHz JET RCS:', jet.points.map((p) => `${p.angleDeg}°: ${p.rcsM2.toFixed(2)} m² (${p.rcsDbsm.toFixed(1)} dBsm)`).join(' | '));

    expect(cow.points.length).toBe(angles.length);
    expect(jet.points.length).toBe(angles.length);
    expect(cow.meanRcsM2).toBeGreaterThan(0.1);
    expect(jet.meanRcsM2).toBeGreaterThan(0.1);
  }, 60_000);
});

describe('cow3d microwave grapes scene <= 1 mm FDTD (Khattak et al., PNAS 2019)', () => {
  it('voxelizes two touching 2.4 cm grapes at 1.0 mm resolution (~14,400 cells)', () => {
    const spec = makeGrapeGridSpec(84, 56, 56, 0.001);
    const scene = voxelizeGrapesScene(spec);
    // Two spheres of radius 12 mm => volume ~14,476 mm^3 => ~14,476 cells at 1 mm
    expect(scene.grapeCellCount).toBeGreaterThan(12_000);
    expect(scene.grapeCellCount).toBeLessThan(17_000);
  });

  it('resolves the 2.45 GHz Mie dimer resonance at 1.0 mm and forms a contact-point hot spot', () => {
    const spec = makeGrapeGridSpec(84, 56, 56, 0.001);
    const sim = new CpuGrapesFdtd(spec);
    const ref = new CpuGrapesFdtd(spec, { empty: true });

    // ~1.5 periods at 2.45 GHz (T ~ 385 steps at dx = 1 mm)
    sim.step(550);
    ref.step(550);

    const m = sim.metrics();
    const r = ref.metrics();
    const incRef = r.contactPeakEMag;
    const contactOverInc = m.contactPeakEMag / Math.max(1e-9, incRef);
    console.log(
      `GRAPES 1.0 mm: contactPeak=${m.contactPeakEMag.toFixed(3)}, airMean=${m.airMeanEMag.toFixed(3)}, ` +
      `incRef=${incRef.toFixed(3)}, contact/air=${m.enhancementRatio.toFixed(2)}x, contact/inc=${contactOverInc.toFixed(2)}x`
    );

    expect(m.finite).toBe(true);
    expect(m.totalE2).toBeGreaterThan(1.0);
    expect(m.contactPeakEMag).toBeGreaterThan(m.airMeanEMag * 1.5);
    expect(contactOverInc).toBeGreaterThan(1.5);
  }, 60_000);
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
    const dropDb = 10 * Math.log10(mCow.phonePower / mClear.phonePower);
    expect(dropDb).toBeLessThan(-3.0);
  });
});
