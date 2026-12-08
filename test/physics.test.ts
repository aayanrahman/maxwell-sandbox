import { describe, expect, it } from 'vitest';
import { decodeScene, encodeScene } from '../src/codec';
import { presetDoubleSlit, presetWifi, rasterize } from '../src/scene';
import { CpuSim, measureDielectricSpeed, measurePulseSpeed, measureReflection } from '../src/sim/cpu';
import {
  COURANT,
  DT,
  MAT_DIELECTRIC,
  MAT_PEC,
  caCb,
  packMaterial,
  unpackMaterial,
} from '../src/sim/constants';
import { pmlNode, pmlProfile } from '../src/sim/pml';

describe('units', () => {
  it('locks the Courant number at 0.5, under the 2D limit', () => {
    expect(COURANT).toBe(0.5);
    expect(COURANT).toBeLessThan(1 / Math.sqrt(2));
    expect(DT).toBeCloseTo(0.5, 12);
  });

  it('packs εr and forces PEC coefficients to zero', () => {
    const word = packMaterial(MAT_DIELECTRIC, 4);
    expect(unpackMaterial(word).epsR).toBe(4);
    expect(caCb(word)).toEqual({ ca: 1, cb: 0.125 });
    const lossy = caCb(packMaterial(MAT_DIELECTRIC, 4, 0.2));
    expect(lossy.ca).toBeLessThan(1);
    expect(lossy.cb).toBeLessThan(0.125);
    expect(caCb(packMaterial(MAT_PEC)).cb).toBe(0);
    expect(caCb(0)).toEqual({ ca: 1, cb: DT });
  });

  it('is the identity PML outside the layer and absorbing inside', () => {
    expect(pmlProfile(0, 24)).toEqual({ a: 0, b: 1, invK: 1 });
    const edge = pmlProfile(24, 24);
    expect(edge.invK).toBeLessThan(0.2);
    expect(edge.b).toBeLessThan(1);
    expect(edge.a).toBeLessThan(0);
  });
});

describe('leapfrog', () => {
  it('matches the Yee stencil on a single interior Ez sample', () => {
    const sim = new CpuSim(48, 48, { pml: 6 });
    const db = DT;
    sim.ez[sim.idx(24, 24)] = 1;
    sim.stepH();
    expect(sim.hy[sim.idx(23, 24)]).toBeCloseTo(db, 5);
    expect(sim.hy[sim.idx(24, 24)]).toBeCloseTo(-db, 5);
    expect(sim.hx[sim.idx(24, 23)]).toBeCloseTo(-db, 5);
    expect(sim.hx[sim.idx(24, 24)]).toBeCloseTo(db, 5);
    const mid = pmlNode(sim.pml, 0, 24);
    expect(mid.invK).toBe(1);
    expect(mid.a).toBe(0);
  });

  it('holds Ez at zero inside PEC', () => {
    const sim = new CpuSim(40, 40, { pml: 6 });
    const id = sim.idx(20, 20);
    sim.material[id] = packMaterial(MAT_PEC);
    sim.ez[id] = 4;
    sim.hy[id] = 1;
    sim.hy[sim.idx(19, 20)] = -1;
    sim.stepE();
    expect(sim.ez[id]).toBe(0);
  });

  it('propagates a planar pulse at c within 2%', () => {
    const speed = measurePulseSpeed();
    expect(speed.x2).toBeGreaterThan(speed.x1);
    expect(speed.error).toBeLessThan(0.02);
  });

  it('slows a planar pulse by about sqrt(εr) inside glass', () => {
    const measured = measureDielectricSpeed(4);
    expect(measured.speed).toBeGreaterThan(0.35);
    expect(measured.speed).toBeLessThan(0.65);
    expect(measured.error).toBeLessThan(0.02);
  });

  it('reflects less than 1% of a normal-incidence pulse off the CPML', () => {
    const reflection = measureReflection();
    expect(reflection.incident).toBeGreaterThan(0.1);
    expect(reflection.ratio).toBeLessThan(0.01);
  });
});

describe('scene codec', () => {
  it('round-trips a preset through deflate and base64url', async () => {
    const scene = presetDoubleSlit(128, 128);
    const payload = await encodeScene(scene);
    expect(payload).not.toMatch(/[+/=]/);
    const back = await decodeScene(payload);
    expect(back.grid).toEqual(scene.grid);
    expect(back.sources).toEqual(scene.sources);
    expect(back.shapes.length).toBe(scene.shapes.length);
    expect(back.params.preset).toBe('double-slit');
    const mat = rasterize(back);
    const pec = packMaterial(MAT_PEC);
    const glass = packMaterial(MAT_DIELECTRIC, 4);
    expect(mat.includes(pec)).toBe(true);
    expect(mat.includes(glass)).toBe(true);
    expect(mat.includes(0)).toBe(true);
  });

  it('round-trips the wi-fi plan, including lossy walls', async () => {
    const scene = presetWifi(256, 256);
    const back = await decodeScene(await encodeScene(scene));
    expect(back.params.preset).toBe('wifi');
    expect(back.params.view).toBe('energy');
    expect(back.params.cellsPerLambda).toBe(scene.params.cellsPerLambda);
    expect(back.shapes.map((s) => s.sigma)).toEqual(scene.shapes.map((s) => s.sigma));
    expect(back.sources).toEqual(scene.sources);
    const mat = rasterize(back);
    expect(mat.some((w) => (w >> 24) > 0)).toBe(true);
  });
});
