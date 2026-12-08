/**
 * Building materials at Wi-Fi frequencies.
 *
 * Relative permittivity and conductivity follow ITU-R P.2040-1 Table 3
 * (Recommendation ITU-R P.2040-1, 07/2015), with f in GHz:
 *
 *   εr = a · f^b
 *   σ  = c · f^d     siemens per metre
 *
 * Rows used here:
 *   concrete      a=5.31  b=0      c=0.0326 d=0.8095   (1–100 GHz)
 *   plasterboard  a=2.94  b=0      c=0.0116 d=0.7076   (1–100 GHz)  → drywall
 *   glass         a=6.27  b=0      c=0.0043 d=1.1925   (0.1–100 GHz)
 *   wood          a=1.99  b=0      c=0.0047 d=1.0718   (0.001–100 GHz) → doors
 *
 * The same table lists brick as a=3.75, b=0, c=0.038, d=0 (1–10 GHz).
 * The "concrete" brush uses the concrete row, which is the heavier
 * structural wall. Brick would be a milder version of the same slot.
 *
 * Metal (fridge, mirror) is a perfect electric conductor. P.2040 treats
 * metal that way: at 2.4 and 5 GHz the skin depth is far below one cell.
 *
 * The solver stores a normalized conductivity (ε0 = 1, time in units of
 * dx/c). A laboratory σ in S/m becomes
 *
 *   σ_code = σ · dx_metres · Z0
 *
 * with Z0 = 1/(ε0 c) ≈ 376.730 Ω. `caCb` then uses σ_code.
 */

import { MAT_PEC, packMaterial } from './sim/constants';

/** Impedance of free space, ohms. 1 / (ε0 c). */
export const Z0 = 376.730313461;

export const C_LIGHT = 299_792_458;

export type WallMaterial = 'drywall' | 'concrete' | 'glass' | 'wood' | 'metal';

export const WALL_MATERIALS: readonly WallMaterial[] = ['drywall', 'concrete', 'glass', 'wood', 'metal'];

/** Packed kind. 0 air, 1 PEC, 2 slider dielectric, 3–6 these walls. */
export const KIND_DRYWALL = 3;
export const KIND_CONCRETE = 4;
export const KIND_GLASS = 5;
export const KIND_WOOD = 6;

interface ItuRow {
  a: number;
  b: number;
  c: number;
  d: number;
}

const ITU: Record<Exclude<WallMaterial, 'metal'>, ItuRow> = {
  drywall: { a: 2.94, b: 0, c: 0.0116, d: 0.7076 },
  concrete: { a: 5.31, b: 0, c: 0.0326, d: 0.8095 },
  glass: { a: 6.27, b: 0, c: 0.0043, d: 1.1925 },
  wood: { a: 1.99, b: 0, c: 0.0047, d: 1.0718 },
};

export function lambdaMetres(freqGhz: number): number {
  return C_LIGHT / (freqGhz * 1e9);
}

export function ituEpsSigma(
  material: Exclude<WallMaterial, 'metal'>,
  freqGhz: number,
): { epsR: number; sigmaSi: number } {
  const row = ITU[material];
  return {
    epsR: row.a * freqGhz ** row.b,
    sigmaSi: row.c * freqGhz ** row.d,
  };
}

/** Normalized conductivity for one cell of size `metresPerCell`. */
export function codeSigma(sigmaSi: number, metresPerCell: number): number {
  return sigmaSi * metresPerCell * Z0;
}

export function wallKind(material: WallMaterial): number {
  switch (material) {
    case 'metal':
      return MAT_PEC;
    case 'drywall':
      return KIND_DRYWALL;
    case 'concrete':
      return KIND_CONCRETE;
    case 'glass':
      return KIND_GLASS;
    case 'wood':
      return KIND_WOOD;
  }
}

/** Material word for one wall cell at this frequency and cell size. */
export function wallWord(material: WallMaterial, freqGhz: number, metresPerCell: number): number {
  if (material === 'metal') return packMaterial(MAT_PEC, 1, 0);
  const { epsR, sigmaSi } = ituEpsSigma(material, freqGhz);
  return packMaterial(wallKind(material), epsR, codeSigma(sigmaSi, metresPerCell));
}

/** Neutral ink for each wall, drawn over the field. Linear sRGB. */
export function wallRgb(kind: number): [number, number, number] {
  switch (kind) {
    case MAT_PEC:
      return [0.62, 0.64, 0.66];
    case KIND_DRYWALL:
      return [0.9, 0.88, 0.84];
    case KIND_CONCRETE:
      return [0.42, 0.4, 0.38];
    case KIND_GLASS:
      return [0.73, 0.79, 0.83];
    case KIND_WOOD:
      return [0.67, 0.52, 0.38];
    default:
      return [0.78, 0.82, 0.86];
  }
}
