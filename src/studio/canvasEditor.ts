import { findMaterial, lambdaMm } from './materials';
import { cellToMm, mmToCell, rotatePoint, shapeBoundsMm } from './raster';
import type { GridFit, PortSpec, ProbeSpec, StudioProject, StudioShape } from './types';

export type Selection =
  | { kind: 'shape'; id: string }
  | { kind: 'port'; id: string }
  | { kind: 'probe'; id: string }
  | null;

type DragMode =
  | { type: 'move-shape'; id: string; startMm: { x: number; y: number }; orig: StudioShape }
  | { type: 'resize-rect'; id: string; corner: 'nw' | 'ne' | 'se' | 'sw'; orig: Extract<StudioShape, { kind: 'rect' }> }
  | { type: 'resize-circle'; id: string; orig: Extract<StudioShape, { kind: 'circle' }> }
  | { type: 'resize-wire'; id: string; end: 1 | 2; orig: Extract<StudioShape, { kind: 'wire' }> }
  | { type: 'rotate-shape'; id: string; cx: number; cy: number; startAngle: number; origRot: number }
  | { type: 'move-port'; id: string; offsetMm: { x: number; y: number } }
  | { type: 'move-probe'; id: string; offsetMm: { x: number; y: number } };

export interface CanvasEditorHost {
  getProject: () => StudioProject;
  getFit: () => GridFit;
  getSelection: () => Selection;
  setSelection: (sel: Selection) => void;
  onGeometryLiveChange: () => void;
  onCommitHistory: () => void;
  onDropPaletteItem: (itemType: string, xMm: number, yMm: number) => void;
}

/**
 * Crisp high-DPI interactive CAD overlay synchronized pixel-for-pixel with the
 * GPU FDTD canvas. Renders mm grid + λ scale bar, translucent material tints +
 * metallic outlines, port badges, selection handles, and direct drag/resize/rotate.
 */
export class StudioCanvasEditor {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly host: CanvasEditorHost;
  private drag: DragMode | null = null;
  private hoverMm: { x: number; y: number } | null = null;
  private showGrid = true;
  private showLabels = true;

