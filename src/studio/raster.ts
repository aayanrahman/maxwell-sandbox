import { findMaterial, studioMaterialWord } from './materials';
import type { GridFit, PortSpec, StudioProject, StudioShape } from './types';

/**
 * Fit a Studio project's physical domain (in mm) into a grid of at most `maxCells`
 * on the longest side, aligned to multiples of 16 for WebGPU 16x16 workgroups.
 */
export function fitStudioGrid(
  domainMm: { width: number; height: number },
  maxCells: number,
  pmlOverride?: number,
): GridFit {
  const cap = Math.max(96, Math.round(maxCells / 16) * 16);
  const pml = pmlOverride ?? Math.min(20, Math.max(10, Math.floor(cap / 20)));
  const avail = Math.max(48, cap - 2 * pml);
  const aspect = domainMm.width / Math.max(domainMm.height, 1e-3);

  let interiorW: number;
  let interiorH: number;
  if (aspect >= 1) {
    interiorW = avail;
    interiorH = Math.max(32, Math.round(avail / aspect));
  } else {
    interiorH = avail;
    interiorW = Math.max(32, Math.round(avail * aspect));
  }

  const width = Math.max(64, Math.ceil((interiorW + 2 * pml) / 16) * 16);
  const height = Math.max(64, Math.ceil((interiorH + 2 * pml) / 16) * 16);
  const usableW = width - 2 * pml;
  const usableH = height - 2 * pml;
  const dxMm = Math.max(domainMm.width / usableW, domainMm.height / usableH);
  const actualW = domainMm.width / dxMm;
  const actualH = domainMm.height / dxMm;
  const originX = pml + (usableW - actualW) * 0.5;
  const originY = pml + (usableH - actualH) * 0.5;

  return {
    width,
    height,
    pml,
    dxMm,
    originX,
    originY,
    interiorW: actualW,
    interiorH: actualH,
  };
}

export function mmToCell(fit: GridFit, xMm: number, yMm: number): { x: number; y: number } {
  return {
    x: fit.originX + xMm / fit.dxMm,
    y: fit.originY + yMm / fit.dxMm,
  };
}

export function cellToMm(fit: GridFit, cx: number, cy: number): { x: number; y: number } {
  return {
    x: (cx - fit.originX) * fit.dxMm,
    y: (cy - fit.originY) * fit.dxMm,
  };
}

/** Rasterize all visible shapes of a StudioProject into the solver's u32 material buffer. */
export function rasterizeStudioProject(project: StudioProject, fit: GridFit): Uint32Array {
  const mat = new Uint32Array(fit.width * fit.height);
  for (const shape of project.shapes) {
    if (!shape.visible) continue;
    const m = findMaterial(shape.materialId, project.customMaterials);
    const word = studioMaterialWord(m, fit.dxMm);
    rasterizeShape(mat, fit, shape, word);
  }
  return mat;
}

function rasterizeShape(mat: Uint32Array, fit: GridFit, shape: StudioShape, word: number) {
  switch (shape.kind) {
    case 'rect':
      rasterRect(mat, fit, shape.x, shape.y, shape.w, shape.h, shape.rotationDeg, word);
      break;
    case 'circle':
      rasterCircle(mat, fit, shape.x, shape.y, shape.r, word);
      break;
    case 'wire':
      rasterWire(mat, fit, shape.x1, shape.y1, shape.x2, shape.y2, shape.thickness, shape.rotationDeg, word);
      break;
    case 'polygon':
      rasterPolygon(mat, fit, shape.points, shape.rotationDeg, word);
      break;
    case 'arc':
      rasterArc(
        mat,
        fit,
        shape.x,
        shape.y,
        shape.radius,
        shape.thickness,
        shape.startDeg + shape.rotationDeg,
        shape.endDeg + shape.rotationDeg,
        word,
      );
      break;
  }
}

