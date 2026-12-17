import { examplePlan } from '../examplePlan';
import { planBounds } from '../plan';
import type { StudioProject, StudioShape } from './types';

export interface StudioTemplateMeta {
  id: string;
  label: string;
  tagline: string;
  core: boolean;
  build: () => StudioProject;
}

/**
 * 1. Dipole (2D Slotted / Baffled Dipole Cross-Section)
 * In 2D TMz, Ez is out of the screen. Two vertical metal arms flanking a center
 * feed gap create a resonant slot/dipole radiator with a clean figure-8 pattern.
 */
export function templateDipole(): StudioProject {
  return {
    version: 1,
    name: '2D Dipole Antenna',
    templateId: 'dipole',
    domainMm: { width: 220, height: 220 },
    snapMm: 2,
    freqMinGhz: 1.5,
    freqMaxGhz: 6.5,
    activeFreqGhz: 3.4,
    customMaterials: [],
    shapes: [
      {
        id: 'arm-top',
        kind: 'rect',
        name: 'Top Arm',
        materialId: 'metal',
        layer: 'Conductor',
        visible: true,
        rotationDeg: 0,
        x: 110,
        y: 84,
        w: 4,
        h: 40,
      },
      {
        id: 'arm-bot',
        kind: 'rect',
        name: 'Bottom Arm',
        materialId: 'metal',
        layer: 'Conductor',
        visible: true,
        rotationDeg: 0,
        x: 110,
        y: 136,
        w: 4,
        h: 40,
      },
    ],
    ports: [
      {
        id: 'port-1',
        name: 'P1',
        x: 110,
        y: 110,
        lengthMm: 0,
        angleDeg: 90,
        z0Ohm: 50,
        mode: 'lumped',
      },
    ],
    probes: [],
    lesson: 'Symmetric metal arms shadow ±y and radiate a clean figure-8 beam along ±x. Resize arm length to shift resonance.',
  };
}

/**
 * 2. Yagi Beamformer (Reflector + Driven Feed + Dielectric Directors)
 * Quarter-wave PEC reflector behind the feed adds in phase forward (+x) and
 * cancels backward (-x); three glass directors focus the beam end-fire.
 */
export function templateYagi(): StudioProject {
  return {
    version: 1,
    name: 'Yagi Beamformer',
    templateId: 'yagi',
    domainMm: { width: 240, height: 200 },
    snapMm: 2,
    freqMinGhz: 1.5,
    freqMaxGhz: 3.8,
    activeFreqGhz: 2.9,
    customMaterials: [],
    shapes: [
      {
        id: 'reflector',
        kind: 'rect',
        name: 'PEC Reflector',
        materialId: 'metal',
        layer: 'Conductor',
        visible: true,
        rotationDeg: 0,
        x: 64,
        y: 100,
        w: 4,
        h: 72,
      },
      {
        id: 'dir-1',
        kind: 'circle',
        name: 'Director 1',
        materialId: 'glass',
        layer: 'Dielectric',
        visible: true,
        rotationDeg: 0,
        x: 112,
        y: 100,
        r: 7,
      },
      {
        id: 'dir-2',
        kind: 'circle',
        name: 'Director 2',
        materialId: 'glass',
        layer: 'Dielectric',
        visible: true,
        rotationDeg: 0,
        x: 136,
        y: 100,
        r: 6,
      },
      {
        id: 'dir-3',
        kind: 'circle',
        name: 'Director 3',
        materialId: 'glass',
        layer: 'Dielectric',
        visible: true,
        rotationDeg: 0,
        x: 160,
        y: 100,
        r: 5,
      },
    ],
    ports: [
      {
        id: 'port-1',
        name: 'P1',
        x: 84,
        y: 100,
        lengthMm: 0,
        angleDeg: 90,
        z0Ohm: 50,
        mode: 'lumped',
      },
    ],
    probes: [],
    lesson: 'PEC reflector cancels backward radiation (-x) while glass directors focus a 7+ dB end-fire beam along +x (0°).',
  };
}

