import { describe, expect, it } from 'vitest';
import { examplePlan } from '../src/examplePlan';
import { diskMean, powerDb } from '../src/metrics';
import { metreToCell, sceneFromApartment, type ApartmentDoc } from '../src/plan';
import { rasterize, sourcesFromScene } from '../src/scene';
import { CpuSim } from '../src/sim/cpu';
import {
  SteadyStateTracker,
  minSettleTime,
  planMaxDistanceCells,
  samplePlanInteriorDb,
} from '../src/steady';

describe('steady-state geometry and transit bound', () => {
  it('computes the maximum router-to-plan distance inside the simulated interior', () => {
    const scene = sceneFromApartment(examplePlan, 1024);
    const fit = scene.apartmentFit!;
    const maxDist = planMaxDistanceCells(examplePlan, fit);
    // Router at (2.6, 2.4), far corner at (9.4, 7.0) => ~8.21 m (~788 cells at 12 cells/λ).
    expect(maxDist).toBeGreaterThan(700);
    expect(maxDist).toBeLessThan(900);

    const tMin = minSettleTime(maxDist, fit.cellsPerLambda);
    expect(tMin).toBeGreaterThan(maxDist * 1.5);
  });

  it('clamps max distance to the grid interior when a plan is clipped', () => {
    const scene = sceneFromApartment(examplePlan, 256);
    const fit = scene.apartmentFit!;
    expect(fit.clipped).toBe(true);
    const maxDist = planMaxDistanceCells(examplePlan, fit);
    const interiorDiag = Math.hypot(fit.width - 2 * fit.pml, fit.height - 2 * fit.pml);
    expect(maxDist).toBeLessThanOrEqual(interiorDiag + 1);
  });
});

