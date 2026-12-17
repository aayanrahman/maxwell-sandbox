import { C_LIGHT, Z0 } from '../materials';
import { MAT_AIR, MAT_DIELECTRIC, MAT_PEC, packMaterial } from '../sim/constants';
import type { StudioMaterial } from './types';

/**
 * Curated Studio material library.
 * The first 5 (`core: true`) appear directly as tactile color chips in Simple mode.
 * Extra RF substrates & custom materials unlock under the Advanced toggle.
 *
 * Note on Water: packMaterial stores εr in uint16 milli-units (max 65.535) and
 * normalized σ_code = σ·dx·Z0 in uint8 1/200-units (max 1.275). At 5–10 GHz
 * (Debye relaxation), liquid water has εr ≈ 62 and σ ≈ 2.5 S/m, which fits
 * cleanly inside the existing solver's packed u32 word without modifying the GPU format.
 */
export const BUILTIN_MATERIALS: readonly StudioMaterial[] = [
  {
    id: 'metal',
    name: 'Metal (PEC)',
    shortName: 'Metal',
    kind: 'pec',
    epsR: 1,
    sigmaSi: Infinity,
    color: '#cbd5e1',
    core: true,
    note: 'Perfect electric conductor (Ez = 0). Ideal approximation for copper/aluminum at microwave frequencies.',
  },
  {
    id: 'fr4',
    name: 'FR-4 PCB',
    shortName: 'FR-4',
    kind: 'dielectric',
    epsR: 4.4,
    sigmaSi: 0.015,
    color: '#34d399',
    core: true,
    note: 'Standard fiberglass PCB substrate (εr = 4.4, moderate dielectric loss tanδ ≈ 0.02).',
  },
  {
    id: 'glass',
    name: 'Glass',
    shortName: 'Glass',
    kind: 'dielectric',
    epsR: 6.25,
    sigmaSi: 0.004,
    color: '#38bdf8',
    core: true,
    note: 'Soda-lime / borosilicate glass (εr = 6.25, n = 2.5, low loss). Great for lenses and Bragg mirrors.',
  },
  {
    id: 'water',
    name: 'Water',
    shortName: 'Water',
    kind: 'dielectric',
    epsR: 62.0,
    sigmaSi: 2.5,
    color: '#3b82f6',
    core: true,
    note: 'Liquid water at GHz (εr ≈ 62, σ ≈ 2.5 S/m). High permittivity & strong microwave absorption.',
  },
  {
    id: 'air',
    name: 'Air (Cutout)',
    shortName: 'Air',
    kind: 'air',
    epsR: 1,
    sigmaSi: 0,
    color: '#475569',
    core: true,
    note: 'Free space (εr = 1, σ = 0). Carves slots, apertures, and cavities out of metal or dielectric.',
  },
  {
    id: 'rogers',
    name: 'Rogers RO4350B',
    shortName: 'Rogers',
    kind: 'dielectric',
    epsR: 3.48,
    sigmaSi: 0.002,
    color: '#fbbf24',
    core: false,
    note: 'Low-loss RF hydrocarbon ceramic laminate (εr = 3.48, tanδ ≈ 0.0037).',
  },
  {
    id: 'copper',
    name: 'Copper (Lossy)',
    shortName: 'Copper',
    kind: 'pec',
    epsR: 1,
    sigmaSi: 5.8e7,
    color: '#f59e0b',
    core: false,
    note: 'Copper (σ = 5.8×10⁷ S/m). At GHz skin depth is ~1 µm << Δx, so modeled as PEC boundary.',
  },
];

export const CORE_MATERIAL_IDS = ['metal', 'fr4', 'glass', 'water', 'air'] as const;

export function findMaterial(id: string, customMaterials: readonly StudioMaterial[] = []): StudioMaterial {
  return (
    customMaterials.find((m) => m.id === id) ??
    BUILTIN_MATERIALS.find((m) => m.id === id) ??
    BUILTIN_MATERIALS[0]
  );
}

export function allMaterials(customMaterials: readonly StudioMaterial[] = []): StudioMaterial[] {
  return [...BUILTIN_MATERIALS, ...customMaterials];
}

/**
 * Pack a StudioMaterial into the solver's u32 material word for a given cell size `dxMm`.
 * Uses `packMaterial` from `src/sim/constants.ts` directly so GPU & CPU stay bit-identical.
 */
export function studioMaterialWord(mat: StudioMaterial, dxMm: number): number {
  if (mat.kind === 'air') return packMaterial(MAT_AIR, 1, 0);
  if (mat.kind === 'pec') return packMaterial(MAT_PEC, 1, 0);
  const dxM = dxMm * 1e-3;
  const eps = Math.max(1, Math.min(65.5, mat.epsR));
  const sigmaCode = Math.max(0, mat.sigmaSi * dxM * Z0);
  return packMaterial(MAT_DIELECTRIC, eps, sigmaCode);
}

/** Free-space wavelength in mm at frequency `freqGhz`. */
export function lambdaMm(freqGhz: number, epsR = 1): number {
  if (freqGhz <= 0) return Infinity;
  return (C_LIGHT / (freqGhz * 1e9)) * 1e3 / Math.sqrt(Math.max(1, epsR));
}

/** Physical time step in seconds for cell size `dxMm` and Courant number S = 0.5. */
export function physicalDtSec(dxMm: number, courant = 0.5): number {
  return (courant * dxMm * 1e-3) / C_LIGHT;
}

/** Convert physical frequency (GHz) to normalized solver angular frequency ω (rad / code-time). */
export function omegaFromGhz(freqGhz: number, dxMm: number): number {
  const lamCells = lambdaMm(freqGhz) / dxMm;
  return (2 * Math.PI) / Math.max(lamCells, 1e-6);
}
