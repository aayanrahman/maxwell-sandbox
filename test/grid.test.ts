import { describe, expect, it } from 'vitest';
import { planMetres } from '../src/sim/constants';
import { halfToFloat } from '../src/sim/webgl2';
import { resolveGridSize } from '../src/scene';

describe('floor-plan scale', () => {
  it('keeps 12.5 cm per 16 cells on every grid the app picks', () => {
    expect(planMetres(1024)).toBeCloseTo(8, 6);
    expect(planMetres(512)).toBeCloseTo(4, 6);
    expect(planMetres(256)).toBeCloseTo(2, 6);
    expect(planMetres(16)).toBeCloseTo(0.125, 6);
  });
});

describe('grid size', () => {
  it('gives laptops 1024 on WebGPU and 512 on WebGL2', () => {
    expect(resolveGridSize('', 'webgpu', {})).toBe(1024);
    expect(resolveGridSize('', 'webgl2', {})).toBe(512);
  });

  it('shrinks phones, and shrinks WebGL2 one step further', () => {
    expect(resolveGridSize('', 'webgpu', { mobile: true })).toBe(512);
    expect(resolveGridSize('', 'webgl2', { mobile: true })).toBe(256);
    expect(resolveGridSize('', 'webgl2', { weak: true })).toBe(256);
    expect(resolveGridSize('', 'webgpu', { weak: true })).toBe(512);
  });

  it('honours ?grid= snapped to a multiple of 16', () => {
    expect(resolveGridSize('?grid=300', 'webgl2', { mobile: true })).toBe(304);
    expect(resolveGridSize('?grid=128', 'webgpu', {})).toBe(128);
    expect(resolveGridSize('?grid=64', 'webgl2', {})).toBe(512);
  });
});

describe('half float', () => {
  it('decodes the values the fallback path would read back', () => {
    expect(halfToFloat(0)).toBe(0);
    expect(halfToFloat(0x3c00)).toBe(1);
    expect(halfToFloat(0xbc00)).toBe(-1);
    expect(halfToFloat(0x4000)).toBe(2);
    expect(halfToFloat(0x3800)).toBe(0.5);
  });
});
