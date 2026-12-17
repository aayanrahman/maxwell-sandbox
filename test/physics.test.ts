import { describe, expect, it } from 'vitest';
import { decodeScene, encodeScene } from '../src/codec';
import { glyphRows } from '../src/glyph';
import { energyExposure, ezExposure } from '../src/metrics';
import { pmlFor, presetDoubleSlit, presetText, presetWifi, rasterize, sourcesFromScene } from '../src/scene';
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
    const highLoss = packMaterial(MAT_DIELECTRIC, 4, 0.8);
    expect(highLoss).toBeGreaterThanOrEqual(0);
    const arr = new Uint32Array([highLoss]);
    expect(arr[0]).toBe(highLoss);
    expect(unpackMaterial(highLoss).sigma).toBeCloseTo(0.8, 2);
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

  it('round-trips a typed name through the share hash', async () => {
    const scene = presetText(256, 256, 'Ada Lovelace!');
    expect(scene.params.text).toBe('ada lovelace');
    expect(scene.params.preset).toBe('text');
    const payload = await encodeScene(scene);
    const back = await decodeScene(payload);
    expect(back.params.text).toBe('ada lovelace');
    expect(back.params.preset).toBe('text');
    expect(rasterize(back)).toEqual(rasterize(scene));

    const spaced = presetText(256, 256, 'max well');
    const spacedBack = await decodeScene(await encodeScene(spaced));
    expect(spacedBack.params.text).toBe('max well');
    expect(rasterize(spacedBack)).toEqual(rasterize(spaced));
  });
});

describe('type to diffract', () => {
  it('draws the name as metal letters under a plane wave', () => {
    const scene = presetText(256, 256, 'io');
    expect(scene.shapes.length).toBeGreaterThan(0);
    expect(scene.shapes.every((s) => s.material === 'pec')).toBe(true);
    expect(scene.sources[0].kind).toBe('line');
    expect(scene.sources[0].y).toBe(scene.sources[0].y2);
    const top = Math.min(...scene.shapes.map((s) => s.y));
    expect(scene.sources[0].y).toBeLessThan(top);
    expect(scene.params.text).toBe('io');

    const mat = rasterize(scene);
    const pec = packMaterial(MAT_PEC);
    let pecCount = 0;
    for (const v of mat) if (v === pec) pecCount++;
    expect(pecCount).toBeGreaterThan(20);
    expect(mat[0]).toBe(0);

    const a = rasterize(presetText(256, 256, 'a'));
    const b = rasterize(presetText(256, 256, 'b'));
    expect(a.some((v, i) => v !== b[i])).toBe(true);
    expect(presetText(128, 128).params.text).toBe('maxwell');
    expect(presetText(128, 128, '!!!').params.text).toBe('maxwell');
    expect(presetText(128, 128, '', true).params.text).toBe('');
    expect(presetText(128, 128, '', true).shapes).toEqual([]);
  });

  it('keeps the counter of o open so the letter is a ring', () => {
    const o = glyphRows('o');
    expect(o).toBeTruthy();
    expect(o![0][2]).toBe('#');
    expect(o![3][2]).toBe('.');
    expect(o![3][0]).toBe('#');
  });

  it('scatters the plane wave off a letter', () => {
    const w = 96;
    const h = 96;
    const run = (raw: string, allowEmpty = false) => {
      const scene = presetText(w, h, raw, allowEmpty);
      const sim = new CpuSim(w, h, { pml: pmlFor(w) });
      sim.material.set(rasterize(scene));
      sim.sources = sourcesFromScene(scene);
      sim.step(220);
      return { scene, ez: sim.ez };
    };
    const letter = run('i');
    const bare = run('', true);
    const bottom = Math.max(...letter.scene.shapes.map((s) => s.y + (s.h ?? 0)));
    const y0 = Math.ceil(bottom + 2);
    const pml = pmlFor(w);
    let diff = 0;
    let incident = 0;
    for (let y = y0; y < h - pml; y++) {
      for (let x = pml; x < w - pml; x++) {
        const d = letter.ez[y * w + x] - bare.ez[y * w + x];
        diff += d * d;
        incident += bare.ez[y * w + x] ** 2;
      }
    }
    expect(incident).toBeGreaterThan(1e-3);
    expect(diff).toBeGreaterThan(incident * 0.02);
  });
});

