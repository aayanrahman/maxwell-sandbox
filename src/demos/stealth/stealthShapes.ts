/**
 * 2D silhouettes for the Stealth Jet vs Holstein Cow radar cross-section demo.
 * Coordinates are normalized in [-1, 1] x [-1, 1] with the front facing -x (into the radar).
 */

export type TargetKind = 'stealth' | 'cow';

export type Pt2 = readonly [number, number];

/**
 * Faceted stealth planform (F-117 / B-2 inspired):
 * - Sharp pointed nose facing -x (radar direction)
 * - Straight leading edges swept at ~58 deg so specular echoes bounce sideways (~±64 deg)
 * - Sawtooth W-shaped trailing edge aligned with the leading-edge sweep (planform alignment)
 */
export const STEALTH_JET_POLY: readonly Pt2[] = [
  [-0.98, 0.0],
  [-0.36, -0.34],
  [0.24, -0.78],
  [0.52, -0.92],
  [0.72, -0.74],
  [0.44, -0.42],
  [0.74, -0.22],
  [0.5, 0.0],
  [0.74, 0.22],
  [0.44, 0.42],
  [0.72, 0.74],
  [0.52, 0.92],
  [0.24, 0.78],
  [-0.36, 0.34],
];

/**
 * Iconic side-profile Holstein dairy cow silhouette facing -x (into the radar).
 * Smooth curved forehead, muzzle, chest, belly, udder, back, rump, tail, and four legs.
 * Note: +y is down on screen.
 */
export const COW_SILHOUETTE_POLY: readonly Pt2[] = [
  // Muzzle & face (facing -x)
  [-0.96, -0.14],
  [-0.98, -0.22],
  [-0.92, -0.32],
  [-0.82, -0.42],
  // Horn & ear
  [-0.78, -0.56],
  [-0.72, -0.48],
  [-0.68, -0.54],
  [-0.63, -0.45],
  // Neck & withers
  [-0.52, -0.46],
  [-0.34, -0.52],
  // Back & spine
  [-0.08, -0.5],
  [0.24, -0.51],
  [0.54, -0.5],
  [0.74, -0.44],
  // Rump & tail
  [0.84, -0.32],
  [0.91, -0.12],
  [0.94, 0.14],
  [0.88, 0.2],
  [0.84, 0.04],
  [0.82, -0.14],
  // Hindquarter & back legs
  [0.78, 0.08],
  [0.72, 0.3],
  [0.76, 0.66],
  [0.64, 0.66],
  [0.59, 0.3],
  [0.53, 0.66],
  [0.42, 0.66],
  [0.43, 0.32],
  // Udder
  [0.34, 0.38],
  [0.22, 0.42],
  [0.12, 0.34],
  // Belly
  [-0.08, 0.32],
  [-0.28, 0.29],
  // Front legs
  [-0.34, 0.66],
  [-0.45, 0.66],
  [-0.46, 0.28],
  [-0.52, 0.66],
  [-0.63, 0.66],
  [-0.61, 0.24],
  // Chest / brisket & throat
  [-0.69, 0.16],
  [-0.71, -0.02],
  [-0.78, -0.06],
  [-0.88, -0.06],
];

/** Decorative Holstein spot circles in normalized cow coordinates (visual overlay only). */
export const COW_SPOTS: readonly { x: number; y: number; rx: number; ry: number; rot: number }[] = [
  { x: -0.22, y: -0.2, rx: 0.24, ry: 0.19, rot: -0.25 },
  { x: 0.36, y: -0.18, rx: 0.26, ry: 0.22, rot: 0.2 },
  { x: 0.05, y: 0.12, rx: 0.15, ry: 0.12, rot: 0.1 },
  { x: -0.66, y: -0.28, rx: 0.12, ry: 0.1, rot: -0.1 },
  { x: 0.66, y: 0.04, rx: 0.13, ry: 0.15, rot: 0.3 },
];

