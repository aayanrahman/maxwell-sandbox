import { describe, expect, it } from 'vitest';
import {
  CloakCpuSim,
  makeCloakParams,
  measureCloakScatteringError,
} from '../src/demos/cloak/cloakPhysics';
import {
  evaluateFaradayProbe,
  faradaySources,
  makeFaradayConfig,
  rasterizeFaradayCage,
} from '../src/demos/faraday/faradayPhysics';
import { makeStealthConfig, StealthCpuSim } from '../src/demos/stealth/stealthPhysics';
import { CpuSim } from '../src/sim/cpu';

describe('invisibility cloak physics', () => {
  it('stays stable and reduces downstream shadow/scattering by >2x at design frequency', () => {
    const w = 176;
    const h = 176;
    const pml = 14;
    const paramsOff = makeCloakParams(w, h, { mode: 'off', pml });
    const paramsOn = makeCloakParams(w, h, { mode: 'on', pml });
    const paramsRef = { ...paramsOff, objects: [] };

    const simRef = new CloakCpuSim(paramsRef);
    const simOff = new CloakCpuSim(paramsOff);
    const simOn = new CloakCpuSim(paramsOn);

    const steps = 850;
    simRef.step(steps);
    simOff.step(steps);
    simOn.step(steps);

    let maxOn = 0;
    for (let i = 0; i < simOn.ez.length; i++) {
      expect(Number.isFinite(simOn.ez[i])).toBe(true);
      const a = Math.abs(simOn.ez[i]);
      if (a > maxOn) maxOn = a;
    }
    expect(maxOn).toBeLessThan(5);

    const errOff = measureCloakScatteringError(simOff.ez, simRef.ez, w, h, paramsOff.objects[0], pml);
    const errOn = measureCloakScatteringError(simOn.ez, simRef.ez, w, h, paramsOn.objects[0], pml);
    console.log('CLOAK:', {
      offRel: +errOff.relError.toFixed(3),
      onRel: +errOn.relError.toFixed(3),
      offShadow: +errOff.shadowRatio.toFixed(3),
      onShadow: +errOn.shadowRatio.toFixed(3),
    });
    expect(errOn.relError).toBeLessThan(errOff.relError * 0.5);
    expect(errOn.shadowRatio).toBeGreaterThan(errOff.shadowRatio + 0.25);
  });

  it('degrades when frequency is detuned away from the Drude design frequency', () => {
    const w = 160;
    const h = 160;
    const pml = 14;
    const paramsTuned = makeCloakParams(w, h, { mode: 'on', pml, detune: 1.0 });
    const paramsDetuned = makeCloakParams(w, h, { mode: 'on', pml, detune: 0.65 });
    const refTuned = new CloakCpuSim({ ...paramsTuned, objects: [] });
    const refDetuned = new CloakCpuSim({ ...paramsDetuned, objects: [] });
    const simTuned = new CloakCpuSim(paramsTuned);
    const simDetuned = new CloakCpuSim(paramsDetuned);

    const steps = 760;
    refTuned.step(steps);
    simTuned.step(steps);
    refDetuned.step(steps);
    simDetuned.step(steps);

    const errTuned = measureCloakScatteringError(simTuned.ez, refTuned.ez, w, h, paramsTuned.objects[0], pml);
    const errDetuned = measureCloakScatteringError(
      simDetuned.ez,
      refDetuned.ez,
      w,
      h,
      paramsDetuned.objects[0],
      pml,
    );
    expect(errDetuned.relError).toBeGreaterThan(errTuned.relError * 1.15);
  });
});

