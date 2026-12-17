/**
 * Field colors. Inferno and turbo are perceptual sequential maps.
 * Coolwarm is diverging, for the signed Ez view.
 * The same stops feed the overlay dots and the WGSL/GLSL shaders.
 */

import { FIELD_COLORMAPS } from './ui-kit/colormaps';

export type Rgb = [number, number, number];

/** Matplotlib inferno, sampled. Dark at 0, yellow-white at 1. */
export const INFERNO: readonly Rgb[] = [
  [0.001462, 0.000466, 0.013866],
  [0.046904, 0.023756, 0.150488],
  [0.160623, 0.044002, 0.329648],
  [0.316624, 0.071013, 0.425377],
  [0.47912, 0.090301, 0.423756],
  [0.641509, 0.112268, 0.365134],
  [0.796193, 0.15614, 0.258052],
  [0.917839, 0.234337, 0.118739],
  [0.984011, 0.370643, 0.017366],
  [0.987622, 0.537842, 0.060888],
  [0.964394, 0.724599, 0.174575],
  [0.988362, 0.998364, 0.644924],
];

/**
 * Dark-lab diverging colormap from ui-kit (`lab`):
 * Deep ice cyan (-) -> midnight obsidian (0) -> warm incandescent amber (+).
 * Zero-field regions blend into `#05070c` lab surfaces instead of light cream.
 */
const LAB_STOPS = FIELD_COLORMAPS.find((c) => c.id === 'lab')!.stops;
export const COOLWARM: readonly Rgb[] = LAB_STOPS.map(([r, g, b]) => [r, g, b]);

/**
 * Google turbo polynomial (Mikhailov, 2019).
 * https://research.google/blog/turbo-an-improved-rainbow-colormap-for-visualization/
 * Coefficients are degree 0..5 for R, G, B.
 */
const TURBO: readonly (readonly number[])[] = [
  [0.13572138, 4.6153926, -42.66032258, 132.13108234, -152.94239396, 59.28637943],
  [0.09140261, 2.19418839, 4.84296658, -14.18503333, 4.27729857, 2.82956604],
  [0.1066733, 12.64194608, -60.58204836, 110.36276771, -89.90310912, 27.34824973],
];

export function sampleRamp(stops: readonly Rgb[], t: number): Rgb {
  const x = clamp01(t) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  const a = stops[i];
  const b = stops[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

export function turbo(t: number): Rgb {
  const x = clamp01(t);
  const p = [1, x, x * x, x * x * x, x * x * x * x, x * x * x * x * x];
  const out: Rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    let s = 0;
    const row = TURBO[c];
    for (let k = 0; k < 6; k++) s += row[k] * p[k];
    out[c] = clamp01(s);
  }
  return out;
}

export type CmapName = 'inferno' | 'turbo' | 'coolwarm';

export function colormap(name: CmapName, t: number): Rgb {
  if (name === 'turbo') return turbo(t);
  if (name === 'coolwarm') return sampleRamp(COOLWARM, t);
  return sampleRamp(INFERNO, t);
}

export function rgbCss(rgb: Rgb): string {
  const c = (v: number) => Math.round(clamp01(v) * 255);
  return `rgb(${c(rgb[0])} ${c(rgb[1])} ${c(rgb[2])})`;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function glslRamp(name: string, stops: readonly Rgb[]): string {
  const lines: string[] = [`float x = clamp(t, 0.0, 1.0) * ${stops.length - 1}.0;`, 'vec3 c;'];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = vec3(stops[i]);
    const b = vec3(stops[i + 1]);
    const head = i === 0 ? 'if' : 'else if';
    lines.push(`  ${head} (x < ${i + 1}.0) c = mix(${a}, ${b}, x - ${i}.0);`);
  }
  const last = stops.length - 2;
  lines.push(`  else c = ${vec3(stops[last + 1])};`);
  return `vec3 ${name}(float t) {\n  ${lines.join('\n  ')}\n  return c;\n}`;
}

function vec3(rgb: Rgb): string {
  return `vec3f(${rgb[0].toFixed(5)}, ${rgb[1].toFixed(5)}, ${rgb[2].toFixed(5)})`.replaceAll('vec3f', 'vec3');
}

function wgslVec3(rgb: Rgb): string {
  return `vec3f(${rgb[0].toFixed(5)}, ${rgb[1].toFixed(5)}, ${rgb[2].toFixed(5)})`;
}

function wgslRampFixed(name: string, stops: readonly Rgb[]): string {
  const lines: string[] = [`let x = clamp(t, 0.0, 1.0) * ${stops.length - 1}.0;`, 'var c: vec3f;'];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = wgslVec3(stops[i]);
    const b = wgslVec3(stops[i + 1]);
    const head = i === 0 ? 'if' : 'else if';
    lines.push(`  ${head} (x < ${i + 1}.0) { c = mix(${a}, ${b}, x - ${i}.0); }`);
  }
  lines.push(`  else { c = ${wgslVec3(stops[stops.length - 1])}; }`);
  return `fn ${name}(t: f32) -> vec3f {\n  ${lines.join('\n  ')}\n  return c;\n}`;
}

const TURBO_GLSL = `vec3 cmapTurbo(float t) {
  float x = clamp(t, 0.0, 1.0);
  vec4 v4 = vec4(1.0, x, x * x, x * x * x);
  vec2 v2 = v4.zw * v4.z;
  vec3 c = vec3(
    dot(v4, vec4(0.13572138, 4.61539260, -42.66032258, 132.13108234)) + dot(v2, vec2(-152.94239396, 59.28637943)),
    dot(v4, vec4(0.09140261, 2.19418839, 4.84296658, -14.18503333)) + dot(v2, vec2(4.27729857, 2.82956604)),
    dot(v4, vec4(0.10667330, 12.64194608, -60.58204836, 110.36276771)) + dot(v2, vec2(-89.90310912, 27.34824973))
  );
  return clamp(c, 0.0, 1.0);
}`;

const TURBO_WGSL = `fn cmap_turbo(t: f32) -> vec3f {
  let x = clamp(t, 0.0, 1.0);
  let v4 = vec4f(1.0, x, x * x, x * x * x);
  let v2 = v4.zw * v4.z;
  let c = vec3f(
    dot(v4, vec4f(0.13572138, 4.61539260, -42.66032258, 132.13108234)) + dot(v2, vec2f(-152.94239396, 59.28637943)),
    dot(v4, vec4f(0.09140261, 2.19418839, 4.84296658, -14.18503333)) + dot(v2, vec2f(4.27729857, 2.82956604)),
    dot(v4, vec4f(0.10667330, 12.64194608, -60.58204836, 110.36276771)) + dot(v2, vec2f(-89.90310912, 27.34824973))
  );
  return clamp(c, vec3f(0.0), vec3f(1.0));
}`;

export const GLSL_CMAP = `${glslRamp('cmapInferno', INFERNO)}\n${TURBO_GLSL}\n${glslRamp('cmapCoolwarm', COOLWARM)}\n`;

export const WGSL_CMAP = `${wgslRampFixed('cmap_inferno', INFERNO)}\n${TURBO_WGSL}\n${wgslRampFixed('cmap_coolwarm', COOLWARM)}\n`;