function rasterRect(
  mat: Uint32Array,
  fit: GridFit,
  cxMm: number,
  cyMm: number,
  wMm: number,
  hMm: number,
  rotDeg: number,
  word: number,
) {
  const c = mmToCell(fit, cxMm, cyMm);
  const hw = (Math.abs(wMm) / fit.dxMm) * 0.5;
  const hh = (Math.abs(hMm) / fit.dxMm) * 0.5;
  const rad = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const boundX = Math.abs(hw * cos) + Math.abs(hh * sin);
  const boundY = Math.abs(hw * sin) + Math.abs(hh * cos);

  const x0 = Math.max(0, Math.floor(c.x - boundX));
  const x1 = Math.min(fit.width - 1, Math.ceil(c.x + boundX));
  const y0 = Math.max(0, Math.floor(c.y - boundY));
  const y1 = Math.min(fit.height - 1, Math.ceil(c.y + boundY));

  for (let y = y0; y <= y1; y++) {
    const dy = y - c.y;
    const row = y * fit.width;
    for (let x = x0; x <= x1; x++) {
      const dx = x - c.x;
      // Rotate into local rect frame
      const lx = dx * cos + dy * sin;
      const ly = -dx * sin + dy * cos;
      if (Math.abs(lx) <= hw && Math.abs(ly) <= hh) {
        mat[row + x] = word;
      }
    }
  }
}

function rasterCircle(mat: Uint32Array, fit: GridFit, cxMm: number, cyMm: number, rMm: number, word: number) {
  const c = mmToCell(fit, cxMm, cyMm);
  const r = Math.max(0.5, Math.abs(rMm) / fit.dxMm);
  const r2 = r * r;
  const x0 = Math.max(0, Math.floor(c.x - r));
  const x1 = Math.min(fit.width - 1, Math.ceil(c.x + r));
  const y0 = Math.max(0, Math.floor(c.y - r));
  const y1 = Math.min(fit.height - 1, Math.ceil(c.y + r));

  for (let y = y0; y <= y1; y++) {
    const dy = y - c.y;
    const row = y * fit.width;
    for (let x = x0; x <= x1; x++) {
      const dx = x - c.x;
      if (dx * dx + dy * dy <= r2) {
        mat[row + x] = word;
      }
    }
  }
}

function rasterWire(
  mat: Uint32Array,
  fit: GridFit,
  x1Mm: number,
  y1Mm: number,
  x2Mm: number,
  y2Mm: number,
  thickMm: number,
  rotDeg: number,
  word: number,
) {
  const mx = (x1Mm + x2Mm) * 0.5;
  const my = (y1Mm + y2Mm) * 0.5;
  const p1 = rotatePoint(x1Mm, y1Mm, mx, my, rotDeg);
  const p2 = rotatePoint(x2Mm, y2Mm, mx, my, rotDeg);
  const a = mmToCell(fit, p1.x, p1.y);
  const b = mmToCell(fit, p2.x, p2.y);
  const r = Math.max(0.55, (Math.abs(thickMm) / fit.dxMm) * 0.5);
  const r2 = r * r;

  const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - r));
  const x1 = Math.min(fit.width - 1, Math.ceil(Math.max(a.x, b.x) + r));
  const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - r));
  const y1 = Math.min(fit.height - 1, Math.ceil(Math.max(a.y, b.y) + r));

  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const ab2 = abx * abx + aby * aby;

  for (let y = y0; y <= y1; y++) {
    const row = y * fit.width;
    for (let x = x0; x <= x1; x++) {
      const apx = x - a.x;
      const apy = y - a.y;
      const t = ab2 > 1e-8 ? Math.min(1, Math.max(0, (apx * abx + apy * aby) / ab2)) : 0;
      const dx = apx - abx * t;
      const dy = apy - aby * t;
      if (dx * dx + dy * dy <= r2) {
        mat[row + x] = word;
      }
    }
  }
}

