import { DEFAULT_PML, DT, DX, PML_ALPHA_MAX, PML_KAPPA_MAX, PML_M, PML_R0 } from './constants';

export interface PmlCoeff {
  a: number;
  b: number;
  invK: number;
}

/**
 * CPML profile (Roden & Gedney). `dist` is the distance in cells from the
 * inner face of the PML toward the outer wall. 0 means "not in the PML".
 *
 *   b = exp(−(σ/κ + α) dt)
 *   a = σ (b − 1) / (κ (σ + κ α))
 *
 * σ_max is chosen so a polynomial grading of order m over `thickness` cells
 * has normal-incidence amplitude reflection PML_R0, in units where ε = c = 1.
 */
export function pmlProfile(dist: number, thickness: number, dt = DT): PmlCoeff {
  if (!(dist > 0) || !(thickness > 0)) return { a: 0, b: 1, invK: 1 };
  const m = PML_M;
  const xn = Math.min(1, dist / thickness);
  const sigmaMax = (-Math.log(PML_R0) * (m + 1)) / (2 * thickness * DX);
  const sigma = sigmaMax * xn ** m;
  const kappa = 1 + (PML_KAPPA_MAX - 1) * xn ** m;
  const alpha = PML_ALPHA_MAX * (1 - xn) ** m;
  const b = Math.exp(-(sigma / kappa + alpha) * dt);
  const denom = kappa * (sigma + kappa * alpha);
  const a = denom > 1e-12 ? (sigma * (b - 1)) / denom : 0;
  return { a, b, invK: 1 / kappa };
}

/** Distance of coordinate `pos` into a PML of `thickness` on a domain of nodes 0..n-1. */
export function pmlDistance(pos: number, n: number, thickness: number): number {
  if (thickness <= 0) return 0;
  if (pos < thickness) return thickness - pos;
  const right = n - 1 - pos;
  if (right < thickness) return thickness - right;
  return 0;
}

/**
 * PML coefficient table uploaded to the GPU and consumed by the CPU reference.
 *
 * Layout, 6 f32 per node index, X axis first (length `width`), then Y (`height`):
 *   [a_node, b_node, invK_node, a_face, b_face, invK_face]
 *
 * Node coefficients are sampled at integer i (Ez location).
 * Face coefficients are sampled at i+0.5 (Hy location along x, Hx location along y).
 */
export interface PmlTables {
  data: Float32Array;
  width: number;
  height: number;
  thicknessX: number;
  thicknessY: number;
}

export function buildPmlTables(
  width: number,
  height: number,
  thicknessX = DEFAULT_PML,
  thicknessY = thicknessX,
  dt = DT,
): PmlTables {
  const data = new Float32Array((width + height) * 6);
  const writeAxis = (offset: number, count: number, thickness: number) => {
    for (let i = 0; i < count; i++) {
      const node = pmlProfile(pmlDistance(i, count, thickness), thickness, dt);
      const face = pmlProfile(pmlDistance(i + 0.5, count, thickness), thickness, dt);
      const o = (offset + i) * 6;
      data[o] = node.a;
      data[o + 1] = node.b;
      data[o + 2] = node.invK;
      data[o + 3] = face.a;
      data[o + 4] = face.b;
      data[o + 5] = face.invK;
    }
  };
  writeAxis(0, width, thicknessX);
  writeAxis(width, height, thicknessY);
  return { data, width, height, thicknessX, thicknessY };
}

export function pmlNode(table: PmlTables, axisOffset: number, i: number): PmlCoeff {
  const o = (axisOffset + i) * 6;
  return { a: table.data[o], b: table.data[o + 1], invK: table.data[o + 2] };
}

export function pmlFace(table: PmlTables, axisOffset: number, i: number): PmlCoeff {
  const o = (axisOffset + i) * 6;
  return { a: table.data[o + 3], b: table.data[o + 4], invK: table.data[o + 5] };
}