/**
 * 3. Coupled-Resonator Bandpass Filter (H-Plane Inductive Iris Waveguide Filter)
 * Mathematically identical to a 3D TE10 rectangular waveguide filter!
 * Guide width a = 50 mm (fc = 3.0 GHz). Two iris-coupled half-wave cavities pass ~4.3 GHz.
 */
export function templateFilter(): StudioProject {
  const cy = 70;
  const a = 50; // inner guide width -> fc = 3.00 GHz
  const wallT = 6;
  const yTop = cy - a / 2 - wallT / 2;
  const yBot = cy + a / 2 + wallT / 2;

  const iris = (id: string, name: string, x: number, aperture: number): StudioShape[] => {
    const finH = (a - aperture) / 2;
    return [
      {
        id: `${id}-t`,
        kind: 'rect',
        name: `${name} Top`,
        materialId: 'metal',
        layer: 'Irises',
        visible: true,
        rotationDeg: 0,
        x,
        y: cy - a / 2 + finH / 2,
        w: 4,
        h: finH,
      },
      {
        id: `${id}-b`,
        kind: 'rect',
        name: `${name} Bot`,
        materialId: 'metal',
        layer: 'Irises',
        visible: true,
        rotationDeg: 0,
        x,
        y: cy + a / 2 - finH / 2,
        w: 4,
        h: finH,
      },
    ];
  };

  return {
    version: 1,
    name: 'Bandpass Filter',
    templateId: 'filter',
    domainMm: { width: 240, height: 140 },
    snapMm: 2,
    freqMinGhz: 2.5,
    freqMaxGhz: 6.0,
    activeFreqGhz: 4.3,
    customMaterials: [],
    shapes: [
      {
        id: 'wg-top',
        kind: 'rect',
        name: 'Top Wall',
        materialId: 'metal',
        layer: 'Waveguide',
        visible: true,
        rotationDeg: 0,
        x: 120,
        y: yTop,
        w: 224,
        h: wallT,
      },
      {
        id: 'wg-bot',
        kind: 'rect',
        name: 'Bottom Wall',
        materialId: 'metal',
        layer: 'Waveguide',
        visible: true,
        rotationDeg: 0,
        x: 120,
        y: yBot,
        w: 224,
        h: wallT,
      },
      ...iris('iris-1', 'Iris 1', 76, 22),
      ...iris('iris-2', 'Iris 2', 120, 16),
      ...iris('iris-3', 'Iris 3', 164, 22),
    ],
    ports: [
      {
        id: 'port-1',
        name: 'P1',
        x: 34,
        y: cy,
        lengthMm: 46,
        angleDeg: 90,
        z0Ohm: 50,
        mode: 'lumped',
        profile: 'sin',
      },
      {
        id: 'port-2',
        name: 'P2',
        x: 206,
        y: cy,
        lengthMm: 46,
        angleDeg: 90,
        z0Ohm: 50,
        mode: 'lumped',
        profile: 'sin',
      },
    ],
    probes: [],
    lesson: 'Exact 2D TMz = 3D TE10 H-plane iris filter (a = 50 mm, fc = 3.0 GHz). Two coupled cavities open a passband near 4.3 GHz.',
  };
}

/**
 * 4. Parallel-Plate / H-Plane Metallic Waveguide (Cutoff fc = c / 2a = 3.00 GHz)
 * Interior width a = 50 mm gives TM1 cutoff at exactly 2.998 GHz.
 * Open end radiates into free space above cutoff; below 3.0 GHz the wave decays evanescently.
 */