function rasterPolygon(
  mat: Uint32Array,
  fit: GridFit,
  points: ReadonlyArray<readonly [number, number]>,
  rotDeg: number,
  word: number,
) {
  if (points.length < 3) return;
  let cx = 0;
  let cy = 0;
  for (const [px, py] of points) {
    cx += px;
    cy += py;
  }
  cx /= points.length;
  cy /= points.length;

  const verts = points.map(([px, py]) => {
    const r = rotatePoint(px, py, cx, cy, rotDeg);
    return mmToCell(fit, r.x, r.y);
  });

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const v of verts) {
    minX = Math.min(minX, v.x);
    maxX = Math.max(maxX, v.x);
    minY = Math.min(minY, v.y);
    maxY = Math.max(maxY, v.y);
  }
  const x0 = Math.max(0, Math.floor(minX));
  const x1 = Math.min(fit.width - 1, Math.ceil(maxX));
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(fit.height - 1, Math.ceil(maxY));

  for (let y = y0; y <= y1; y++) {
    const row = y * fit.width;
    for (let x = x0; x <= x1; x++) {
      if (pointInPoly(x, y, verts)) mat[row + x] = word;
    }
  }
}

function rasterArc(
  mat: Uint32Array,
  fit: GridFit,
  cxMm: number,
  cyMm: number,
  radiusMm: number,
  thickMm: number,
  startDeg: number,
  endDeg: number,
  word: number,
) {
  const c = mmToCell(fit, cxMm, cyMm);
  const rMid = Math.max(1, Math.abs(radiusMm) / fit.dxMm);
  const halfT = Math.max(0.55, (Math.abs(thickMm) / fit.dxMm) * 0.5);
  const rIn = Math.max(0, rMid - halfT);
  const rOut = rMid + halfT;
  const rIn2 = rIn * rIn;
  const rOut2 = rOut * rOut;

  let sweep = endDeg - startDeg;
  if (Math.abs(sweep) >= 360) sweep = 360;
  const startNorm = normDeg(startDeg);

  const x0 = Math.max(0, Math.floor(c.x - rOut));
  const x1 = Math.min(fit.width - 1, Math.ceil(c.x + rOut));
  const y0 = Math.max(0, Math.floor(c.y - rOut));
  const y1 = Math.min(fit.height - 1, Math.ceil(c.y + rOut));

  for (let y = y0; y <= y1; y++) {
    const dy = y - c.y;
    const row = y * fit.width;
    for (let x = x0; x <= x1; x++) {
      const dx = x - c.x;
      const d2 = dx * dx + dy * dy;
      if (d2 < rIn2 || d2 > rOut2) continue;
      if (sweep >= 359.99) {
        mat[row + x] = word;
        continue;
      }
      const ang = normDeg((Math.atan2(dy, dx) * 180) / Math.PI);
      const rel = sweep >= 0 ? normDeg(ang - startNorm) : normDeg(startNorm - ang);
      if (rel <= Math.abs(sweep) + 1e-4) {
        mat[row + x] = word;
      }
    }
  }
}

export function rotatePoint(x: number, y: number, cx: number, cy: number, deg: number): { x: number; y: number } {
  if (!deg) return { x, y };
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = x - cx;
  const dy = y - cy;
  return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
}