export function polygonForTarget(kind: TargetKind): readonly Pt2[] {
  return kind === 'stealth' ? STEALTH_JET_POLY : COW_SILHOUETTE_POLY;
}

/** Rotate and scale a normalized polygon into grid cell coordinates. */
export function transformPolygon(
  poly: readonly Pt2[],
  cx: number,
  cy: number,
  halfSpan: number,
  yawDeg: number,
): Array<[number, number]> {
  const rad = (yawDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return poly.map(([x, y]) => [cx + (x * c - y * s) * halfSpan, cy + (x * s + y * c) * halfSpan]);
}

/** Standard ray-casting point-in-polygon test. */
export function pointInPolygon(px: number, py: number, poly: ReadonlyArray<readonly [number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Rasterize a target into per-cell [ca, cb] coefficients plus a visual tag buffer.
 * - Stealth jet: PEC (ca = 0, cb = 0) — proves pure faceted geometry deflects radar!
 * - Cow: lossy high-permittivity biological tissue (epsR = 40, normalized sigma = 0.45)
 *   which reflects strongly like real hydrated bovine tissue at microwave radar frequencies.
 */
export function rasterizeStealthTarget(
  width: number,
  height: number,
  dt: number,
  targets: readonly {
    kind: TargetKind;
    cx: number;
    cy: number;
    halfSpan: number;
    yawDeg: number;
  }[],
): { ca: Float32Array; cb: Float32Array; visMat: Uint32Array } {
  const n = width * height;
  const ca = new Float32Array(n);
  const cb = new Float32Array(n);
  const visMat = new Uint32Array(n);
  ca.fill(1);
  cb.fill(dt);

  // Cow tissue (hydrated muscle at radar microwave frequencies): epsR ~ 40, lossy conductivity.
  const cowEps = 40;
  const cowSig = 0.45;
  const cowS = (cowSig * dt) / (2 * cowEps);
  const cowCa = (1 - cowS) / (1 + cowS);
  const cowCb = dt / cowEps / (1 + cowS);

  for (const t of targets) {
    const poly = transformPolygon(polygonForTarget(t.kind), t.cx, t.cy, t.halfSpan, t.yawDeg);
    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;
    for (const [x, y] of poly) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const x0 = Math.max(1, Math.floor(minX) - 1);
    const x1 = Math.min(width - 2, Math.ceil(maxX) + 1);
    const y0 = Math.max(1, Math.floor(minY) - 1);
    const y1 = Math.min(height - 2, Math.ceil(maxY) + 1);

    const rad = (-t.yawDeg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);

    for (let y = y0; y <= y1; y++) {
      const row = y * width;
      for (let x = x0; x <= x1; x++) {
        if (!pointInPolygon(x, y, poly)) continue;
        const id = row + x;
        if (t.kind === 'stealth') {
          ca[id] = 0;
          cb[id] = 0;
          visMat[id] = 1; // PEC stealth jet
        } else {
          ca[id] = cowCa;
          cb[id] = cowCb;
          // Tag white vs black Holstein spot for visual delight on the overlay/shader
          const nx = ((x - t.cx) * c - (y - t.cy) * s) / t.halfSpan;
          const ny = ((x - t.cx) * s + (y - t.cy) * c) / t.halfSpan;
          let isSpot = false;
          for (const sp of COW_SPOTS) {
            const dx = nx - sp.x;
            const dy = ny - sp.y;
            const rc = Math.cos(-sp.rot);
            const rs = Math.sin(-sp.rot);
            const ux = (dx * rc - dy * rs) / sp.rx;
            const uy = (dx * rs + dy * rc) / sp.ry;
            if (ux * ux + uy * uy <= 1) {
              isSpot = true;
              break;
            }
          }
          visMat[id] = isSpot ? 3 : 2; // 2 = white cow hide, 3 = black Holstein spot
        }
      }
    }
  }

  return { ca, cb, visMat };
}