export function templateWaveguide(): StudioProject {
  const cy = 80;
  const a = 50; // exact fc = c/(2a) = 2.998 GHz
  const wallT = 6;
  return {
    version: 1,
    name: 'Metallic Waveguide',
    templateId: 'waveguide',
    domainMm: { width: 240, height: 160 },
    snapMm: 2,
    freqMinGhz: 1.5,
    freqMaxGhz: 6.5,
    activeFreqGhz: 4.5,
    customMaterials: [],
    shapes: [
      {
        id: 'wg-top',
        kind: 'rect',
        name: 'Top Wall',
        materialId: 'metal',
        layer: 'Waveguide',
        visible: true,
        rotationDeg: 0,
        x: 100,
        y: cy - a / 2 - wallT / 2,
        w: 170,
        h: wallT,
      },
      {
        id: 'wg-bot',
        kind: 'rect',
        name: 'Bottom Wall',
        materialId: 'metal',
        layer: 'Waveguide',
        visible: true,
        rotationDeg: 0,
        x: 100,
        y: cy + a / 2 + wallT / 2,
        w: 170,
        h: wallT,
      },
      {
        id: 'wg-back',
        kind: 'rect',
        name: 'Backshort',
        materialId: 'metal',
        layer: 'Waveguide',
        visible: true,
        rotationDeg: 0,
        x: 18,
        y: cy,
        w: wallT,
        h: a + 2 * wallT,
      },
    ],
    ports: [
      {
        id: 'port-1',
        name: 'P1',
        x: 42,
        y: cy,
        lengthMm: 46,
        angleDeg: 90,
        z0Ohm: 50,
        mode: 'lumped',
        profile: 'sin',
      },
    ],
    probes: [],
    lesson: 'Parallel-plate guide (a = 50 mm): analytic TM1 cutoff is fc = c/(2a) = 3.00 GHz. Below 3 GHz waves decay; above 3 GHz they radiate.',
  };
}

/**
 * 5. Bragg Mirror (Quarter-Wave Dielectric Stack)
 * 5 Glass slabs (εr = 6.25, n = 2.5, d1 = 6 mm = λ0/4n) separated by Air (d2 = 15 mm = λ0/4).
 * Exact analytic stopband center: f0 = 5.00 GHz, stopband [3.59, 6.41] GHz, R > 99%.
 */
export function templateBragg(): StudioProject {
  const shapes: StudioShape[] = [];
  const dGlass = 6; // λ0 / (4 * 2.5) at 5 GHz
  const dAir = 15; // λ0 / 4 at 5 GHz
  const pitch = dGlass + dAir;
  const startX = 92;
  const numLayers = 5;

  for (let i = 0; i < numLayers; i++) {
    shapes.push({
      id: `bragg-${i + 1}`,
      kind: 'rect',
      name: `Glass Layer ${i + 1}`,
      materialId: 'glass',
      layer: 'Stack',
      visible: true,
      rotationDeg: 0,
      x: startX + i * pitch + dGlass / 2,
      y: 80,
      w: dGlass,
      h: 156,
    });
  }

  return {
    version: 1,
    name: 'Bragg Mirror (λ/4)',
    templateId: 'bragg',
    domainMm: { width: 230, height: 160 },
    snapMm: 1,
    freqMinGhz: 2.0,
    freqMaxGhz: 8.5,
    activeFreqGhz: 5.0,
    customMaterials: [],
    shapes,
    ports: [
      {
        id: 'port-1',
        name: 'P1',
        x: 34,
        y: 80,
        lengthMm: 148,
        angleDeg: 90,
        z0Ohm: 377,
        mode: 'plane',
        profile: 'uniform',
        monitorOffsetMm: 24,
      },
    ],
    probes: [],
    lesson: '5 quarter-wave Glass/Air pairs (n = 2.5, d = 6 mm / 15 mm) create a photonic stopband centered at f0 = 5.00 GHz (R > 99%).',
  };
}