describe('faraday cage physics', () => {
  function runFaraday(gapRatio: number | null) {
    const w = 160;
    const h = 160;
    const pml = 14;
    const cfg = makeFaradayConfig(w, h, {
      gapRatio: gapRatio ?? 1,
      cellsPerLambda: 22,
      placement: 'outside',
      pml,
    });
    const sim = new CpuSim(w, h, { pml });
    if (gapRatio !== null) {
      sim.material.set(rasterizeFaradayCage(cfg));
    }
    sim.sources = faradaySources(cfg);

    // Warm up into steady state, then average Ez^2 over 3 full periods.
    sim.step(380);
    const energy = new Float32Array(w * h);
    const avgSteps = 132;
    for (let s = 0; s < avgSteps; s++) {
      sim.step(1);
      for (let i = 0; i < energy.length; i++) {
        energy[i] += sim.ez[i] * sim.ez[i];
      }
    }
    for (let i = 0; i < energy.length; i++) energy[i] /= avgSteps;
    return evaluateFaradayProbe(energy, cfg);
  }

  it('calibrates free-space probe close to 0 dB and drops transmission monotonically as gap shrinks', () => {
    const free = runFaraday(null);
    const wide = runFaraday(1.2);
    const mid = runFaraday(0.5);
    const tight = runFaraday(0.15);
    const solid = runFaraday(0.0);

    console.log('FARADAY:', {
      freeDb: +free.transmissionDb.toFixed(1),
      wideDb: +wide.transmissionDb.toFixed(1),
      midDb: +mid.transmissionDb.toFixed(1),
      tightDb: +tight.transmissionDb.toFixed(1),
      solidDb: +solid.transmissionDb.toFixed(1),
    });

    // Free-space analytical reference should match within 2.5 dB
    expect(Math.abs(free.transmissionDb)).toBeLessThan(2.5);
    expect(free.signalBars).toBe(5);

    // Monotonic shielding trend as gaps shrink below wavelength
    expect(wide.transmissionDb).toBeGreaterThan(mid.transmissionDb);
    expect(mid.transmissionDb).toBeGreaterThan(tight.transmissionDb);
    expect(tight.transmissionDb).toBeLessThan(-18);
    expect(solid.transmissionDb).toBeLessThan(-45);
    expect(tight.signalBars).toBeLessThanOrEqual(2);
    expect(solid.signalBars).toBe(0);
  });
});

describe('stealth jet vs cow RCS physics', () => {
  it('cancels the incident wave in the TF/SF scattered-field region to <1e-5 in empty air', () => {
    const cfg = makeStealthConfig(160, 160, { target: 'stealth', pml: 14 });
    const empty = new StealthCpuSim(cfg, false);
    empty.step(380);
    const summary = empty.ring.summarize(empty.inc.incidentEnergy);
    expect(summary.incidentEnergy).toBeGreaterThan(1);
    expect(summary.totalScattered).toBeLessThan(1e-8);
    expect(summary.peakBistaticLambda).toBeLessThan(1e-5);
  });

  it('gives the nose-on faceted stealth jet much lower monostatic backscatter than the cow', () => {
    const w = 192;
    const h = 192;
    const pml = 16;
    const jetCfg = makeStealthConfig(w, h, { target: 'stealth', yawDeg: 0, pml });
    const cowCfg = makeStealthConfig(w, h, { target: 'cow', yawDeg: 0, pml });

    const jetSim = new StealthCpuSim(jetCfg);
    const cowSim = new StealthCpuSim(cowCfg);

    const steps = 620;
    jetSim.step(steps);
    cowSim.step(steps);

    const jetRcs = jetSim.ring.summarize(jetSim.inc.incidentEnergy);
    const cowRcs = cowSim.ring.summarize(cowSim.inc.incidentEnergy);
    const ratio = cowRcs.monostaticLambda / Math.max(jetRcs.monostaticLambda, 1e-6);
    const diffDb = cowRcs.monostaticDbLambda - jetRcs.monostaticDbLambda;

    console.log('STEALTH vs COW:', {
      jetMono: +jetRcs.monostaticLambda.toFixed(4),
      cowMono: +cowRcs.monostaticLambda.toFixed(4),
      jetDb: +jetRcs.monostaticDbLambda.toFixed(1),
      cowDb: +cowRcs.monostaticDbLambda.toFixed(1),
      ratio: +ratio.toFixed(1),
      diffDb: +diffDb.toFixed(1),
      jetPeakSideDeg: +jetRcs.peakSideAngleDeg.toFixed(0),
    });

    expect(cowRcs.monostaticLambda).toBeGreaterThan(jetRcs.monostaticLambda * 2.5);
    expect(diffDb).toBeGreaterThan(4);

    // CPML energy sanity: after stepping another 350 steps, residual field energy should decay cleanly
    let energyMid = 0;
    for (let i = 0; i < cowSim.ez.length; i++) energyMid += cowSim.ez[i] * cowSim.ez[i];
    cowSim.step(350);
    let energyLate = 0;
    for (let i = 0; i < cowSim.ez.length; i++) energyLate += cowSim.ez[i] * cowSim.ez[i];
    expect(energyLate).toBeLessThan(Math.max(energyMid * 0.2, 1e-4));
  });
});
