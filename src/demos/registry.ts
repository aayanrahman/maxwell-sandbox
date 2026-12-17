import type { FieldColormapId } from '../ui-kit/colormaps';

export type DemoPreviewKind =
  | 'wifi'
  | 'beam'
  | 'sandbox'
  | 'cloak'
  | 'faraday'
  | 'microwave'
  | 'stealth'
  | 'cow'
  | 'studio';

export type DemoStatus = 'live' | 'coming-soon';

export interface DemoRouteMatch {
  param: 'demo' | 'mode' | 'preset';
  value: string;
}

export interface CustomDemoHandle {
  dispose: () => void;
  isPaused?: () => boolean;
  togglePause?: () => boolean;
  copyShareLink?: () => Promise<boolean>;
  setChrome?: (chrome: { setStatus: (text: string) => void; syncPaused: (paused: boolean) => void }) => void;
}

export interface DemoDefinition {
  id: string;
  title: string;
  hook: string;
  explainer: string;
  tag: string;
  href: string;
  match: DemoRouteMatch;
  status: DemoStatus;
  /** Built-in solver preset ID when this demo runs on the core sandbox solver. */
  preset?: string;
  /** Mini-FDTD scene rendered on the gallery tile and coming-soon backdrop. */
  preview: DemoPreviewKind;
  /** Default perceptual colormap for the tile preview and legend. */
  colormap: FieldColormapId;
  /** Path relative to site base for OG/Twitter card image. */
  ogImage: string;
  /** Optional custom mount hook for demos that ship their own interactive runtime. */
  mount?: (root: HTMLElement, canvas: HTMLCanvasElement) => Promise<(() => void) | CustomDemoHandle | void>;
}

