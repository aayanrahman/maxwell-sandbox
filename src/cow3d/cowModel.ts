import { MAT_AIR, MAT_COW, MAT_GROUND, type GridSpec } from './constants';

/**
 * Procedural 3D Signed Distance Field (SDF) for a full-size (~2.4 m long)
 * realistic cow standing on a ground plane, facing -x (head into the oncoming
 * plane wave, matching the ANSYS CFD cow meme orientation).
 *
 * Local cow coordinates (in meters):
 *   x: -1.25 (snout) .. +1.15 (tail/rump), ~2.4 m total length
 *   y:  0.00 (hooves on ground plane) .. +1.52 (horns)
 *   z:  left-right symmetry (0 = centerline)
 */

function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

function sdSphere(px: number, py: number, pz: number, cx: number, cy: number, cz: number, r: number): number {
  return Math.hypot(px - cx, py - cy, pz - cz) - r;
}

function sdEllipsoid(
  px: number,
  py: number,
  pz: number,
  cx: number,
  cy: number,
  cz: number,
  rx: number,
  ry: number,
  rz: number,
): number {
  const dx = (px - cx) / rx;
  const dy = (py - cy) / ry;
  const dz = (pz - cz) / rz;
  const k0 = Math.hypot(dx, dy, dz);
  if (k0 < 1e-6) return -Math.min(rx, ry, rz);
  const k1 = Math.hypot(dx / rx, dy / ry, dz / rz);
  return (k0 * (k0 - 1.0)) / k1;
}

function sdCapsule(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  r: number,
): number {
  const pax = px - ax;
  const pay = py - ay;
  const paz = pz - az;
  const bax = bx - ax;
  const bay = by - ay;
  const baz = bz - az;
  const baLenSq = bax * bax + bay * bay + baz * baz;
  const h = baLenSq > 1e-12 ? Math.max(0, Math.min(1, (pax * bax + pay * bay + paz * baz) / baLenSq)) : 0;
  return Math.hypot(pax - bax * h, pay - bay * h, paz - baz * h) - r;
}

/**
 * Evaluates the full-size cow SDF in local meters (hooves at y = 0, facing -x).
 * Negative values are inside the cow.
 */
export function cowSdf(x: number, y: number, z: number): number {
  const az = Math.abs(z);

  // Barrel torso & ribcage
  const torso = sdEllipsoid(x, y, z, 0.10, 0.92, 0.0, 0.78, 0.42, 0.40);
  // Broad chest / dewlap
  const chest = sdEllipsoid(x, y, z, -0.44, 0.88, 0.0, 0.36, 0.38, 0.34);
  let d = smin(torso, chest, 0.18);

  // Hindquarters / rump
  const rump = sdEllipsoid(x, y, z, 0.68, 0.96, 0.0, 0.36, 0.37, 0.37);
  d = smin(d, rump, 0.18);

  // Muscled neck angling forward-up to head
  const neck = sdCapsule(x, y, z, -0.52, 0.98, 0.0, -0.84, 1.18, 0.0, 0.22);
  d = smin(d, neck, 0.15);

  // Head cranium
  const head = sdEllipsoid(x, y, z, -0.96, 1.24, 0.0, 0.26, 0.22, 0.20);
  d = smin(d, head, 0.10);

  // Tapered cow muzzle / snout facing -x
  const snout = sdEllipsoid(x, y, z, -1.19, 1.12, 0.0, 0.18, 0.15, 0.16);
  d = smin(d, snout, 0.08);

  // Outward-angled ears
  const ear = sdCapsule(x, y, az, -0.86, 1.32, 0.17, -0.80, 1.37, 0.38, 0.06);
  d = smin(d, ear, 0.04);

  // Curved horns on top of forehead
  const horn = sdCapsule(x, y, az, -0.88, 1.40, 0.12, -0.82, 1.54, 0.25, 0.042);
  d = Math.min(d, horn);

  // Front legs (upper + lower + hooves)
  const frontUpper = sdCapsule(x, y, az, -0.42, 0.72, 0.22, -0.45, 0.36, 0.23, 0.115);
  const frontLower = sdCapsule(x, y, az, -0.45, 0.36, 0.23, -0.47, 0.05, 0.24, 0.082);
  d = smin(d, smin(frontUpper, frontLower, 0.05), 0.10);

  // Hind legs (thigh + hock + lower + hooves)
  const backUpper = sdCapsule(x, y, az, 0.62, 0.74, 0.24, 0.70, 0.40, 0.25, 0.135);
  const backLower = sdCapsule(x, y, az, 0.70, 0.40, 0.25, 0.66, 0.05, 0.25, 0.085);
  d = smin(d, smin(backUpper, backLower, 0.05), 0.10);

  // Udder underneath rear belly
  const udder = sdSphere(x, y, z, 0.38, 0.50, 0.0, 0.18);
  d = smin(d, udder, 0.06);

  // Tail hanging down behind rump
  const tail = sdCapsule(x, y, z, 0.96, 1.00, 0.0, 1.10, 0.44, 0.0, 0.045);
  const tuft = sdSphere(x, y, z, 1.11, 0.39, 0.0, 0.07);
  d = smin(d, Math.min(tail, tuft), 0.04);

  return d;
}

export interface VoxelizedScene {
  material: Uint8Array;
  cowCellCount: number;
  groundCellCount: number;
  cowBounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  };
}

/**
 * Voxelizes the 2.4 m cow and ground plane into the 3D FDTD material grid
 * (indexed as idx = x + nx * (y + ny * z)).
 */
export function voxelizeCowScene(spec: GridSpec): VoxelizedScene {
  const { nx, ny, nz, dx } = spec;
  const material = new Uint8Array(nx * ny * nz);

  const domW = nx * dx;
  const domD = nz * dx;
  const cx = domW * 0.52;
  const cz = domD * 0.5;
  const groundCells = Math.max(2, Math.round(0.16 / dx)); // ~16 cm ground slab at bottom
  const cowBaseY = groundCells * dx;

  let cowCellCount = 0;
  let groundCellCount = 0;
  let minX = nx;
  let maxX = -1;
  let minY = ny;
  let maxY = -1;
  let minZ = nz;
  let maxZ = -1;

  for (let k = 0; k < nz; k++) {
    const lz = (k + 0.5) * dx - cz;
    for (let j = 0; j < ny; j++) {
      const wy = (j + 0.5) * dx;
      const ly = wy - cowBaseY;
      for (let i = 0; i < nx; i++) {
        const lx = (i + 0.5) * dx - cx;
        const idx = i + nx * (j + ny * k);

        if (j < groundCells) {
          material[idx] = MAT_GROUND;
          groundCellCount++;
          continue;
        }

        if (ly >= -0.02 && ly <= 1.65 && lx >= -1.45 && lx <= 1.25 && Math.abs(lz) <= 0.55) {
          if (cowSdf(lx, ly, lz) <= 0) {
            material[idx] = MAT_COW;
            cowCellCount++;
            if (i < minX) minX = i;
            if (i > maxX) maxX = i;
            if (j < minY) minY = j;
            if (j > maxY) maxY = j;
            if (k < minZ) minZ = k;
            if (k > maxZ) maxZ = k;
            continue;
          }
        }

        material[idx] = MAT_AIR;
      }
    }
  }

  return {
    material,
    cowCellCount,
    groundCellCount,
    cowBounds: { minX, maxX, minY, maxY, minZ, maxZ },
  };
}