/** Advanced Template: H-Plane Sectoral Horn Antenna */
export function templateHorn(): StudioProject {
  const cy = 100;
  return {
    version: 1,
    name: 'Sectoral Horn',
    templateId: 'horn',
    domainMm: { width: 240, height: 200 },
    snapMm: 2,
    freqMinGhz: 2.5,
    freqMaxGhz: 7.5,
    activeFreqGhz: 5.0,
    customMaterials: [],
    shapes: [
      { id: 'feed-t', kind: 'rect', name: 'Throat Top', materialId: 'metal', layer: 'Horn', visible: true, rotationDeg: 0, x: 52, y: cy - 23, w: 56, h: 6 },
      { id: 'feed-b', kind: 'rect', name: 'Throat Bot', materialId: 'metal', layer: 'Horn', visible: true, rotationDeg: 0, x: 52, y: cy + 23, w: 56, h: 6 },
      { id: 'back', kind: 'rect', name: 'Backshort', materialId: 'metal', layer: 'Horn', visible: true, rotationDeg: 0, x: 24, y: cy, w: 6, h: 52 },
      { id: 'flare-t', kind: 'wire', name: 'Upper Flare', materialId: 'metal', layer: 'Horn', visible: true, rotationDeg: 0, x1: 78, y1: cy - 23, x2: 158, y2: cy - 58, thickness: 6 },
      { id: 'flare-b', kind: 'wire', name: 'Lower Flare', materialId: 'metal', layer: 'Horn', visible: true, rotationDeg: 0, x1: 78, y1: cy + 23, x2: 158, y2: cy + 58, thickness: 6 },
    ],
    ports: [
      { id: 'port-1', name: 'P1', x: 44, y: cy, lengthMm: 36, angleDeg: 90, z0Ohm: 50, mode: 'lumped', profile: 'sin' },
    ],
    probes: [],
    lesson: 'Flared H-plane horn smoothly matches the waveguide to free space, narrowing the beamwidth with low return loss.',
  };
}

/** Advanced Template: Dielectric Ring Resonator */
export function templateRing(): StudioProject {
  return {
    version: 1,
    name: 'Ring Resonator',
    templateId: 'ring',
    domainMm: { width: 220, height: 180 },
    snapMm: 2,
    freqMinGhz: 2.5,
    freqMaxGhz: 7.5,
    activeFreqGhz: 4.8,
    customMaterials: [],
    shapes: [
      { id: 'bus', kind: 'rect', name: 'Bus Waveguide', materialId: 'glass', layer: 'Dielectric', visible: true, rotationDeg: 0, x: 110, y: 126, w: 196, h: 10 },
      { id: 'ring', kind: 'arc', name: 'Dielectric Ring', materialId: 'glass', layer: 'Dielectric', visible: true, rotationDeg: 0, x: 110, y: 74, radius: 32, thickness: 10, startDeg: 0, endDeg: 360 },
    ],
    ports: [
      { id: 'port-1', name: 'P1', x: 30, y: 126, lengthMm: 12, angleDeg: 90, z0Ohm: 50, mode: 'lumped', profile: 'sin' },
      { id: 'port-2', name: 'P2', x: 190, y: 126, lengthMm: 12, angleDeg: 90, z0Ohm: 50, mode: 'lumped', profile: 'sin' },
    ],
    probes: [],
    lesson: 'Evanescently coupled dielectric ring traps whispering-gallery modes when circumference equals an integer number of wavelengths.',
  };
}

/** Advanced Template: Patch-Like Resonator Cross-Section */
export function templatePatch(): StudioProject {
  return {
    version: 1,
    name: 'Patch Cross-Section',
    templateId: 'patch',
    domainMm: { width: 220, height: 180 },
    snapMm: 2,
    freqMinGhz: 1.5,
    freqMaxGhz: 6.0,
    activeFreqGhz: 3.1,
    customMaterials: [],
    shapes: [
      { id: 'gnd', kind: 'rect', name: 'Ground Plane', materialId: 'metal', layer: 'Conductor', visible: true, rotationDeg: 0, x: 110, y: 132, w: 140, h: 6 },
      { id: 'sub', kind: 'rect', name: 'FR-4 Substrate', materialId: 'fr4', layer: 'Dielectric', visible: true, rotationDeg: 0, x: 110, y: 118, w: 136, h: 22 },
      { id: 'patch', kind: 'rect', name: 'Metal Patch', materialId: 'metal', layer: 'Conductor', visible: true, rotationDeg: 0, x: 110, y: 104, w: 46, h: 5 },
    ],
    ports: [
      { id: 'port-1', name: 'P1', x: 126, y: 118, lengthMm: 0, angleDeg: 90, z0Ohm: 50, mode: 'lumped' },
    ],
    probes: [],
    lesson: '2D cross-section of a metal patch over an FR-4 substrate and ground plane: cavity resonance radiates broadside upward (-y).',
  };
}

