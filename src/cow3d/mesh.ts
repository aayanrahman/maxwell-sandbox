import holsteinObjRaw from './assets/holstein-cow.obj?raw';
import spotObjRaw from './assets/spot.obj?raw';
import { MAT_GROUND, type GridSpec } from './constants';

export interface TriMesh {
  /** Interleaved xyz vertex positions in meters (hooves/gear at y = 0, nose facing -x). */
  positions: Float32Array;
  /** Smooth per-vertex unit normals. */
  normals: Float32Array;
  /** Triangle vertex indices (length = 3 * numTriangles). */
  indices: Uint32Array;
  /** Bounding box in meters. */
  bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  };
}

function computeSmoothNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const i0 = indices[t] * 3;
    const i1 = indices[t + 1] * 3;
    const i2 = indices[t + 2] * 3;

    const ax = positions[i1] - positions[i0];
    const ay = positions[i1 + 1] - positions[i0 + 1];
    const az = positions[i1 + 2] - positions[i0 + 2];
    const bx = positions[i2] - positions[i0];
    const by = positions[i2 + 1] - positions[i0 + 1];
    const bz = positions[i2 + 2] - positions[i0 + 2];

    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;

    normals[i0] += nx;
    normals[i0 + 1] += ny;
    normals[i0 + 2] += nz;
    normals[i1] += nx;
    normals[i1 + 1] += ny;
    normals[i1 + 2] += nz;
    normals[i2] += nx;
    normals[i2 + 1] += ny;
    normals[i2 + 2] += nz;
  }

  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= len;
    normals[i + 1] /= len;
    normals[i + 2] /= len;
  }
  return normals;
}

function computeBounds(positions: Float32Array): TriMesh['bounds'] {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, maxX, minY, maxY, minZ, maxZ };
}

let cachedHolsteinMesh: TriMesh | null = null;
let cachedSpotMesh: TriMesh | null = null;

function parseObjToMesh(objRaw: string, targetLengthM: number): TriMesh {
  const rawVerts: number[] = [];
  const rawIdx: number[] = [];

  const lines = objRaw.split('\n');
  for (let l = 0; l < lines.length; l++) {
    const line = lines[l].trim();
    if (line.startsWith('v ')) {
      const p = line.split(/\s+/);
      rawVerts.push(Number(p[1]), Number(p[2]), Number(p[3]));
    } else if (line.startsWith('f ')) {
      const p = line.split(/\s+/).slice(1);
      const faceIdx = p.map((tok) => parseInt(tok.split('/')[0], 10) - 1);
      for (let k = 1; k + 1 < faceIdx.length; k++) {
        rawIdx.push(faceIdx[0], faceIdx[k], faceIdx[k + 1]);
      }
    }
  }

  let minY = Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < rawVerts.length; i += 3) {
    const y = rawVerts[i + 1];
    const z = rawVerts[i + 2];
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  const rawLen = maxZ - minZ || 1;
  const scale = targetLengthM / rawLen;
  const midZ = 0.5 * (minZ + maxZ);

  // Rotate so nose (+z) faces -x (left, facing incoming wave), hooves at y = 0
  const positions = new Float32Array(rawVerts.length);
  for (let i = 0; i < rawVerts.length; i += 3) {
    const rx = rawVerts[i];
    const ry = rawVerts[i + 1];
    const rz = rawVerts[i + 2];
    positions[i] = -(rz - midZ) * scale;
    positions[i + 1] = (ry - minY) * scale;
    positions[i + 2] = rx * scale;
  }

  const indices = new Uint32Array(rawIdx);
  const normals = computeSmoothNormals(positions, indices);
  const bounds = computeBounds(positions);
  return { positions, normals, indices, bounds };
}

/**
 * Loads the realistic CC0 Holstein dairy cow mesh (`src/cow3d/assets/holstein-cow.obj`,
 * 11,941 vertices / 20,060 triangles, CC0 1.0 from 3DAssets.dev asset 29184)
 * scaled to ~2.60 m nose-to-tail (~1.36 m at the withers), standing on y = 0, nose facing -x.
 */
export function loadHolsteinCowMesh(targetLengthM = 2.6): TriMesh {
  if (cachedHolsteinMesh && Math.abs(targetLengthM - 2.6) < 1e-6) {
    return cachedHolsteinMesh;
  }
  const mesh = parseObjToMesh(holsteinObjRaw, targetLengthM);
  if (Math.abs(targetLengthM - 2.6) < 1e-6) {
    cachedHolsteinMesh = mesh;
  }
  return mesh;
}