describe('time reversal', () => {
  it('puts a lossless run back on the earlier fields', () => {
    const w = 192;
    const h = 96;
    const sim = new CpuSim(w, h, { pml: 8 });
    const pec = packMaterial(MAT_PEC);
    const glass = packMaterial(MAT_DIELECTRIC, 4, 0);
    for (let j = 36; j < 60; j++) {
      for (let i = 64; i < 74; i++) sim.material[sim.idx(i, j)] = glass;
      for (let i = 78; i < 86; i++) sim.material[sim.idx(i, j)] = pec;
    }
    sim.sources = [
      { id: 1, kind: 0, x: 52, y: 48, x2: 52, y2: 48, amplitude: 0.4, omega: 0.25, phase: 0.3, t0: 0, tau: 6 },
      { id: 2, kind: 1, x: 56, y: 42, x2: 56, y2: 42, amplitude: 1, omega: 0, phase: 0, t0: 8, tau: 4 },
      { id: 3, kind: 2, x: 48, y: 40, x2: 48, y2: 56, amplitude: 0.03, omega: 0.2, phase: 0.1, t0: 0, tau: 4 },
    ];
    sim.step(24);
    const ez = Float32Array.from(sim.ez);
    const hx = Float32Array.from(sim.hx);
    const hy = Float32Array.from(sim.hy);
    const psiE = Float32Array.from(sim.psiE);
    const psiH = Float32Array.from(sim.psiH);
    const t = sim.time;
    expect(ez.some((v) => Math.abs(v) > 0.02)).toBe(true);
    sim.step(16);
    sim.stepBackward(16);
    expect(sim.time).toBeCloseTo(t, 6);
    let err = 0;
    for (let i = 0; i < ez.length; i++) {
      err = Math.max(err, Math.abs(sim.ez[i] - ez[i]), Math.abs(sim.hx[i] - hx[i]), Math.abs(sim.hy[i] - hy[i]));
    }
    expect(err).toBeLessThan(2e-4);
    // ψ inside the CPML is not reversed. The lossless interior must match.
    const pml = 8;
    let psiErr = 0;
    for (let j = pml; j < h - pml; j++) {
      for (let i = pml; i < w - pml; i++) {
        const id = (j * w + i) * 2;
        psiErr = Math.max(
          psiErr,
          Math.abs(sim.psiE[id] - psiE[id]),
          Math.abs(sim.psiE[id + 1] - psiE[id + 1]),
          Math.abs(sim.psiH[id] - psiH[id]),
          Math.abs(sim.psiH[id + 1] - psiH[id + 1]),
        );
      }
    }
    expect(psiErr).toBeLessThan(1e-10);
  });

  it('stays at t = 0 when rewound from the start', () => {
    const sim = new CpuSim(32, 32, { pml: 6 });
    sim.stepBackward(4);
    expect(sim.time).toBe(0);
    expect(sim.ez.every((v) => v === 0)).toBe(true);
  });

  it('remains bounded without NaN/Inf when rewinding through lossy walls', () => {
    const sim = new CpuSim(128, 128, { pml: 16 });
    const concrete = packMaterial(MAT_DIELECTRIC, 5.5, 0.25);
    for (let j = 40; j < 88; j++) {
      for (let i = 56; i < 68; i++) sim.material[sim.idx(i, j)] = concrete;
    }
    sim.sources = [
      { id: 1, kind: 0, x: 42, y: 64, x2: 42, y2: 64, amplitude: 0.5, omega: 0.22, phase: 0, t0: 0, tau: 6 },
    ];
    sim.step(600);
    let forwardPeak = 0;
    for (let i = 0; i < sim.ez.length; i++) forwardPeak = Math.max(forwardPeak, Math.abs(sim.ez[i]));
    expect(forwardPeak).toBeGreaterThan(0.05);

    sim.stepBackward(600);
    let backwardPeak = 0;
    for (let i = 0; i < sim.ez.length; i++) {
      const v = sim.ez[i];
      expect(Number.isFinite(v)).toBe(true);
      backwardPeak = Math.max(backwardPeak, Math.abs(v));
    }
    expect(backwardPeak).toBeLessThan(forwardPeak * 2);
  });
});

describe('exposure metrics', () => {
  it('computes finite exposure windows on large grids', () => {
    const w = 128;
    const h = 128;
    const ez = new Float32Array(w * h);
    const energy = new Float32Array(w * h);
    for (let i = 0; i < ez.length; i++) {
      const v = Math.sin(i * 0.13) * 0.4;
      ez[i] = v;
      energy[i] = v * v;
    }
    const gEz = ezExposure(ez, w, h, 16);
    const win = energyExposure(energy, w, h, 16);
    expect(Number.isFinite(gEz)).toBe(true);
    expect(gEz).toBeGreaterThan(0.35);
    expect(gEz).toBeLessThanOrEqual(0.41);
    expect(Number.isFinite(win.lo)).toBe(true);
    expect(Number.isFinite(win.hi)).toBe(true);
    expect(win.hi).toBeGreaterThan(win.lo);
  });
});