const DEFAULT_DEMOS: DemoDefinition[] = [
  {
    id: 'wifi',
    title: 'Wi-Fi Apartment',
    hook: 'See where your 2.4 GHz router dies behind drywall and concrete.',
    explainer:
      'A 2.4 GHz router radiates continuous waves through a measured two-bedroom floor plan. Drywall and concrete attenuate and reflect the field, creating real dead zones you can compare against phone RSSI dots.',
    tag: '2.4 GHz · Live',
    href: '?preset=wifi',
    match: { param: 'preset', value: 'wifi' },
    status: 'live',
    preset: 'wifi',
    preview: 'wifi',
    colormap: 'inferno',
    ogImage: 'og/wifi.png',
  },
  {
    id: 'beam',
    title: 'Beam Steering',
    hook: 'Aim a radio beam across ±60° without moving a single antenna.',
    explainer:
      'Nine synchronized point sources fire with a progressive phase shift along the array. Constructive interference locks the waves into a tight steerable beam—the exact principle behind 5G and Starlink antennas.',
    tag: 'Phased Array · Live',
    href: '?demo=beam',
    match: { param: 'demo', value: 'beam' },
    status: 'live',
    preset: 'beam',
    preview: 'beam',
    colormap: 'lab',
    ogImage: 'og/beam.png',
  },
  {
    id: 'sandbox',
    title: 'Free Sandbox',
    hook: 'Paint metal, glass, and wave sources. Watch diffraction at 60 fps.',
    explainer:
      'An open 2D FDTD Maxwell solver. Draw PEC conductors to reflect waves, paint glass slabs to slow and refract them, or place continuous, pulsed, and line sources anywhere on the grid.',
    tag: 'Interactive · Live',
    href: '?preset=double-slit',
    match: { param: 'preset', value: 'double-slit' },
    status: 'live',
    preset: 'double-slit',
    preview: 'sandbox',
    colormap: 'lab',
    ogImage: 'og/sandbox.png',
  },
  {
    id: 'cloak',
    title: 'Invisibility Cloak',
    hook: 'Bend light around a hidden object without leaving a shadow.',
    explainer:
      'A graded-index metamaterial shell guides incoming wavefronts smoothly around a metallic core and rejoins them on the far side, dramatically suppressing both backscatter and shadow.',
    tag: 'Metamaterial',
    href: '?demo=cloak',
    match: { param: 'demo', value: 'cloak' },
    status: 'coming-soon',
    preview: 'cloak',
    colormap: 'lab',
    ogImage: 'og/cloak.png',
  },
  {
    id: 'faraday',
    title: 'Faraday Cage',
    hook: 'Watch a conductive mesh stop incoming radio waves dead.',
    explainer:
      'When openings in a conductive cage are much smaller than the wavelength, induced surface currents cancel the external field inside—leaving a quiet electromagnetic sanctuary at the center.',
    tag: 'Shielding',
    href: '?demo=faraday',
    match: { param: 'demo', value: 'faraday' },
    status: 'coming-soon',
    preview: 'faraday',
    colormap: 'plasma',
    ogImage: 'og/faraday.png',
  },
  {
    id: 'microwave',
    title: 'Microwave Cavity',
    hook: 'Standing-wave hot and cold spots trapped inside a metal oven.',
    explainer:
      'Waves fed into a closed metallic box reflect off every wall and interfere with themselves, locking into stationary resonant modes—why microwave ovens need a turntable to heat food evenly.',
    tag: '2.45 GHz · Live',
    href: '?demo=microwave',
    match: { param: 'demo', value: 'microwave' },
    status: 'live',
    preview: 'microwave',
    colormap: 'inferno',
    ogImage: 'og/microwave.png',
    mount: async (root, canvas) => {
      const { startMicrowaveDemo } = await import('./microwave');
      return startMicrowaveDemo(root, canvas);
    },
  },
  {
    id: 'stealth',
    title: 'Stealth vs. Cow',
    hook: 'Faceted stealth plates deflect radar away; rounded targets light up.',
    explainer:
      'Flat angled metal facets bounce an incoming radar pulse obliquely away from the receiver, while curved conductive or dielectric shapes scatter energy straight back toward the source.',
    tag: 'Radar Cross-Section',
    href: '?demo=stealth',
    match: { param: 'demo', value: 'stealth' },
    status: 'coming-soon',
    preview: 'stealth',
    colormap: 'lab',
    ogImage: 'og/stealth.png',
  },
  {
    id: 'cow',
    title: 'Microwave a Cow',
    hook: '3D FDTD EM wind tunnel, microwave grapes plasma, and 3.5 GHz 5G shadow.',
    explainer:
      'A high-permittivity lossy dielectric target slows the wavelength inside itself, focusing internal resonant hotspots where energy deposits fastest.',
    tag: '3D FDTD · Live',
    href: '?mode=cow',
    match: { param: 'mode', value: 'cow' },
    status: 'live',
    preview: 'cow',
    colormap: 'inferno',
    ogImage: 'og/cow.png',
    mount: async (root) => {
      const { startCowApp } = await import('../cow3d/app');
      await startCowApp(root);
    },
  },
  {
    id: 'studio',
    title: 'Maxwell Studio',
    hook: 'Design antennas, filters, and waveguides with S11 and far-field analysis.',
    explainer:
      'A fast 2D TMz electromagnetic design studio. Drop shapes, materials, and a port onto a real-unit mm grid, then click Analyze for S11 return loss, resonance markers, and a 360° far-field radiation pattern.',
    tag: 'EM Studio · Live',
    href: '?mode=studio',
    match: { param: 'mode', value: 'studio' },
    status: 'live',
    preview: 'studio',
    colormap: 'lab',
    ogImage: 'og/studio.png',
    mount: async (root, canvas) => {
      const { mountStudio } = await import('../studio/studioApp');
      return mountStudio(root, canvas);
    },
  },
];

const registry: DemoDefinition[] = [...DEFAULT_DEMOS];

/** Return all registered demos in display order. */
export function listDemos(): readonly DemoDefinition[] {
  return registry;
}