  constructor(canvas: HTMLCanvasElement, host: CanvasEditorHost) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D overlay canvas unavailable');
    this.ctx = ctx;
    this.host = host;

    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('dragover', this.onDragOver);
    this.canvas.addEventListener('drop', this.onDrop);
  }

  setGridVisible(v: boolean) {
    this.showGrid = v;
  }

  dispose() {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('dragover', this.onDragOver);
    this.canvas.removeEventListener('drop', this.onDrop);
  }

  /** Map CSS viewport coordinates relative to canvas into physical mm coordinates. */
  clientToMm(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const fit = this.host.getFit();
    const cx = ((clientX - rect.left) / Math.max(1, rect.width)) * fit.width;
    const cy = ((clientY - rect.top) / Math.max(1, rect.height)) * fit.height;
    return cellToMm(fit, cx, cy);
  }

  /** Map physical mm coordinates into CSS pixel coordinates on the overlay canvas. */
  mmToCss(xMm: number, yMm: number): { x: number; y: number } {
    const fit = this.host.getFit();
    const cell = mmToCell(fit, xMm, yMm);
    const w = this.canvas.clientWidth || 1;
    const h = this.canvas.clientHeight || 1;
    return {
      x: (cell.x / fit.width) * w,
      y: (cell.y / fit.height) * h,
    };
  }

  private snap(v: number, free: boolean): number {
    if (free) return Math.round(v * 10) / 10;
    const step = Math.max(0.25, this.host.getProject().snapMm);
    return Math.round(v / step) * step;
  }

  private pxPerMm(): number {
    const fit = this.host.getFit();
    const w = this.canvas.clientWidth || 1;
    return w / (fit.width * fit.dxMm);
  }

  render() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.floor(this.canvas.clientWidth));
    const h = Math.max(2, Math.floor(this.canvas.clientHeight));
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const project = this.host.getProject();
    const fit = this.host.getFit();
    const sel = this.host.getSelection();

    // 1. Subtle PML boundary frame & snap grid in mm
    const topLeft = this.mmToCss(0, 0);
    const botRight = this.mmToCss(project.domainMm.width, project.domainMm.height);

    // Subtle CPML veil outside the interior domain
    ctx.fillStyle = 'rgba(5, 7, 12, 0.42)';
    ctx.fillRect(0, 0, w, Math.max(0, topLeft.y));
    ctx.fillRect(0, botRight.y, w, Math.max(0, h - botRight.y));
    ctx.fillRect(0, topLeft.y, Math.max(0, topLeft.x), botRight.y - topLeft.y);
    ctx.fillRect(botRight.x, topLeft.y, Math.max(0, w - botRight.x), botRight.y - topLeft.y);

    if (this.showGrid) {
      this.drawMmGrid(ctx, project, topLeft, botRight);
    }

    // Crisp domain boundary (inner CPML face)
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(topLeft.x + 0.5, topLeft.y + 0.5, botRight.x - topLeft.x, botRight.y - topLeft.y);
    ctx.setLineDash([]);

    // 2. Render Shapes with crisp translucent fills & sharp CAD outlines
    for (const shape of project.shapes) {
      if (!shape.visible) continue;
      const isSelected = sel?.kind === 'shape' && sel.id === shape.id;
      this.drawShape(ctx, shape, project, isSelected);
    }

    // 3. Render Ports
    for (let i = 0; i < project.ports.length; i++) {
      const port = project.ports[i];
      const isSelected = sel?.kind === 'port' && sel.id === port.id;
      this.drawPort(ctx, port, i, isSelected);
    }

    // 4. Render Probes (Advanced)
    for (const probe of project.probes) {
      const isSelected = sel?.kind === 'probe' && sel.id === probe.id;
      this.drawProbe(ctx, probe, isSelected);
    }

    // 5. Render Selection Handles & Live Dimension Callout
    if (sel?.kind === 'shape') {
      const shape = project.shapes.find((s) => s.id === sel.id);
      if (shape && shape.visible) {
        this.drawSelectionHandles(ctx, shape, project.activeFreqGhz);
      }
    }

    // 6. Scale bar (mm & λ0) in bottom-left inside interior
    this.drawScaleBar(ctx, project, fit, w, h);
  }

  private drawMmGrid(
    ctx: CanvasRenderingContext2D,
    project: StudioProject,
    tl: { x: number; y: number },
    br: { x: number; y: number },
  ) {
    const pxMm = this.pxPerMm();
    // Pick a clean readable grid spacing (10, 20, 50, 100, 500 mm)
    const candidates = [2, 5, 10, 20, 25, 50, 100, 250, 500, 1000];
    const major = candidates.find((c) => c * pxMm >= 54) ?? 1000;

    ctx.save();
    ctx.beginPath();
    ctx.rect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
    ctx.clip();

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = major; x < project.domainMm.width; x += major) {
      const px = this.mmToCss(x, 0).x;
      ctx.moveTo(Math.round(px) + 0.5, tl.y);
      ctx.lineTo(Math.round(px) + 0.5, br.y);
    }
    for (let y = major; y < project.domainMm.height; y += major) {
      const py = this.mmToCss(0, y).y;
      ctx.moveTo(tl.x, Math.round(py) + 0.5);
      ctx.lineTo(br.x, Math.round(py) + 0.5);
    }
    ctx.stroke();

    // Subtle ruler ticks along top edge
    ctx.fillStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.font = '9.5px ui-monospace, "SFMono-Regular", Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let x = major; x < project.domainMm.width - major * 0.3; x += major) {
      const px = this.mmToCss(x, 0).x;
      ctx.fillText(`${x}`, px, tl.y + 4);
    }
    ctx.restore();
  }

  private drawShape(ctx: CanvasRenderingContext2D, shape: StudioShape, project: StudioProject, selected: boolean) {
    const mat = findMaterial(shape.materialId, project.customMaterials);
    const isMetal = mat.kind === 'pec';
    const isAir = mat.kind === 'air';

    ctx.save();
    if (isMetal) {
      ctx.fillStyle = 'rgba(203, 213, 225, 0.82)';
      ctx.strokeStyle = selected ? '#38bdf8' : 'rgba(241, 245, 249, 0.95)';
    } else if (isAir) {
      ctx.fillStyle = 'rgba(5, 7, 12, 0.25)';
      ctx.strokeStyle = selected ? '#38bdf8' : 'rgba(148, 163, 184, 0.55)';
      ctx.setLineDash([4, 3]);
    } else {
      ctx.fillStyle = hexAlpha(mat.color, 0.22);
      ctx.strokeStyle = selected ? '#7dd3fc' : hexAlpha(mat.color, 0.82);
    }
    ctx.lineWidth = selected ? 2 : 1.25;

    if (shape.kind === 'rect') {
      const c = this.mmToCss(shape.x, shape.y);
      const pxMmX = (this.mmToCss(shape.x + 1, shape.y).x - c.x);
      const pxMmY = (this.mmToCss(shape.x, shape.y + 1).y - c.y);
      const pw = Math.abs(shape.w) * pxMmX;
      const ph = Math.abs(shape.h) * pxMmY;
      ctx.translate(c.x, c.y);
      ctx.rotate((shape.rotationDeg * Math.PI) / 180);
      ctx.fillRect(-pw * 0.5, -ph * 0.5, pw, ph);
      ctx.strokeRect(-pw * 0.5, -ph * 0.5, pw, ph);
    } else if (shape.kind === 'circle') {
      const c = this.mmToCss(shape.x, shape.y);
      const rx = Math.abs(shape.r) * (this.mmToCss(shape.x + 1, shape.y).x - c.x);
      const ry = Math.abs(shape.r) * (this.mmToCss(shape.x, shape.y + 1).y - c.y);
      ctx.beginPath();
      ctx.ellipse(c.x, c.y, Math.max(2, rx), Math.max(2, ry), 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (shape.kind === 'wire') {
      const mx = (shape.x1 + shape.x2) * 0.5;
      const my = (shape.y1 + shape.y2) * 0.5;
      const p1 = rotatePoint(shape.x1, shape.y1, mx, my, shape.rotationDeg);
      const p2 = rotatePoint(shape.x2, shape.y2, mx, my, shape.rotationDeg);
      const a = this.mmToCss(p1.x, p1.y);
      const b = this.mmToCss(p2.x, p2.y);
      const thickPx = Math.max(2.5, shape.thickness * this.pxPerMm());
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = isMetal ? 'rgba(203, 213, 225, 0.9)' : hexAlpha(mat.color, 0.85);
      ctx.lineWidth = thickPx;
      ctx.stroke();
      if (selected) {
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    } else if (shape.kind === 'polygon' && shape.points.length >= 3) {
      let cx = 0;
      let cy = 0;
      for (const [px, py] of shape.points) {
        cx += px;
        cy += py;
      }
      cx /= shape.points.length;
      cy /= shape.points.length;
      ctx.beginPath();
      shape.points.forEach(([px, py], i) => {
        const rp = rotatePoint(px, py, cx, cy, shape.rotationDeg);
        const pt = this.mmToCss(rp.x, rp.y);
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (shape.kind === 'arc') {
      const c = this.mmToCss(shape.x, shape.y);
      const rPx = shape.radius * this.pxPerMm();
      const tPx = Math.max(2.5, shape.thickness * this.pxPerMm());
      const sRad = ((shape.startDeg + shape.rotationDeg) * Math.PI) / 180;
      const eRad = ((shape.endDeg + shape.rotationDeg) * Math.PI) / 180;
      ctx.beginPath();
      ctx.arc(c.x, c.y, Math.max(2, rPx), sRad, eRad);
      ctx.strokeStyle = isMetal ? 'rgba(203, 213, 225, 0.85)' : hexAlpha(mat.color, 0.65);
      ctx.lineWidth = tPx;
      ctx.stroke();
      if (selected) {
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  private drawPort(ctx: CanvasRenderingContext2D, port: PortSpec, idx: number, selected: boolean) {
    const c = this.mmToCss(port.x, port.y);
    const accent = idx === 0 ? '#fb923c' : '#34d399';
    ctx.save();

    // Draw port span line if distributed waveguide/plane port
    if (port.lengthMm > 1) {
      const rad = (port.angleDeg * Math.PI) / 180;
      const half = port.lengthMm * 0.5;
      const a = this.mmToCss(port.x - Math.cos(rad) * half, port.y - Math.sin(rad) * half);
      const b = this.mmToCss(port.x + Math.cos(rad) * half, port.y + Math.sin(rad) * half);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = accent;
      ctx.lineWidth = selected ? 3.5 : 2.5;
      ctx.setLineDash([5, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Outer halo
    ctx.beginPath();
    ctx.arc(c.x, c.y, selected ? 11 : 9, 0, Math.PI * 2);
    ctx.fillStyle = hexAlpha(accent, selected ? 0.28 : 0.16);
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = selected ? 2 : 1.5;
    ctx.stroke();

    // Inner core dot
    ctx.beginPath();
    ctx.arc(c.x, c.y, 3, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();

    // Crisp pill label
    if (this.showLabels) {
      const label = `${port.name} · ${port.z0Ohm}Ω`;
      ctx.font = '600 10px ui-monospace, "SFMono-Regular", Menlo, monospace';
      const tw = ctx.measureText(label).width;
      const bx = c.x + 12;
      const by = c.y - 10;
      ctx.fillStyle = 'rgba(5, 7, 12, 0.85)';
      roundRect(ctx, bx, by, tw + 10, 18, 5);
      ctx.fill();
      ctx.strokeStyle = hexAlpha(accent, 0.55);
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = '#f1f5f9';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, bx + 5, by + 9.5);
    }
    ctx.restore();
  }

  private drawProbe(ctx: CanvasRenderingContext2D, probe: ProbeSpec, selected: boolean) {
    const c = this.mmToCss(probe.x, probe.y);
    ctx.save();
    ctx.strokeStyle = selected ? '#7dd3fc' : '#a78bfa';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(c.x - 6, c.y);
    ctx.lineTo(c.x + 6, c.y);
    ctx.moveTo(c.x, c.y - 6);
    ctx.lineTo(c.x, c.y + 6);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(c.x, c.y, 4, 0, Math.PI * 2);
    ctx.stroke();

    ctx.font = '500 10px ui-monospace, "SFMono-Regular", Menlo, monospace';
    ctx.fillStyle = '#c4b5fd';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(probe.name, c.x + 8, c.y - 7);
    ctx.restore();
  }

  private drawSelectionHandles(ctx: CanvasRenderingContext2D, shape: StudioShape, activeFreqGhz: number) {
    const lam = lambdaMm(activeFreqGhz);
    const drawHandle = (x: number, y: number, round = false) => {
      ctx.save();
      ctx.fillStyle = '#05070c';
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.8;
      if (round) {
        ctx.beginPath();
        ctx.arc(x, y, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillRect(x - 4, y - 4, 8, 8);
        ctx.strokeRect(x - 4, y - 4, 8, 8);
      }
      ctx.restore();
    };

    let badgePos = { x: 0, y: 0 };
    let badgeText = '';

    if (shape.kind === 'rect') {
      const corners = rectCornersMm(shape);
      for (const pt of Object.values(corners)) {
        const p = this.mmToCss(pt.x, pt.y);
        drawHandle(p.x, p.y);
      }
      // Rotation handle above top center
      const rotHandle = rotatePoint(shape.x, shape.y - shape.h * 0.5 - 10 / Math.max(0.1, this.pxPerMm()), shape.x, shape.y, shape.rotationDeg);
      const topMid = rotatePoint(shape.x, shape.y - shape.h * 0.5, shape.x, shape.y, shape.rotationDeg);
      const pTop = this.mmToCss(topMid.x, topMid.y);
      const pRot = this.mmToCss(rotHandle.x, rotHandle.y);
      ctx.beginPath();
      ctx.moveTo(pTop.x, pTop.y);
      ctx.lineTo(pRot.x, pRot.y);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.7)';
      ctx.lineWidth = 1;
      ctx.stroke();
      drawHandle(pRot.x, pRot.y, true);

      const b = shapeBoundsMm(shape);
      badgePos = this.mmToCss(b.cx, b.maxY);
      badgeText = `${shape.w.toFixed(1)} × ${shape.h.toFixed(1)} mm (${(shape.w / lam).toFixed(2)}×${(shape.h / lam).toFixed(2)}λ)`;
    } else if (shape.kind === 'circle') {
      const pEdge = this.mmToCss(shape.x + shape.r, shape.y);
      drawHandle(pEdge.x, pEdge.y, true);
      badgePos = this.mmToCss(shape.x, shape.y + shape.r);
      badgeText = `r = ${shape.r.toFixed(1)} mm (${(shape.r / lam).toFixed(2)}λ)`;
    } else if (shape.kind === 'wire') {
      const mx = (shape.x1 + shape.x2) * 0.5;
      const my = (shape.y1 + shape.y2) * 0.5;
      const p1 = rotatePoint(shape.x1, shape.y1, mx, my, shape.rotationDeg);
      const p2 = rotatePoint(shape.x2, shape.y2, mx, my, shape.rotationDeg);
      const c1 = this.mmToCss(p1.x, p1.y);
      const c2 = this.mmToCss(p2.x, p2.y);
      drawHandle(c1.x, c1.y, true);
      drawHandle(c2.x, c2.y, true);
      const len = Math.hypot(shape.x2 - shape.x1, shape.y2 - shape.y1);
      badgePos = { x: (c1.x + c2.x) * 0.5, y: Math.max(c1.y, c2.y) };
      badgeText = `L = ${len.toFixed(1)} mm (${(len / lam).toFixed(2)}λ)`;
    } else {
      const b = shapeBoundsMm(shape);
      badgePos = this.mmToCss(b.cx, b.maxY);
      badgeText = `${(b.maxX - b.minX).toFixed(1)} × ${(b.maxY - b.minY).toFixed(1)} mm`;
    }

    if (badgeText) {
      ctx.save();
      ctx.font = '500 10.5px ui-monospace, "SFMono-Regular", Menlo, monospace';
      const tw = ctx.measureText(badgeText).width;
      const bx = badgePos.x - tw * 0.5 - 6;
      const by = badgePos.y + 10;
      ctx.fillStyle = 'rgba(5, 7, 12, 0.88)';
      roundRect(ctx, bx, by, tw + 12, 20, 6);
      ctx.fill();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = '#e2e8f0';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, badgePos.x, by + 10.5);
      ctx.restore();
    }
  }

  private drawScaleBar(
    ctx: CanvasRenderingContext2D,
    project: StudioProject,
    _fit: GridFit,
    _w: number,
    h: number,
  ) {
    const pxMm = this.pxPerMm();
    const candidates = [5, 10, 20, 25, 50, 100, 250, 500, 1000];
    const barMm = candidates.find((c) => c * pxMm >= 56 && c * pxMm <= 140) ?? 50;
    const barPx = barMm * pxMm;
    const lam = lambdaMm(project.activeFreqGhz);
    const barLam = barMm / lam;

    const x0 = 92;
    const y0 = h - 22;

    ctx.save();
    ctx.strokeStyle = 'rgba(241, 245, 249, 0.72)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x0, y0 - 4);
    ctx.lineTo(x0, y0);
    ctx.lineTo(x0 + barPx, y0);
    ctx.lineTo(x0 + barPx, y0 - 4);
    ctx.stroke();

    ctx.font = '500 10.5px ui-monospace, "SFMono-Regular", Menlo, monospace';
    ctx.fillStyle = 'rgba(226, 232, 240, 0.85)';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`${barMm} mm  ·  ${barLam.toFixed(2)} λ₀`, x0, y0 - 6);

    if (this.hoverMm) {
      const hx = this.hoverMm.x.toFixed(0);
      const hy = this.hoverMm.y.toFixed(0);
      ctx.fillStyle = 'rgba(148, 163, 184, 0.7)';
      ctx.fillText(`(${hx}, ${hy}) mm`, x0 + barPx + 14, y0);
    }
    ctx.restore();
  }

  private onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const ptMm = this.clientToMm(e.clientX, e.clientY);
    const ptCss = {
      x: e.clientX - this.canvas.getBoundingClientRect().left,
      y: e.clientY - this.canvas.getBoundingClientRect().top,
    };
    const project = this.host.getProject();
    const sel = this.host.getSelection();

    // 1. Check active selection handles first (resize / rotate)
    if (sel?.kind === 'shape') {
      const shape = project.shapes.find((s) => s.id === sel.id);
      if (shape && shape.visible) {
        const handleHit = this.hitTestHandle(shape, ptCss);
        if (handleHit) {
          this.drag = handleHit;
          this.canvas.setPointerCapture(e.pointerId);
          return;
        }
      }
    }

    // 2. Hit test Ports (highest priority over shapes so ports inside waveguides are easy to grab)
    for (let i = project.ports.length - 1; i >= 0; i--) {
      const port = project.ports[i];
      const pc = this.mmToCss(port.x, port.y);
      if (Math.hypot(ptCss.x - pc.x, ptCss.y - pc.y) <= 15) {
        this.host.setSelection({ kind: 'port', id: port.id });
        this.drag = {
          type: 'move-port',
          id: port.id,
          offsetMm: { x: ptMm.x - port.x, y: ptMm.y - port.y },
        };
        this.canvas.setPointerCapture(e.pointerId);
        return;
      }
    }

    // 3. Hit test Probes
    for (let i = project.probes.length - 1; i >= 0; i--) {
      const pr = project.probes[i];
      const pc = this.mmToCss(pr.x, pr.y);
      if (Math.hypot(ptCss.x - pc.x, ptCss.y - pc.y) <= 14) {
        this.host.setSelection({ kind: 'probe', id: pr.id });
        this.drag = {
          type: 'move-probe',
          id: pr.id,
          offsetMm: { x: ptMm.x - pr.x, y: ptMm.y - pr.y },
        };
        this.canvas.setPointerCapture(e.pointerId);
        return;
      }
    }

    // 4. Hit test Shapes (topmost first)
    for (let i = project.shapes.length - 1; i >= 0; i--) {
      const shape = project.shapes[i];
      if (!shape.visible) continue;
      if (this.hitTestShape(shape, ptMm)) {
        this.host.setSelection({ kind: 'shape', id: shape.id });
        this.drag = {
          type: 'move-shape',
          id: shape.id,
          startMm: ptMm,
          orig: structuredClone(shape),
        };
        this.canvas.setPointerCapture(e.pointerId);
        return;
      }
    }

    // 5. Empty space -> deselect
    this.host.setSelection(null);
  };

  private onPointerMove = (e: PointerEvent) => {
    const rect = this.canvas.getBoundingClientRect();
    if (
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom
    ) {
      this.hoverMm = this.clientToMm(e.clientX, e.clientY);
    } else {
      this.hoverMm = null;
    }

    if (!this.drag) return;
    const ptMm = this.clientToMm(e.clientX, e.clientY);
    const free = e.altKey;
    const project = this.host.getProject();

    if (this.drag.type === 'move-port') {
      const port = project.ports.find((p) => p.id === this.drag!.id);
      if (!port) return;
      port.x = clamp(this.snap(ptMm.x - this.drag.offsetMm.x, free), 4, project.domainMm.width - 4);
      port.y = clamp(this.snap(ptMm.y - this.drag.offsetMm.y, free), 4, project.domainMm.height - 4);
      this.host.onGeometryLiveChange();
      return;
    }

    if (this.drag.type === 'move-probe') {
      const pr = project.probes.find((p) => p.id === this.drag!.id);
      if (!pr) return;
      pr.x = clamp(this.snap(ptMm.x - this.drag.offsetMm.x, free), 4, project.domainMm.width - 4);
      pr.y = clamp(this.snap(ptMm.y - this.drag.offsetMm.y, free), 4, project.domainMm.height - 4);
      this.host.onGeometryLiveChange();
      return;
    }

    const shape = project.shapes.find((s) => s.id === this.drag!.id);
    if (!shape) return;

    if (this.drag.type === 'move-shape') {
      const dx = this.snap(ptMm.x - this.drag.startMm.x, free);
      const dy = this.snap(ptMm.y - this.drag.startMm.y, free);
      const orig = this.drag.orig;
      if (shape.kind === 'rect' && orig.kind === 'rect') {
        shape.x = orig.x + dx;
        shape.y = orig.y + dy;
      } else if (shape.kind === 'circle' && orig.kind === 'circle') {
        shape.x = orig.x + dx;
        shape.y = orig.y + dy;
      } else if (shape.kind === 'arc' && orig.kind === 'arc') {
        shape.x = orig.x + dx;
        shape.y = orig.y + dy;
      } else if (shape.kind === 'wire' && orig.kind === 'wire') {
        shape.x1 = orig.x1 + dx;
        shape.y1 = orig.y1 + dy;
        shape.x2 = orig.x2 + dx;
        shape.y2 = orig.y2 + dy;
      } else if (shape.kind === 'polygon' && orig.kind === 'polygon') {
        shape.points = orig.points.map(([px, py]) => [px + dx, py + dy]);
      }
      this.host.onGeometryLiveChange();
    } else if (this.drag.type === 'resize-rect' && shape.kind === 'rect') {
      const orig = this.drag.orig;
      const local = rotatePoint(ptMm.x, ptMm.y, orig.x, orig.y, -orig.rotationDeg);
      const sx = this.drag.corner === 'ne' || this.drag.corner === 'se' ? 1 : -1;
      const sy = this.drag.corner === 'se' || this.drag.corner === 'sw' ? 1 : -1;
      const newW = Math.max(2, this.snap(Math.abs(local.x - orig.x) * 2, free));
      const newH = Math.max(2, this.snap(Math.abs(local.y - orig.y) * 2, free));
      if (e.shiftKey) {
        shape.w = newW;
        shape.h = newH;
      } else {
        // Opposite corner stays anchored for natural CAD feel
        const oppLocal = { x: orig.x - sx * orig.w * 0.5, y: orig.y - sy * orig.h * 0.5 };
        const curLocal = {
          x: this.snap(local.x, free),
          y: this.snap(local.y, free),
        };
        const w = Math.max(2, Math.abs(curLocal.x - oppLocal.x));
        const h = Math.max(2, Math.abs(curLocal.y - oppLocal.y));
        const midLocal = { x: (oppLocal.x + curLocal.x) * 0.5, y: (oppLocal.y + curLocal.y) * 0.5 };
        const midWorld = rotatePoint(midLocal.x, midLocal.y, orig.x, orig.y, orig.rotationDeg);
        shape.x = midWorld.x;
        shape.y = midWorld.y;
        shape.w = w;
        shape.h = h;
      }
      this.host.onGeometryLiveChange();
    } else if (this.drag.type === 'resize-circle' && shape.kind === 'circle') {
      const dist = Math.hypot(ptMm.x - shape.x, ptMm.y - shape.y);
      shape.r = Math.max(2, this.snap(dist, free));
      this.host.onGeometryLiveChange();
    } else if (this.drag.type === 'resize-wire' && shape.kind === 'wire') {
      const nx = this.snap(ptMm.x, free);
      const ny = this.snap(ptMm.y, free);
      shape.rotationDeg = 0;
      if (this.drag.end === 1) {
        shape.x1 = nx;
        shape.y1 = ny;
      } else {
        shape.x2 = nx;
        shape.y2 = ny;
      }
      this.host.onGeometryLiveChange();
    } else if (this.drag.type === 'rotate-shape') {
      const ang = (Math.atan2(ptMm.y - this.drag.cy, ptMm.x - this.drag.cx) * 180) / Math.PI;
      let rot = this.drag.origRot + (ang - this.drag.startAngle);
      if (!free) rot = Math.round(rot / 5) * 5;
      shape.rotationDeg = ((rot % 360) + 360) % 360;
      this.host.onGeometryLiveChange();
    }
  };

  private onPointerUp = (e: PointerEvent) => {
    if (!this.drag) return;
    this.drag = null;
    if (this.canvas.hasPointerCapture(e.pointerId)) {
      this.canvas.releasePointerCapture(e.pointerId);
    }
    this.host.onCommitHistory();
  };

  private onDragOver = (e: DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  };

  private onDrop = (e: DragEvent) => {
    e.preventDefault();
    const itemType = e.dataTransfer?.getData('application/x-maxwell-item') || e.dataTransfer?.getData('text/plain');
    if (!itemType) return;
    const pt = this.clientToMm(e.clientX, e.clientY);
    const project = this.host.getProject();
    const x = clamp(this.snap(pt.x, false), 8, project.domainMm.width - 8);
    const y = clamp(this.snap(pt.y, false), 8, project.domainMm.height - 8);
    this.host.onDropPaletteItem(itemType, x, y);
  };

  private hitTestHandle(shape: StudioShape, ptCss: { x: number; y: number }): DragMode | null {
    const tol = 10;
    if (shape.kind === 'rect') {
      const corners = rectCornersMm(shape);
      for (const key of ['nw', 'ne', 'se', 'sw'] as const) {
        const c = this.mmToCss(corners[key].x, corners[key].y);
        if (Math.hypot(ptCss.x - c.x, ptCss.y - c.y) <= tol) {
          return { type: 'resize-rect', id: shape.id, corner: key, orig: structuredClone(shape) };
        }
      }
      const rotHandle = rotatePoint(
        shape.x,
        shape.y - shape.h * 0.5 - 10 / Math.max(0.1, this.pxPerMm()),
        shape.x,
        shape.y,
        shape.rotationDeg,
      );
      const rc = this.mmToCss(rotHandle.x, rotHandle.y);
      if (Math.hypot(ptCss.x - rc.x, ptCss.y - rc.y) <= tol) {
        const startAngle = (Math.atan2(rotHandle.y - shape.y, rotHandle.x - shape.x) * 180) / Math.PI;
        return { type: 'rotate-shape', id: shape.id, cx: shape.x, cy: shape.y, startAngle, origRot: shape.rotationDeg };
      }
    } else if (shape.kind === 'circle') {
      const edge = this.mmToCss(shape.x + shape.r, shape.y);
      if (Math.hypot(ptCss.x - edge.x, ptCss.y - edge.y) <= tol) {
        return { type: 'resize-circle', id: shape.id, orig: structuredClone(shape) };
      }
    } else if (shape.kind === 'wire') {
      const mx = (shape.x1 + shape.x2) * 0.5;
      const my = (shape.y1 + shape.y2) * 0.5;
      const p1 = rotatePoint(shape.x1, shape.y1, mx, my, shape.rotationDeg);
      const p2 = rotatePoint(shape.x2, shape.y2, mx, my, shape.rotationDeg);
      const c1 = this.mmToCss(p1.x, p1.y);
      const c2 = this.mmToCss(p2.x, p2.y);
      if (Math.hypot(ptCss.x - c1.x, ptCss.y - c1.y) <= tol) {
        return { type: 'resize-wire', id: shape.id, end: 1, orig: structuredClone(shape) };
      }
      if (Math.hypot(ptCss.x - c2.x, ptCss.y - c2.y) <= tol) {
        return { type: 'resize-wire', id: shape.id, end: 2, orig: structuredClone(shape) };
      }
    }
    return null;
  }

  private hitTestShape(shape: StudioShape, ptMm: { x: number; y: number }): boolean {
    const pad = Math.max(2, 5 / Math.max(0.1, this.pxPerMm()));
    if (shape.kind === 'rect') {
      const local = rotatePoint(ptMm.x, ptMm.y, shape.x, shape.y, -shape.rotationDeg);
      return Math.abs(local.x - shape.x) <= shape.w * 0.5 + pad && Math.abs(local.y - shape.y) <= shape.h * 0.5 + pad;
    }
    if (shape.kind === 'circle') {
      return Math.hypot(ptMm.x - shape.x, ptMm.y - shape.y) <= shape.r + pad;
    }
    if (shape.kind === 'wire') {
      const mx = (shape.x1 + shape.x2) * 0.5;
      const my = (shape.y1 + shape.y2) * 0.5;
      const p1 = rotatePoint(shape.x1, shape.y1, mx, my, shape.rotationDeg);
      const p2 = rotatePoint(shape.x2, shape.y2, mx, my, shape.rotationDeg);
      return distToSegment(ptMm.x, ptMm.y, p1.x, p1.y, p2.x, p2.y) <= shape.thickness * 0.5 + pad;
    }
    if (shape.kind === 'arc') {
      const d = Math.hypot(ptMm.x - shape.x, ptMm.y - shape.y);
      return Math.abs(d - shape.radius) <= shape.thickness * 0.5 + pad;
    }
    if (shape.kind === 'polygon') {
      const b = shapeBoundsMm(shape);
      return ptMm.x >= b.minX - pad && ptMm.x <= b.maxX + pad && ptMm.y >= b.minY - pad && ptMm.y <= b.maxY + pad;
    }
    return false;
  }
}

function rectCornersMm(shape: Extract<StudioShape, { kind: 'rect' }>) {
  const hw = shape.w * 0.5;
  const hh = shape.h * 0.5;
  return {
    nw: rotatePoint(shape.x - hw, shape.y - hh, shape.x, shape.y, shape.rotationDeg),
    ne: rotatePoint(shape.x + hw, shape.y - hh, shape.x, shape.y, shape.rotationDeg),
    se: rotatePoint(shape.x + hw, shape.y + hh, shape.x, shape.y, shape.rotationDeg),
    sw: rotatePoint(shape.x - hw, shape.y + hh, shape.x, shape.y, shape.rotationDeg),
  };
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const abx = bx - ax;
  const aby = by - ay;
  const ab2 = abx * abx + aby * aby;
  const t = ab2 > 1e-8 ? Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / ab2)) : 0;
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function hexAlpha(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return `rgba(148, 163, 184, ${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
