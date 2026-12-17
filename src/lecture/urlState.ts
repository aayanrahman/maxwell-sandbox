import { decodeScene, encodeScene } from '../codec';
import type { Scene } from '../scene';

export interface ShareUrlOptions {
  lecture?: boolean;
}

export interface DecodedShareUrl {
  scene: Scene;
  lecture: boolean;
}

/**
 * Encode the full scene setup (sources, walls, materials, view mode, beam config,
 * lecture probes/speed) into a shareable URL with a compressed `#s=` hash.
 */
export async function encodeShareUrl(
  baseHref: string,
  scene: Scene,
  opts: ShareUrlOptions = {},
): Promise<{ href: string; payload: string }> {
  const payload = await encodeScene(scene);
  const url = new URL(baseHref);
  url.searchParams.delete('capture');
  url.searchParams.delete('selftest');

  if (scene.params.preset === 'beam') {
    url.searchParams.set('demo', 'beam');
  } else {
    url.searchParams.delete('demo');
  }

  if (scene.params.preset === 'text') {
    url.searchParams.set('preset', 'text');
    url.searchParams.set('t', scene.params.text ?? '');
  } else {
    url.searchParams.delete('t');
    if (url.searchParams.get('preset') === 'text') url.searchParams.delete('preset');
  }

  if (opts.lecture) {
    url.searchParams.set('lecture', '1');
  } else {
    url.searchParams.delete('lecture');
  }

  url.hash = `s=${payload}`;
  return { href: url.href, payload };
}

/**
 * Decode a shareable URL produced by `encodeShareUrl` back into scene + lecture flag.
 */
export async function decodeShareUrl(href: string): Promise<DecodedShareUrl> {
  const url = new URL(href);
  const hash = url.hash.startsWith('#s=') ? url.hash.slice(3) : '';
  if (!hash) throw new Error('Missing #s= scene payload');
  const scene = await decodeScene(hash);
  const lecture = url.searchParams.get('lecture') === '1';
  return { scene, lecture };
}