/**
 * Loads Keenan Crane's CC0 "Spot" cow mesh (`src/cow3d/assets/spot.obj`) as fallback.
 */
export function loadSpotCowMesh(targetLengthM = 2.0): TriMesh {
  if (cachedSpotMesh && Math.abs(targetLengthM - 2.0) < 1e-6) {
    return cachedSpotMesh;
  }
  const mesh = parseObjToMesh(spotObjRaw, targetLengthM);
  if (Math.abs(targetLengthM - 2.0) < 1e-6) {
    cachedSpotMesh = mesh;
  }
  return mesh;
}

/**
 * Builds a watertight, faceted generic stealth-fighter mesh (PEC) for a fair
 * same-band (150 MHz VHF) comparison against the cow.
 *
 * Clearly a generic faceted stealth-style body (~16.0 m long, ~11.6 m wingspan),
 * NOT real F-22/F-35 geometry or classified data.
 */
export function buildGenericStealthJetMesh(targetLengthM = 16.0): TriMesh {
  const s = targetLengthM / 16.0;
  const verts: number[] = [];
  const tris: number[] = [];

  const addV = (x: number, y: number, z: number): number => {
    const id = verts.length / 3;
    verts.push(x * s, y * s, z * s);
    return id;
  };
  const addTri = (a: number, b: number, c: number) => {
    tris.push(a, b, c);
  };
  // Helper: watertight 6-face hexahedral prism from 4 bottom + 4 top vertices (CCW when viewed from +y)
  const addSolidQuadPrism = (
    b0: [number, number, number],
    b1: [number, number, number],
    b2: [number, number, number],
    b3: [number, number, number],
    t0: [number, number, number],
    t1: [number, number, number],
    t2: [number, number, number],
    t3: [number, number, number],
  ) => {
    const vb0 = addV(...b0), vb1 = addV(...b1), vb2 = addV(...b2), vb3 = addV(...b3);
    const vt0 = addV(...t0), vt1 = addV(...t1), vt2 = addV(...t2), vt3 = addV(...t3);
    // Top
    addTri(vt0, vt1, vt2); addTri(vt0, vt2, vt3);
    // Bottom
    addTri(vb0, vb2, vb1); addTri(vb0, vb3, vb2);
    // Sides
    addTri(vb0, vb1, vt1); addTri(vb0, vt1, vt0);
    addTri(vb1, vb2, vt2); addTri(vb1, vt2, vt1);
    addTri(vb2, vb3, vt3); addTri(vb2, vt3, vt2);
    addTri(vb3, vb0, vt0); addTri(vb3, vt0, vt3);
  };

  // Centerline chined fuselage (nose at x = -8, tail at x = +8, raised y0 = 1.6 m)
  const y0 = 1.6;
  const nose = addV(-8.0, y0, 0);
  const canopyF = addV(-4.6, y0 + 0.90, 0);
  const canopyT = addV(-2.0, y0 + 1.45, 0);
  const spineM = addV(2.8, y0 + 1.05, 0);
  const tailC = addV(7.8, y0 + 0.35, 0);
  const bellyF = addV(-4.2, y0 - 0.65, 0);
  const bellyM = addV(2.2, y0 - 0.65, 0);
  const bellyR = addV(7.2, y0 - 0.40, 0);

  for (const side of [-1, 1]) {
    const chineF = addV(-4.5, y0, side * 1.15);
    const wingRootF = addV(-2.0, y0 + 0.05, side * 1.75);
    const wingRootR = addV(4.6, y0 + 0.05, side * 1.85);
    const nozzle = addV(7.8, y0, side * 1.05);

    const tri = (a: number, b: number, c: number) => {
      if (side > 0) addTri(a, b, c);
      else addTri(a, c, b);
    };

    // Upper fuselage facets (watertight)
    tri(nose, canopyF, chineF);
    tri(canopyF, canopyT, chineF);
    tri(canopyT, wingRootF, chineF);
    tri(canopyT, spineM, wingRootF);
    tri(spineM, wingRootR, wingRootF);
    tri(spineM, tailC, wingRootR);
    tri(tailC, nozzle, wingRootR);

    // Lower fuselage facets (watertight)
    tri(nose, chineF, bellyF);
    tri(bellyF, chineF, wingRootF);
    tri(bellyF, wingRootF, bellyM);
    tri(bellyM, wingRootF, wingRootR);
    tri(bellyM, wingRootR, bellyR);
    tri(bellyR, wingRootR, nozzle);
    tri(bellyR, nozzle, tailC);

    // Watertight diamond main wing slab (thickness 0.45 m at root -> 0.28 m at tip)
    const zIn = side * 1.45;
    const zOut = side * 5.85;
    const wPts: [number, number, number][] = side > 0
      ? [[-1.9, y0 - 0.22, zIn], [4.5, y0 - 0.22, zIn], [3.8, y0 - 0.14, zOut], [1.7, y0 - 0.14, zOut]]
      : [[1.7, y0 - 0.14, zOut], [3.8, y0 - 0.14, zOut], [4.5, y0 - 0.22, zIn], [-1.9, y0 - 0.22, zIn]];
    const wTop: [number, number, number][] = wPts.map(([x, y, z]) => [x, y + (Math.abs(z) < 2 ? 0.48 : 0.30), z]);
    addSolidQuadPrism(wPts[0], wPts[1], wPts[2], wPts[3], wTop[0], wTop[1], wTop[2], wTop[3]);

    // Watertight horizontal stabilator slab
    const sIn = side * 1.05;
    const sOut = side * 3.30;
    const sPts: [number, number, number][] = side > 0
      ? [[4.6, y0 - 0.16, sIn], [7.6, y0 - 0.16, sIn], [7.6, y0 - 0.12, sOut], [5.8, y0 - 0.12, sOut]]
      : [[5.8, y0 - 0.12, sOut], [7.6, y0 - 0.12, sOut], [7.6, y0 - 0.16, sIn], [4.6, y0 - 0.16, sIn]];
    const sTop: [number, number, number][] = sPts.map(([x, y, z]) => [x, y + 0.32, z]);
    addSolidQuadPrism(sPts[0], sPts[1], sPts[2], sPts[3], sTop[0], sTop[1], sTop[2], sTop[3]);

    // Watertight canted V-tail fin
    const fBaseZ = side * 1.15;
    const fTopZ = side * 2.25;
    const fThick = 0.28;
    const fPts: [number, number, number][] = [
      [4.5, y0 + 0.15, fBaseZ - fThick * 0.5],
      [7.2, y0 + 0.15, fBaseZ - fThick * 0.5],
      [7.2, y0 + 0.15, fBaseZ + fThick * 0.5],
      [4.5, y0 + 0.15, fBaseZ + fThick * 0.5],
    ];
    const fTop: [number, number, number][] = [
      [6.1, y0 + 2.35, fTopZ - fThick * 0.45],
      [7.5, y0 + 2.35, fTopZ - fThick * 0.45],
      [7.5, y0 + 2.35, fTopZ + fThick * 0.45],
      [6.1, y0 + 2.35, fTopZ + fThick * 0.45],
    ];
    addSolidQuadPrism(fPts[0], fPts[1], fPts[2], fPts[3], fTop[0], fTop[1], fTop[2], fTop[3]);
  }

  const positions = new Float32Array(verts);
  const indices = new Uint32Array(tris);
  const normals = computeSmoothNormals(positions, indices);
  const bounds = computeBounds(positions);
  return { positions, normals, indices, bounds };
}

