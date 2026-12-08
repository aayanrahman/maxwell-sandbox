import { colormap, rgbCss, type CmapName } from './colormap';

export interface OverlayDot {
  x: number;
  y: number;
  /** 0–1 position on the same colormap as the field. */
  t: number;
  label: string;
}

export interface OverlayLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** CSS color. */
  color: string;
}

export interface UnderlayFrame {
  img: CanvasImageSource;
  x: number;
  y: number;
  w: number;
  h: number;
  alpha: number;
}

/** Draw the plan photo, an in-progress wall, and the measurement dots. CSS pixels. */
export function paintOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  opts: {
    underlay?: UnderlayFrame | null;
    lines: readonly OverlayLine[];
    dots: readonly OverlayDot[];
    cmap: CmapName;
    cross?: { x: number; y: number } | null;
  },
) {
  ctx.clearRect(0, 0, width, height);
  if (opts.underlay) {
    ctx.save();
    ctx.globalAlpha = opts.underlay.alpha;
    ctx.drawImage(opts.underlay.img, opts.underlay.x, opts.underlay.y, opts.underlay.w, opts.underlay.h);
    ctx.restore();
  }
  ctx.lineWidth = 1.5;
  ctx.lineCap = 'square';
  for (const line of opts.lines) {
    ctx.strokeStyle = line.color;
    ctx.beginPath();
    ctx.moveTo(line.x1, line.y1);
    ctx.lineTo(line.x2, line.y2);
    ctx.stroke();
  }
  if (opts.cross) {
    ctx.strokeStyle = '#1c1915';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(opts.cross.x - 8, opts.cross.y);
    ctx.lineTo(opts.cross.x + 8, opts.cross.y);
    ctx.moveTo(opts.cross.x, opts.cross.y - 8);
    ctx.lineTo(opts.cross.x, opts.cross.y + 8);
    ctx.stroke();
  }
  ctx.font = '11px "Avenir Next", "Segoe UI", Helvetica, sans-serif';
  ctx.textBaseline = 'middle';
  for (const dot of opts.dots) {
    const fill = rgbCss(colormap(opts.cmap, dot.t));
    ctx.beginPath();
    ctx.arc(dot.x, dot.y, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = '#f4f1ea';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(dot.x, dot.y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#1c1915';
    ctx.stroke();
    const pad = 3;
    const tw = ctx.measureText(dot.label).width;
    const lx = Math.min(width - tw - pad * 2 - 2, dot.x + 10);
    const ly = dot.y;
    ctx.fillStyle = '#f4f1ea';
    ctx.fillRect(lx - 1, ly - 8, tw + pad * 2, 16);
    ctx.fillStyle = '#1c1915';
    ctx.fillText(dot.label, lx + pad, ly);
  }
}
