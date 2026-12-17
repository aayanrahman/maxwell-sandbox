import { describe, expect, it } from 'vitest';
import { buildBeamScene } from '../src/demos/beam/math';
import { analyzeCell } from '../src/lecture/equations';
import { decodeShareUrl, encodeShareUrl } from '../src/lecture/urlState';
import { presetDoubleSlit } from '../src/scene';
import { CONCRETE, MAT_AIR, MAT_DIELECTRIC, MAT_PEC, packMaterial } from '../src/sim/constants';
import type { SourceSpec } from '../src/sim/types';

describe('lecture mode equation analyzer', () => {
  const noSources: SourceSpec[] = [];

  it('highlights curl of H in lossless air with magnetic curl', () => {
    const res = analyzeCell(
      50,
      50,
      { ez: 0.1, hx: 0.0, hy: 0.4, hxPrev: 0.0, hyPrev: 0.0, material: packMaterial(MAT_AIR) },
      noSources,
      10,
    );
    expect(res.dominant).toBe('curl');
    expect(res.curlTerm).toBeGreaterThan(0.1);
    expect(res.lossTerm).toBe(0);
    expect(res.sourceTerm).toBe(0);
  });

  it('highlights conductivity loss inside a lossy wall when curl is small', () => {
    const wall = packMaterial(MAT_DIELECTRIC, CONCRETE.epsR, CONCRETE.sigma);
    const res = analyzeCell(
      50,
      50,
      { ez: 0.8, hx: 0.01, hy: 0.01, hxPrev: 0.01, hyPrev: 0.01, material: wall },
      noSources,
      10,
    );
    expect(res.dominant).toBe('loss');
    expect(Math.abs(res.lossTerm)).toBeGreaterThan(0);
  });

  it('highlights source injection at an active source cell', () => {
    const src: SourceSpec = {
      id: 1,
      kind: 0,
      x: 50,
      y: 50,
      x2: 50,
      y2: 50,
      amplitude: 0.6,
      omega: Math.PI / 10,
      phase: 0,
      t0: 0,
      tau: 1,
    };
    // sin(omega * 5) = sin(pi/2) = 1.0
    const res = analyzeCell(
      50,
      50,
      { ez: 0.02, hx: 0, hy: 0.01, hxPrev: 0, hyPrev: 0, material: packMaterial(MAT_AIR) },
      [src],
      5,
    );
    expect(res.dominant).toBe('source');
    expect(res.sourceTerm).toBeCloseTo(0.6, 5);
  });

  it('highlights PEC boundary condition inside metal', () => {
    const res = analyzeCell(
      50,
      50,
      { ez: 0, hx: 0.2, hy: -0.2, hxPrev: 0, hyPrev: 0, material: packMaterial(MAT_PEC) },
      noSources,
      10,
    );
    expect(res.dominant).toBe('pec');
    expect(res.matName).toBe('PEC');
  });
});

describe('shareable URL state round-trip', () => {
  it('round-trips a beam steering scene with elements, spacing, angle, and view mode', async () => {
    const scene = buildBeamScene(512, 512, {
      elements: 16,
      spacingLambda: 1.1,
      steerDeg: -32,
      autoSweep: false,
      reflector: true,
    });
    scene.params.view = 'poynting';

    const { href } = await encodeShareUrl('https://maxwell-sandbox-five.vercel.app/?capture=1&selftest=1', scene, {
      lecture: false,
    });
    const url = new URL(href);
    expect(url.searchParams.get('demo')).toBe('beam');
    expect(url.searchParams.has('capture')).toBe(false);
    expect(url.searchParams.has('selftest')).toBe(false);
    expect(url.hash.startsWith('#s=')).toBe(true);

    const decoded = await decodeShareUrl(href);
    expect(decoded.lecture).toBe(false);
    expect(decoded.scene.params.preset).toBe('beam');
    expect(decoded.scene.params.view).toBe('poynting');
    expect(decoded.scene.params.steerDeg).toBe(-32);
    expect(decoded.scene.params.beam?.elements).toBe(16);
    expect(decoded.scene.params.beam?.spacingLambda).toBe(1.1);
    expect(decoded.scene.params.beam?.autoSweep).toBe(false);
    expect(decoded.scene.sources.length).toBe(16);
  });

  it('round-trips a lecture mode scene with walls, materials, |H| view, speed, and probes', async () => {
    const scene = presetDoubleSlit(256, 256);
    scene.params.view = 'h';
    scene.params.lecture = {
      speed: 0.25,
      probes: [
        { x: 140, y: 120 },
        { x: 190, y: 145 },
      ],
    };

    const { href } = await encodeShareUrl('https://maxwell-sandbox-five.vercel.app/', scene, {
      lecture: true,
    });
    const url = new URL(href);
    expect(url.searchParams.get('lecture')).toBe('1');

    const decoded = await decodeShareUrl(href);
    expect(decoded.lecture).toBe(true);
    expect(decoded.scene.params.preset).toBe('double-slit');
    expect(decoded.scene.params.view).toBe('h');
    expect(decoded.scene.params.lecture?.speed).toBe(0.25);
    expect(decoded.scene.params.lecture?.probes).toEqual([
      { x: 140, y: 120 },
      { x: 190, y: 145 },
    ]);
    expect(decoded.scene.shapes.length).toBe(scene.shapes.length);
    expect(decoded.scene.sources.length).toBe(scene.sources.length);
  });
});
