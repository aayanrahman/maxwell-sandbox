import type { DemoDefinition, ResolvedRoute } from './demos/registry';

const SITE_NAME = 'Maxwell Sandbox';
const HOME_TITLE = 'Maxwell Sandbox — Real-time Maxwell’s equations in your browser';
const HOME_DESC =
  'Interactive 2D FDTD electromagnetic wave lab on WebGPU. Explore invisibility cloaks, phased arrays, Faraday cages, Wi-Fi dead zones, and free-form wave diffraction at 60 fps.';

function setMeta(attr: 'name' | 'property', key: string, value: string) {
  let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attr, key);
    document.head.append(el);
  }
  el.setAttribute('content', value);
}

function absoluteAsset(rel: string): string {
  const base = import.meta.env.BASE_URL || '/';
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  const cleanRel = rel.replace(/^\//, '');
  try {
    return new URL(`${normalizedBase}${cleanRel}`, location.origin).href;
  } catch {
    return `${normalizedBase}${cleanRel}`;
  }
}

export function applyRouteMeta(route: ResolvedRoute): void {
  if (route.kind === 'gallery') {
    updateMeta({
      title: HOME_TITLE,
      description: HOME_DESC,
      image: absoluteAsset('og.png'),
      imageAlt: 'Maxwell Sandbox live electromagnetic wave experiments gallery.',
    });
    return;
  }
  applyDemoMeta(route.demo, route.kind === 'coming-soon');
}

function applyDemoMeta(demo: DemoDefinition, comingSoon: boolean): void {
  const title = comingSoon
    ? `${demo.title} (Coming Soon) — ${SITE_NAME}`
    : `${demo.title} — ${SITE_NAME}`;
  const description = demo.hook;
  updateMeta({
    title,
    description,
    image: absoluteAsset(demo.ogImage),
    imageAlt: `${demo.title} — ${demo.hook}`,
  });
}

function updateMeta(info: { title: string; description: string; image: string; imageAlt: string }) {
  document.title = info.title;
  setMeta('name', 'description', info.description);
  setMeta('property', 'og:title', info.title);
  setMeta('property', 'og:description', info.description);
  setMeta('property', 'og:url', location.href);
  setMeta('property', 'og:image', info.image);
  setMeta('property', 'og:image:alt', info.imageAlt);
  setMeta('name', 'twitter:title', info.title);
  setMeta('name', 'twitter:description', info.description);
  setMeta('name', 'twitter:image', info.image);
  setMeta('name', 'twitter:image:alt', info.imageAlt);
}