/**
 * Register a new demo or upgrade an existing entry (e.g. flipping a placeholder
 * from `'coming-soon'` to `'live'` and attaching its `mount` or `preset`).
 */
export function registerDemo(def: DemoDefinition): void {
  const idx = registry.findIndex((d) => d.id === def.id);
  if (idx >= 0) registry[idx] = { ...registry[idx], ...def };
  else registry.push(def);
}

export function findDemoById(id: string): DemoDefinition | undefined {
  return registry.find((d) => d.id === id);
}

export type ResolvedRoute =
  | { kind: 'gallery' }
  | { kind: 'demo'; demo: DemoDefinition; preset?: string }
  | { kind: 'coming-soon'; demo: DemoDefinition };

const KNOWN_SANDBOX_PRESETS: Record<string, { title: string; explainer: string; tag: string }> = {
  wifi: {
    title: 'Wi-Fi Apartment',
    explainer: DEFAULT_DEMOS[0].explainer,
    tag: '2.4 GHz',
  },
  floorplan: {
    title: 'Wi-Fi Apartment',
    explainer: DEFAULT_DEMOS[0].explainer,
    tag: '2.4 GHz',
  },
  'wi-fi': {
    title: 'Wi-Fi Apartment',
    explainer: DEFAULT_DEMOS[0].explainer,
    tag: '2.4 GHz',
  },
  'double-slit': {
    title: 'Free Sandbox',
    explainer: DEFAULT_DEMOS[2].explainer,
    tag: 'Interactive',
  },
  beam: {
    title: 'Beam Steering',
    explainer: DEFAULT_DEMOS[1].explainer,
    tag: 'Phased Array',
  },
  'phased-array': {
    title: 'Beam Steering',
    explainer: DEFAULT_DEMOS[1].explainer,
    tag: 'Phased Array',
  },
  text: {
    title: 'Type to Diffract',
    explainer:
      'Your text is rasterized into solid metallic letters. An incoming plane wave wraps around the edges, casting a readable diffraction shadow.',
    tag: 'Diffraction',
  },
  microstrip: {
    title: 'PCB 90° Bend',
    explainer:
      'A high-permittivity dielectric trace guides a wave until a sharp 90° corner leaks radiation into free space.',
    tag: 'Waveguide',
  },
  'pcb-bend': {
    title: 'PCB 90° Bend',
    explainer:
      'A high-permittivity dielectric trace guides a wave until a sharp 90° corner leaks radiation into free space.',
    tag: 'Waveguide',
  },
  reflector: {
    title: 'Parabolic Reflector',
    explainer:
      'A point source placed at the focus of a metallic parabola reflects into a collimated beam traveling to the right.',
    tag: 'Optics',
  },
  patch: {
    title: 'Patch Antenna',
    explainer:
      'A metallic patch over a dielectric substrate resonates when fed at one edge, radiating electromagnetic waves outward.',
    tag: 'Antenna',
  },
};

/**
 * Resolve URL search + hash into a gallery, live demo, or coming-soon route.
 * Preserves all existing deep links (`?demo=1`, `?capture=1`, `?preset=...`, `#s=...`).
 */
