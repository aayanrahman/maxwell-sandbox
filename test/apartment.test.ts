import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { examplePlan } from '../src/examplePlan';
import { codeSigma, ituEpsSigma, lambdaMetres, wallWord } from '../src/materials';
import { diskMean, errorMetrics, fitDbOffset, powerDb, spearman } from '../src/metrics';
import { fitPlan, metresPerPixel, parseApartment, planBounds, sceneFromApartment, snapAngle, snapEndpoint, snapWallEnd } from '../src/plan';
import { pmlFor } from '../src/scene';
import { MAT_PEC, unpackMaterial } from '../src/sim/constants';

describe('plan json', () => {
  it('parses the documented example', () => {
    const raw = JSON.parse(readFileSync(new URL('../public/plans/example.json', import.meta.url), 'utf8'));
    const doc = parseApartment(raw);
    expect(doc.frequencyGhz).toBe(2.4);
    expect(doc.walls.length).toBeGreaterThan(15);
    expect(doc.measurements).toHaveLength(10);
    expect(doc.router.x).toBeGreaterThan(0);
    expect(doc.walls.some((w) => w.material === 'metal')).toBe(true);
    expect(doc.walls.some((w) => w.material === 'glass')).toBe(true);
    expect(examplePlan.measurements).toEqual(doc.measurements);
  });

  it('rejects a bad material', () => {
    expect(() =>
      parseApartment({
        version: 1,
        frequency_ghz: 2.4,
        router: [0, 0],
        walls: [[0, 0, 1, 0, 'brick', 0.2]],
      }),
    ).toThrow(/material/);
  });

  it('accepts a router object and measurement triples', () => {
    const doc = parseApartment({
      version: 1,
      frequency_ghz: 5,
      router: { x: 1, y: 2 },
      walls: [[0, 0, 1, 0, 'drywall', 0.1]],
      measurements: [[0.2, 0.4, -55]],
    });
    expect(doc.router).toEqual({ x: 1, y: 2 });
    expect(doc.measurements[0].rssiDbm).toBe(-55);
  });
});

describe('scale calibration', () => {
  it('turns two clicks and a tape reading into metres per pixel', () => {
    const m = metresPerPixel({ x: 10, y: 20 }, { x: 110, y: 20 }, 2.5);
    expect(m).toBeCloseTo(0.025, 8);
  });

  it('rejects a zero-length click', () => {
    expect(() => metresPerPixel({ x: 1, y: 1 }, { x: 1, y: 1 }, 3)).toThrow(/different/);
  });
});

describe('wall snap', () => {
  it('snaps a nearly horizontal stroke to 0 degrees', () => {
    const end = snapAngle({ x: 0, y: 0 }, { x: 2, y: 0.1 }, 8);
    expect(end.y).toBeCloseTo(0, 6);
    expect(end.x).toBeCloseTo(Math.hypot(2, 0.1), 5);
  });

  it('snaps the free end onto an existing corner', () => {
    const corner = { x: 1, y: 1 };
    const end = snapWallEnd({ x: 0, y: 0 }, { x: 1.05, y: 0.9 }, [corner], 0.2);
    expect(end).toEqual(corner);
  });

  it('returns null when nothing is close', () => {
    expect(snapEndpoint({ x: 0, y: 0 }, [{ x: 5, y: 5 }], 0.2)).toBeNull();
  });
});

describe('grid fit', () => {
  it('keeps 16 cells per wavelength for a small plan', () => {
    const fit = fitPlan({ minX: 0, minY: 0, maxX: 2, maxY: 2 }, 0.125, 1024);
    expect(fit.cellsPerLambda).toBe(16);
    expect(fit.clipped).toBe(false);
    expect(fit.note).toBeNull();
    expect(fit.metresPerCell).toBeCloseTo(0.125 / 16, 8);
    expect(fit.pml).toBe(pmlFor(Math.min(fit.width, fit.height)));
  });

  it('coarsens, then clips, and never goes under 10 cells per wavelength', () => {
    const lambda = lambdaMetres(2.4);
    const coarse = fitPlan({ minX: 0, minY: 0, maxX: 9.4, maxY: 7 }, lambda, 1024);
    expect(coarse.cellsPerLambda).toBeLessThan(16);
    expect(coarse.cellsPerLambda).toBeGreaterThanOrEqual(10);
    expect(coarse.clipped).toBe(false);
    expect(coarse.note).toMatch(/16 did not fit/);

    const clipped = fitPlan({ minX: 0, minY: 0, maxX: 30, maxY: 20 }, lambda, 256);
    expect(clipped.cellsPerLambda).toBe(10);
    expect(clipped.clipped).toBe(true);
    expect(clipped.note).toMatch(/clipped/);
  });
});

describe('sim versus measurement', () => {
  it('recovers a constant 7 dB offset with rmse about 0', () => {
    const sim = [1, 2, 3.5, 4, 8, -2];
    const measured = sim.map((v) => v + 7);
    expect(fitDbOffset(sim, measured)).toBeCloseTo(7, 8);
    const report = errorMetrics(sim, measured);
    expect(report.offset).toBeCloseTo(7, 8);
    expect(report.rmse).toBeCloseTo(0, 8);
    expect(report.mae).toBeCloseTo(0, 8);
    expect(report.spearman).toBeCloseTo(1, 8);
  });

  it('ranks a reversed pair as negative', () => {
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 8);
  });

  it('averages |E|² over a disk before converting to dB', () => {
    const field = new Float32Array(16);
    field[5] = 4;
    field[6] = 4;
    field[9] = 4;
    field[10] = 4;
    const mean = diskMean(field, 4, 4, 1.5, 1.5, 1.2);
    expect(mean).toBeCloseTo(4, 6);
    expect(powerDb(mean)).toBeCloseTo(10 * Math.log10(4), 6);
  });
});

describe('itu materials', () => {
  it('uses plasterboard permittivity and a conductivity that scales with cell size', () => {
    const at = ituEpsSigma('drywall', 2.4);
    expect(at.epsR).toBeCloseTo(2.94, 6);
    expect(at.sigmaSi).toBeGreaterThan(0.01);
    const fine = codeSigma(at.sigmaSi, 0.008);
    const coarse = codeSigma(at.sigmaSi, 0.016);
    expect(coarse).toBeCloseTo(fine * 2, 6);
    const word = wallWord('metal', 2.4, 0.008);
    expect(word & 0xff).toBe(MAT_PEC);
    const glass = unpackMaterial(wallWord('glass', 2.4, 0.008));
    expect(glass.epsR).toBeCloseTo(6.27, 2);
    expect(glass.sigma).toBeGreaterThan(0);
  });
});

describe('example apartment', () => {
  it('fits a two-bedroom into a laptop grid at at least 10 cells per wavelength', () => {
    const scene = sceneFromApartment(examplePlan, 1024);
    const fit = scene.apartmentFit!;
    expect(fit.cellsPerLambda).toBeGreaterThanOrEqual(10);
    expect(fit.clipped).toBe(false);
    expect(scene.sources).toHaveLength(1);
    expect(scene.params.view).toBe('energy');
    const box = planBounds(examplePlan);
    expect(box.maxX - box.minX).toBeGreaterThan(8);
    expect(box.maxY - box.minY).toBeGreaterThan(6);
  });
});