describe('SteadyStateTracker', () => {
  const flatGrid = (db: number, n = 20) => Array.from({ length: n }, () => db);

  it('stays propagating before minTime even when snapshots are constant', () => {
    const tracker = new SteadyStateTracker(200, 12);
    const s1 = tracker.update(50, flatGrid(-30), [-25, -35]);
    const s2 = tracker.update(150, flatGrid(-30), [-25, -35]);
    expect(s1.settled).toBe(false);
    expect(s1.phase).toBe('propagating');
    expect(s2.settled).toBe(false);
    expect(s2.progress).toBeLessThan(0.96);
  });

  it('never declares steady state on an empty/zero field', () => {
    const tracker = new SteadyStateTracker(100, 12, 0, { minWindowDt: 40 });
    const t0 = tracker.minTime + 10;
    expect(tracker.update(t0, flatGrid(-200), [-200, -200]).settled).toBe(false);
    expect(tracker.update(t0 + 50, flatGrid(-200), [-200, -200]).settled).toBe(false);
    expect(tracker.update(t0 + 100, flatGrid(-200), [-200, -200]).settled).toBe(false);
    expect(tracker.isSettled).toBe(false);
  });

  it('blocks steady state while any measurement dot has not yet received signal', () => {
    const tracker = new SteadyStateTracker(100, 12, 0, { minWindowDt: 40 });
    const t0 = tracker.minTime + 10;
    tracker.update(t0, flatGrid(-30), [-25, -200]);
    tracker.update(t0 + 50, flatGrid(-30), [-25, -200]);
    const st = tracker.update(t0 + 100, flatGrid(-30), [-25, -200]);
    expect(st.settled).toBe(false);
    expect(st.arrived).toBe(1);
    expect(st.total).toBe(2);
  });

  it('blocks steady state while far-room power is still drifting', () => {
    const tracker = new SteadyStateTracker(100, 12, 0, { minWindowDt: 40, thresholdDb: 0.5 });
    const t0 = tracker.minTime + 10;
    tracker.update(t0, flatGrid(-40), [-30, -45]);
    // Still rising by 2 dB per window
    const s1 = tracker.update(t0 + 50, flatGrid(-38), [-30, -43]);
    expect(s1.settled).toBe(false);
    expect(s1.deltaDb).toBeCloseTo(2, 4);
    const s2 = tracker.update(t0 + 100, flatGrid(-36), [-30, -41]);
    expect(s2.settled).toBe(false);
  });

  it('ignores snapshots taken closer than minWindowDt and settles after requiredPasses', () => {
    const tracker = new SteadyStateTracker(100, 12, 0, {
      minWindowDt: 40,
      thresholdDb: 0.5,
      requiredPasses: 2,
    });
    const t0 = tracker.minTime + 10;
    tracker.update(t0, flatGrid(-30), [-25, -35]);
    // Too close in simTime — should not count as a pass
    expect(tracker.update(t0 + 5, flatGrid(-30), [-25, -35]).settled).toBe(false);
    expect(tracker.update(t0 + 10, flatGrid(-30), [-25, -35]).settled).toBe(false);
    // First full window pass
    const p1 = tracker.update(t0 + 45, flatGrid(-30.1), [-25.1, -35.2]);
    expect(p1.settled).toBe(false);
    expect(p1.phase).toBe('converging');
    // Second consecutive full window pass => steady!
    const p2 = tracker.update(t0 + 90, flatGrid(-30.2), [-25.15, -35.3]);
    expect(p2.settled).toBe(true);
    expect(p2.phase).toBe('steady');
    expect(p2.progress).toBe(1);
  });

  it('resets relative to current simTime when the plan is edited', () => {
    const tracker = new SteadyStateTracker(100, 12, 0, { minWindowDt: 40, requiredPasses: 1 });
    const t0 = tracker.minTime + 10;
    tracker.update(t0, flatGrid(-30), [-25]);
    expect(tracker.update(t0 + 50, flatGrid(-30), [-25]).settled).toBe(true);

    // User moves router at simTime = 500
    tracker.reset(500);
    expect(tracker.isSettled).toBe(false);
    const rightAfter = tracker.update(520, flatGrid(-30), [-25]);
    expect(rightAfter.settled).toBe(false);
    expect(rightAfter.phase).toBe('propagating');

    const afterTransit = 500 + tracker.minTime + 10;
    tracker.update(afterTransit, flatGrid(-30), [-25]);
    expect(tracker.update(afterTransit + 50, flatGrid(-30), [-25]).settled).toBe(true);
  });

  it('tracks a real CpuSim room from propagating to steady state', () => {
    const doc: ApartmentDoc = {
      version: 1,
      frequencyGhz: 2.4,
      router: { x: 0.35, y: 0.35 },
      walls: [
        { x1: 0, y1: 0, x2: 1.0, y2: 0, material: 'drywall', thicknessM: 0.08 },
        { x1: 1.0, y1: 0, x2: 1.0, y2: 0.8, material: 'drywall', thicknessM: 0.08 },
        { x1: 1.0, y1: 0.8, x2: 0, y2: 0.8, material: 'drywall', thicknessM: 0.08 },
        { x1: 0, y1: 0.8, x2: 0, y2: 0, material: 'drywall', thicknessM: 0.08 },
      ],
      measurements: [
        { x: 0.5, y: 0.4, rssiDbm: -45 },
        { x: 0.85, y: 0.65, rssiDbm: -55 },
      ],
    };
    const scene = sceneFromApartment(doc, 160);
    const fit = scene.apartmentFit!;
    const sim = new CpuSim(fit.width, fit.height, { pml: fit.pml });
    sim.material.set(rasterize(scene));
    sim.sources = sourcesFromScene(scene);

    const keep = 0.96;
    const energy = new Float32Array(fit.width * fit.height);
    const maxDist = planMaxDistanceCells(doc, fit);
    const tracker = new SteadyStateTracker(maxDist, fit.cellsPerLambda, 0, {
      persistKeep: keep,
      minWindowDt: 30,
      thresholdDb: 0.6,
      requiredPasses: 2,
    });

    const stepWithEma = (n: number) => {
      for (let s = 0; s < n; s++) {
        sim.step(1);
        for (let i = 0; i < energy.length; i++) {
          const e = sim.ez[i];
          energy[i] = keep * energy[i] + (1 - keep) * e * e;
        }
      }
    };

    const sample = () => {
      const gridDb = samplePlanInteriorDb(energy, fit.width, fit.height, fit, doc, 6, 5);
      const radius = Math.max(1, fit.cellsPerLambda / 4);
      const dotDb = doc.measurements.map((m) => {
        const c = metreToCell(fit, m.x, m.y);
        return powerDb(diskMean(energy, fit.width, fit.height, c.x, c.y, radius));
      });
      return tracker.update(sim.time, gridDb, dotDb);
    };

    // Early: wave has barely left the router.
    stepWithEma(40);
    const early = sample();
    expect(early.settled).toBe(false);
    expect(early.phase).toBe('propagating');

    // Run until converged (bounded so the test cannot hang).
    let status = early;
    for (let batch = 0; batch < 30 && !status.settled; batch++) {
      stepWithEma(60);
      status = sample();
    }
    expect(status.settled).toBe(true);
    expect(status.arrived).toBe(2);
    expect(status.deltaDb).toBeLessThanOrEqual(0.6);
  });
});