export interface VoxelizedMeshScene {
  material: Uint8Array;
  targetCellCount: number;
  groundCellCount: number;
  bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  };
}

/**
 * Voxelizes a closed triangle mesh into a 3D FDTD material grid using exact
 * z-ray parity (Jordan curve test on projected XY triangles) plus optional
 * aspect-angle yaw rotation around Y.
 */
export function voxelizeTriMesh(
  mesh: TriMesh,
  spec: GridSpec,
  targetMatId: number,
  yawRad = 0,
  includeGround = true,
): VoxelizedMeshScene {
  const { nx, ny, nz, dx } = spec;
  const material = new Uint8Array(nx * ny * nz);

  const domW = nx * dx;
  const domH = ny * dx;
  const domD = nz * dx;
  const cx = includeGround ? domW * 0.52 : domW * 0.54;
  const cz = domD * 0.5;
  const groundCells = includeGround ? Math.max(2, Math.round((domH * 0.05) / dx)) : 0;
  const meshMidY = 0.5 * (mesh.bounds.minY + mesh.bounds.maxY);
  const yOffset = includeGround ? groundCells * dx : domH * 0.5 - meshMidY;

  let groundCellCount = 0;
  if (groundCells > 0) {
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < groundCells; j++) {
        for (let i = 0; i < nx; i++) {
          material[i + nx * (j + ny * k)] = MAT_GROUND;
          groundCellCount++;
        }
      }
    }
  }

  // Transform mesh vertices by yawRad around Y and shift into grid coordinates
  const cosY = Math.cos(yawRad);
  const sinY = Math.sin(yawRad);
  const vCount = mesh.positions.length / 3;
  const tx = new Float32Array(vCount);
  const ty = new Float32Array(vCount);
  const tz = new Float32Array(vCount);

  for (let v = 0; v < vCount; v++) {
    const x = mesh.positions[v * 3];
    const y = mesh.positions[v * 3 + 1];
    const z = mesh.positions[v * 3 + 2];
    tx[v] = (x * cosY + z * sinY + cx) / dx;
    ty[v] = (y + yOffset) / dx;
    tz[v] = (-x * sinY + z * cosY + cz) / dx;
  }

  // For each (i, j) column, collect z-intersections of all triangles covering (i+0.5, j+0.5)
  const colLists: number[][] = new Array(nx * ny);
  const idx = mesh.indices;

  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t];
    const b = idx[t + 1];
    const c = idx[t + 2];

    const x0 = tx[a];
    const y0 = ty[a];
    const z0 = tz[a];
    const x1 = tx[b];
    const y1 = ty[b];
    const z1 = tz[b];
    const x2 = tx[c];
    const y2 = ty[c];
    const z2 = tz[c];

    const iMin = Math.max(1, Math.floor(Math.min(x0, x1, x2)));
    const iMax = Math.min(nx - 2, Math.ceil(Math.max(x0, x1, x2)));
    const jMin = Math.max(groundCells, Math.floor(Math.min(y0, y1, y2)));
    const jMax = Math.min(ny - 2, Math.ceil(Math.max(y0, y1, y2)));

    const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (Math.abs(denom) < 1e-8) continue;
    const invD = 1 / denom;

    for (let j = jMin; j <= jMax; j++) {
      const py = j + 0.5;
      for (let i = iMin; i <= iMax; i++) {
        const px = i + 0.5;
        const w0 = ((y1 - y2) * (px - x2) + (x2 - x1) * (py - y2)) * invD;
        if (w0 < -1e-5) continue;
        const w1 = ((y2 - y0) * (px - x2) + (x0 - x2) * (py - y2)) * invD;
        if (w1 < -1e-5) continue;
        const w2 = 1 - w0 - w1;
        if (w2 < -1e-5) continue;

        const zHit = w0 * z0 + w1 * z1 + w2 * z2;
        const col = j * nx + i;
        let list = colLists[col];
        if (!list) {
          list = [];
          colLists[col] = list;
        }
        list.push(zHit);
      }
    }
  }

  let targetCellCount = 0;
  let minX = nx;
  let maxX = -1;
  let minY = ny;
  let maxY = -1;
  let minZ = nz;
  let maxZ = -1;

  for (let j = groundCells; j < ny - 1; j++) {
    for (let i = 1; i < nx - 1; i++) {
      const list = colLists[j * nx + i];
      if (!list || list.length === 0) continue;
      list.sort((a, b) => a - b);

      // Pair intersections for solid interior; also mark surface voxels for thin wings/fins
      if (list.length >= 2) {
        for (let p = 0; p + 1 < list.length; p += 2) {
          const k0 = Math.max(1, Math.floor(list[p]));
          const k1 = Math.min(nz - 2, Math.ceil(list[p + 1]));
          for (let k = k0; k <= k1; k++) {
            const cell = i + nx * (j + ny * k);
            if (material[cell] !== targetMatId) {
              material[cell] = targetMatId;
              targetCellCount++;
              if (i < minX) minX = i;
              if (i > maxX) maxX = i;
              if (j < minY) minY = j;
              if (j > maxY) maxY = j;
              if (k < minZ) minZ = k;
              if (k > maxZ) maxZ = k;
            }
          }
        }
      } else {
        const k = Math.max(1, Math.min(nz - 2, Math.round(list[0])));
        const cell = i + nx * (j + ny * k);
        if (material[cell] !== targetMatId) {
          material[cell] = targetMatId;
          targetCellCount++;
          if (i < minX) minX = i;
          if (i > maxX) maxX = i;
          if (j < minY) minY = j;
          if (j > maxY) maxY = j;
          if (k < minZ) minZ = k;
          if (k > maxZ) maxZ = k;
        }
      }
    }
  }

  return {
    material,
    targetCellCount,
    groundCellCount,
    bounds: { minX, maxX, minY, maxY, minZ, maxZ },
  };
}