export function resolveRoute(search: string, hash = ''): ResolvedRoute {
  const q = new URLSearchParams(search);

  // Legacy scripted demo or capture mode goes straight to the solver.
  if (q.get('demo') === '1' || q.get('capture') === '1') {
    const wifi = findDemoById('wifi')!;
    return { kind: 'demo', demo: wifi, preset: q.get('preset') ?? 'wifi' };
  }

  // Shared scene encoded in URL hash goes straight into the solver.
  if (hash.startsWith('#s=') && hash.length > 3 && !q.has('demo') && !q.has('mode')) {
    const sandbox = findDemoById('sandbox')!;
    return { kind: 'demo', demo: sandbox };
  }

  const demoParam = q.get('demo');
  if (demoParam) {
    const found = registry.find((d) => d.match.param === 'demo' && d.match.value === demoParam);
    if (found) {
      return found.status === 'live'
        ? { kind: 'demo', demo: found, preset: found.preset }
        : { kind: 'coming-soon', demo: found };
    }
    return {
      kind: 'coming-soon',
      demo: fallbackComingSoon('demo', demoParam),
    };
  }

  const modeParam = q.get('mode');
  if (modeParam) {
    if (modeParam === 'sandbox') {
      const sandbox = findDemoById('sandbox')!;
      return { kind: 'demo', demo: sandbox, preset: 'double-slit' };
    }
    if (modeParam === 'apartment' || modeParam === 'wifi') {
      const wifi = findDemoById('wifi')!;
      return { kind: 'demo', demo: wifi, preset: 'wifi' };
    }
    if (modeParam === 'grapes') {
      const cow = findDemoById('cow')!;
      return {
        kind: 'demo',
        demo: {
          ...cow,
          id: 'grapes',
          title: 'Microwave Grapes Plasma',
          href: '?mode=grapes',
          match: { param: 'mode', value: 'grapes' },
          mount: async (root) => {
            const { startGrapesApp } = await import('../cow3d/grapesApp');
            await startGrapesApp(root);
          },
        },
      };
    }
    if (modeParam === 'cow5g') {
      const cow = findDemoById('cow')!;
      return {
        kind: 'demo',
        demo: {
          ...cow,
          id: 'cow5g',
          title: 'Cow Blocks 5G',
          href: '?mode=cow5g',
          match: { param: 'mode', value: 'cow5g' },
          mount: async (root) => {
            const { startCow5gApp } = await import('../cow3d/cow5gApp');
            await startCow5gApp(root);
          },
        },
      };
    }
    const found = registry.find((d) => d.match.param === 'mode' && d.match.value === modeParam);
    if (found) {
      return found.status === 'live'
        ? { kind: 'demo', demo: found, preset: found.preset }
        : { kind: 'coming-soon', demo: found };
    }
    return {
      kind: 'coming-soon',
      demo: fallbackComingSoon('mode', modeParam),
    };
  }

  const presetParam = q.get('preset');
  if (presetParam) {
    const found = registry.find((d) => d.match.param === 'preset' && d.match.value === presetParam);
    if (found) return { kind: 'demo', demo: found, preset: found.preset ?? presetParam };
    const known = KNOWN_SANDBOX_PRESETS[presetParam];
    const base = findDemoById('sandbox')!;
    return {
      kind: 'demo',
      demo: known
        ? {
            ...base,
            id: presetParam,
            title: known.title,
            explainer: known.explainer,
            tag: known.tag,
            href: `?preset=${encodeURIComponent(presetParam)}`,
            preset: presetParam,
          }
        : base,
      preset: presetParam,
    };
  }

  // Direct lecture mode link without a specific demo/preset opens the live sandbox in Lecture Mode.
  if (q.get('lecture') === '1') {
    const sandbox = findDemoById('sandbox')!;
    return { kind: 'demo', demo: sandbox, preset: 'double-slit' };
  }

  return { kind: 'gallery' };
}

function fallbackComingSoon(param: 'demo' | 'mode', value: string): DemoDefinition {
  const clean = value.replace(/[^a-z0-9-_]/gi, '').slice(0, 32) || 'experiment';
  const title = clean
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
  return {
    id: clean,
    title,
    hook: 'This experiment is currently in development.',
    explainer:
      'This route is reserved for an upcoming Maxwell Sandbox experiment. In the meantime, explore the live FDTD solver in the Free Sandbox.',
    tag: 'Coming Soon',
    href: `?${param}=${encodeURIComponent(clean)}`,
    match: { param, value: clean },
    status: 'coming-soon',
    preview: 'sandbox',
    colormap: 'lab',
    ogImage: 'og.png',
  };
}
