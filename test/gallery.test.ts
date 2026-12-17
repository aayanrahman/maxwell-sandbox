import { describe, expect, it } from 'vitest';
import { buildMiniScene, stepMiniScene } from '../src/demos/preview';
import { findDemoById, listDemos, registerDemo, resolveRoute } from '../src/demos/registry';
import { FIELD_COLORMAPS, colormapGradientCss, getColormapLut, sampleColormap } from '../src/ui-kit/colormaps';

describe('demos registry & routing', () => {
  it('routes / to the home gallery', () => {
    expect(resolveRoute('', '')).toEqual({ kind: 'gallery' });
  });

  it('registers all required deep links', () => {
    const hrefs = new Set(listDemos().map((d) => d.href));
    for (const required of [
      '?demo=cloak',
      '?demo=faraday',
      '?demo=stealth',
      '?demo=microwave',
      '?demo=beam',
      '?mode=studio',
      '?mode=cow',
      '?preset=wifi',
      '?preset=double-slit',
    ]) {
      expect(hrefs.has(required), `missing tile for ${required}`).toBe(true);
    }
  });

  it('resolves unmerged demo deep links to coming-soon and live routes to demo', () => {
    expect(resolveRoute('?demo=cloak').kind).toBe('demo');
    expect(resolveRoute('?demo=faraday').kind).toBe('demo');
    expect(resolveRoute('?demo=stealth').kind).toBe('demo');
    expect(resolveRoute('?demo=microwave').kind).toBe('demo');
    expect(resolveRoute('?mode=studio').kind).toBe('demo');
    expect(resolveRoute('?mode=cow').kind).toBe('demo');
    expect(resolveRoute('?mode=grapes').kind).toBe('demo');
    expect(resolveRoute('?mode=cow5g').kind).toBe('demo');
    expect(resolveRoute('?demo=unknown-future').kind).toBe('coming-soon');

    const beam = resolveRoute('?demo=beam');
    expect(beam.kind).toBe('demo');
    if (beam.kind === 'demo') expect(beam.preset).toBe('beam');

    const lecture = resolveRoute('?lecture=1');
    expect(lecture.kind).toBe('demo');

    const wifi = resolveRoute('?preset=wifi');
    expect(wifi.kind).toBe('demo');
    if (wifi.kind === 'demo') expect(wifi.preset).toBe('wifi');

    const sandbox = resolveRoute('?mode=sandbox');
    expect(sandbox.kind).toBe('demo');

    const sharedHash = resolveRoute('', '#s=abc123');
    expect(sharedHash.kind).toBe('demo');
  });

  it('allows other features to register or upgrade demos dynamically', () => {
    const before = findDemoById('cloak')!;
    registerDemo({ ...before, status: 'coming-soon' });
    expect(resolveRoute('?demo=cloak').kind).toBe('coming-soon');
    registerDemo({ ...before, status: 'live', preset: 'double-slit' });
    expect(resolveRoute('?demo=cloak').kind).toBe('demo');
    // Restore default state
    registerDemo(before);
    expect(resolveRoute('?demo=cloak').kind).toBe('demo');
  });
});

describe('ui-kit perceptual colormaps', () => {
  it('builds 256-entry RGBA LUTs and valid CSS gradients for every colormap', () => {
    for (const cmap of FIELD_COLORMAPS) {
      const lut = getColormapLut(cmap.id);
      expect(lut.length).toBe(256 * 4);
      expect(lut[3]).toBe(255);
      expect(lut[255 * 4 + 3]).toBe(255);
      const css = colormapGradientCss(cmap.id);
      expect(css.startsWith('linear-gradient(90deg,')).toBe(true);
      const mid = sampleColormap(cmap.id, 0.5);
      expect(mid.every((v) => v >= 0 && v <= 1)).toBe(true);
    }
  });
});

describe('mini-FDTD gallery previews', () => {
  it('produces non-zero real FDTD waves across all preview kinds', () => {
    for (const demo of listDemos()) {
      const scene = buildMiniScene(demo.preview, 48, 32);
      stepMiniScene(scene, 14, 1);
      let maxAbs = 0;
      for (let i = 0; i < scene.sim.ez.length; i++) {
        const a = Math.abs(scene.sim.ez[i]);
        if (a > maxAbs) maxAbs = a;
      }
      expect(maxAbs, `preview ${demo.preview} had zero field`).toBeGreaterThan(1e-4);
    }
  });
});