/** Advanced Template: 2.4 GHz Wi-Fi Apartment Plan */
export function templateWifi(): StudioProject {
  const b = planBounds(examplePlan);
  const padM = 0.35;
  const wM = b.maxX - b.minX + 2 * padM;
  const hM = b.maxY - b.minY + 2 * padM;
  const ox = -b.minX + padM;
  const oy = -b.minY + padM;

  const matMap: Record<string, string> = {
    metal: 'metal',
    concrete: 'glass',
    drywall: 'fr4',
    glass: 'glass',
    wood: 'rogers',
  };

  const shapes: StudioShape[] = examplePlan.walls.map((w, i) => ({
    id: `wall-${i + 1}`,
    kind: 'wire',
    name: `${w.material} ${i + 1}`,
    materialId: matMap[w.material] ?? 'fr4',
    layer: 'Walls',
    visible: true,
    rotationDeg: 0,
    x1: (w.x1 + ox) * 1000,
    y1: (w.y1 + oy) * 1000,
    x2: (w.x2 + ox) * 1000,
    y2: (w.y2 + oy) * 1000,
    thickness: Math.max(40, w.thicknessM * 1000),
  }));

  return {
    version: 1,
    name: 'Wi-Fi Apartment (2.4 GHz)',
    templateId: 'wifi',
    domainMm: { width: Math.round(wM * 1000), height: Math.round(hM * 1000) },
    snapMm: 50,
    freqMinGhz: 1.5,
    freqMaxGhz: 3.5,
    activeFreqGhz: 2.4,
    customMaterials: [],
    shapes,
    ports: [
      {
        id: 'port-1',
        name: 'Router',
        x: Math.round((examplePlan.router.x + ox) * 1000),
        y: Math.round((examplePlan.router.y + oy) * 1000),
        lengthMm: 0,
        angleDeg: 90,
        z0Ohm: 50,
        mode: 'lumped',
      },
    ],
    probes: [],
    lesson: '2.4 GHz apartment floor plan in mm (λ = 125 mm). Switch to |E|² energy view to inspect Wi-Fi coverage & shadows.',
  };
}

export const STUDIO_TEMPLATES: readonly StudioTemplateMeta[] = [
  { id: 'dipole', label: 'Dipole', tagline: 'Half-wave 2D dipole & figure-8 beam', core: true, build: templateDipole },
  { id: 'yagi', label: 'Yagi', tagline: 'Reflector + directors end-fire beam', core: true, build: templateYagi },
  { id: 'filter', label: 'Filter', tagline: 'Coupled-cavity waveguide bandpass', core: true, build: templateFilter },
  { id: 'waveguide', label: 'Waveguide', tagline: 'TM1 cutoff at fc = c/(2a) = 3.0 GHz', core: true, build: templateWaveguide },
  { id: 'bragg', label: 'Bragg Mirror', tagline: 'Quarter-wave stopband at 5.0 GHz', core: true, build: templateBragg },
  { id: 'horn', label: 'Horn', tagline: 'H-plane sectoral horn antenna', core: false, build: templateHorn },
  { id: 'ring', label: 'Ring Resonator', tagline: 'Whispering-gallery notch filter', core: false, build: templateRing },
  { id: 'patch', label: 'Patch', tagline: '2D patch resonator cross-section', core: false, build: templatePatch },
  { id: 'wifi', label: 'Wi-Fi Apt', tagline: '2.4 GHz two-bedroom floor plan', core: false, build: templateWifi },
];

export function templateById(id: string): StudioProject {
  const found = STUDIO_TEMPLATES.find((t) => t.id === id) ?? STUDIO_TEMPLATES[0];
  return found.build();
}
