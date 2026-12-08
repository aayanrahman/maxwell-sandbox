import { base64urlEncode } from './codec';
import { CONCRETE, DRYWALL } from './sim/constants';
import { materialWord, type Shape } from './scene';

export type WallKind = 'drywall' | 'concrete';

const SPEC = { drywall: DRYWALL, concrete: CONCRETE };

/**
 * Dark pixels become walls of the chosen preset. The image is scaled to cover
 * the grid (the plan fills the apartment, it is not letterboxed).
 * Luminance under 0.45 is a wall. That catches black ink and most pencil lines.
 */
export async function rasterizePlanImage(
  file: Blob,
  width: number,
  height: number,
  kind: WallKind,
): Promise<Uint32Array> {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('no 2d context');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  const scale = Math.max(width / bitmap.width, height / bitmap.height);
  const dw = bitmap.width * scale;
  const dh = bitmap.height * scale;
  ctx.drawImage(bitmap, (width - dw) / 2, (height - dh) / 2, dw, dh);
  bitmap.close?.();
  const data = ctx.getImageData(0, 0, width, height).data;
  const spec = SPEC[kind];
  const wall = materialWord('dielectric', spec.epsR, spec.sigma);
  const air = materialWord('air');
  const words = new Uint32Array(width * height);
  for (let i = 0; i < words.length; i++) {
    const o = i * 4;
    const lum = (data[o] + data[o + 1] + data[o + 2]) / (3 * 255);
    words[i] = lum < 0.45 ? wall : air;
  }
  return words;
}

/** Bitset of non-air cells, so an uploaded plan survives Copy link. */
export function maskFromMaterials(words: Uint32Array, kind: WallKind): Shape {
  const spec = SPEC[kind];
  const bits = new Uint8Array(Math.ceil(words.length / 8));
  for (let i = 0; i < words.length; i++) {
    if ((words[i] & 0xff) !== 0) bits[i >> 3] |= 1 << (i & 7);
  }
  return {
    kind: 'mask',
    material: 'dielectric',
    epsR: spec.epsR,
    sigma: spec.sigma,
    x: 0,
    y: 0,
    bits: base64urlEncode(bits),
  };
}