function normDeg(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

function pointInPoly(x: number, y: number, verts: ReadonlyArray<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
    const xi = verts[i].x;
    const yi = verts[i].y;
    const xj = verts[j].x;
    const yj = verts[j].y;
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Compute the list of integer grid cells belonging to a port, with normalized transverse weights. */
export interface PortCell {
  i: number;
  j: number;
  weight: number;
}

export function resolvePortCells(port: PortSpec, fit: GridFit, material?: Uint32Array): PortCell[] {
  const center = mmToCell(fit, port.x, port.y);
  const halfLenCells = (Math.max(0, port.lengthMm) / fit.dxMm) * 0.5;
  const cells: PortCell[] = [];

  if (halfLenCells < 0.75) {
    const i = Math.max(1, Math.min(fit.width - 2, Math.round(center.x)));
    const j = Math.max(1, Math.min(fit.height - 2, Math.round(center.y)));
    cells.push({ i, j, weight: 1 });
    return cells;
  }

  const rad = (port.angleDeg * Math.PI) / 180;
  const ux = Math.cos(rad);
  const uy = Math.sin(rad);
  const steps = Math.max(2, Math.round(halfLenCells * 2));
  const seen = new Set<number>();

  for (let k = 0; k <= steps; k++) {
    const u = k / steps; // 0..1 across the port span
    const s = (u - 0.5) * 2 * halfLenCells;
    const i = Math.max(1, Math.min(fit.width - 2, Math.round(center.x + ux * s)));
    const j = Math.max(1, Math.min(fit.height - 2, Math.round(center.y + uy * s)));
    const id = j * fit.width + i;
    if (seen.has(id)) continue;
    // Skip PEC cells so a waveguide port spanning wall-to-wall cleanly stops at the inner face
    if (material && (material[id] & 0xff) === 1) continue;
    seen.add(id);
    const w = port.profile === 'sin' ? Math.sin(Math.PI * Math.max(0.02, Math.min(0.98, u))) : 1;
    cells.push({ i, j, weight: w });
  }

  if (cells.length === 0) {
    const i = Math.max(1, Math.min(fit.width - 2, Math.round(center.x)));
    const j = Math.max(1, Math.min(fit.height - 2, Math.round(center.y)));
    cells.push({ i, j, weight: 1 });
  }
  return cells;
}

/** Bounding box of a shape in mm (for selection handles & hit testing). */
export function shapeBoundsMm(shape: StudioShape): { cx: number; cy: number; minX: number; maxX: number; minY: number; maxY: number } {
  switch (shape.kind) {
    case 'rect': {
      const rad = (shape.rotationDeg * Math.PI) / 180;
      const hw = Math.abs(shape.w) * 0.5;
      const hh = Math.abs(shape.h) * 0.5;
      const bx = Math.abs(hw * Math.cos(rad)) + Math.abs(hh * Math.sin(rad));
      const by = Math.abs(hw * Math.sin(rad)) + Math.abs(hh * Math.cos(rad));
      return { cx: shape.x, cy: shape.y, minX: shape.x - bx, maxX: shape.x + bx, minY: shape.y - by, maxY: shape.y + by };
    }
    case 'circle':
      return {
        cx: shape.x,
        cy: shape.y,
        minX: shape.x - shape.r,
        maxX: shape.x + shape.r,
        minY: shape.y - shape.r,
        maxY: shape.y + shape.r,
      };
    case 'wire': {
      const cx = (shape.x1 + shape.x2) * 0.5;
      const cy = (shape.y1 + shape.y2) * 0.5;
      const p1 = rotatePoint(shape.x1, shape.y1, cx, cy, shape.rotationDeg);
      const p2 = rotatePoint(shape.x2, shape.y2, cx, cy, shape.rotationDeg);
      const pad = Math.max(1.5, shape.thickness * 0.5);
      return {
        cx,
        cy,
        minX: Math.min(p1.x, p2.x) - pad,
        maxX: Math.max(p1.x, p2.x) + pad,
        minY: Math.min(p1.y, p2.y) - pad,
        maxY: Math.max(p1.y, p2.y) + pad,
      };
    }
    case 'polygon': {
      let cx = 0;
      let cy = 0;
      for (const [px, py] of shape.points) {
        cx += px;
        cy += py;
      }
      cx /= Math.max(1, shape.points.length);
      cy /= Math.max(1, shape.points.length);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const [px, py] of shape.points) {
        const r = rotatePoint(px, py, cx, cy, shape.rotationDeg);
        minX = Math.min(minX, r.x);
        maxX = Math.max(maxX, r.x);
        minY = Math.min(minY, r.y);
        maxY = Math.max(maxY, r.y);
      }
      return { cx, cy, minX, maxX, minY, maxY };
    }
    case 'arc': {
      const r = shape.radius + shape.thickness * 0.5;
      return { cx: shape.x, cy: shape.y, minX: shape.x - r, maxX: shape.x + r, minY: shape.y - r, maxY: shape.y + r };
    }
  }
}
