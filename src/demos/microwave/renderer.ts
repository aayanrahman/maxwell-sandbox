import {
  DOMAIN_CM,
  TURNTABLE_R_CM,
  WALL_THICK_CM,
  type MicrowaveLayout,
  type MicrowaveSimState,
  type SpacingMeasurement,
} from './physics';
import { HEAT_GRID, HEAT_SPAN_CM, type FoodHeatTracker, type ForkTipReading } from './heat';

export interface OverlayRenderInput {
  layout: MicrowaveLayout;
  state: MicrowaveSimState;
  heatTracker: FoodHeatTracker;
  forkTips: readonly ForkTipReading[];
  spacing: SpacingMeasurement | null;
  viewMode: 'ez' | 'energy';
  nowSec: number;
  dragging: boolean;
}

/**
 * Renders the dark-lab microwave cavity hardware, turntable, mode stirrer,
 * translucent food items with live sigma*|E|^2 melt/heat maps, fork tip sparks,
 * and the lambda/2 speed-of-light caliper overlay.
 */
export class MicrowaveRenderer {
  private readonly heatCanvas: HTMLCanvasElement;
  private readonly heatCtx: CanvasRenderingContext2D;
  private readonly heatImg: ImageData;

  constructor() {
    this.heatCanvas = document.createElement('canvas');
    this.heatCanvas.width = HEAT_GRID;
    this.heatCanvas.height = HEAT_GRID;
    const ctx = this.heatCanvas.getContext('2d');
    if (!ctx) throw new Error('2D context unavailable');
    this.heatCtx = ctx;
    this.heatImg = ctx.createImageData(HEAT_GRID, HEAT_GRID);
  }

  draw(ctx: CanvasRenderingContext2D, width: number, height: number, input: OverlayRenderInput) {
    const { layout, state, heatTracker, forkTips, spacing, viewMode, nowSec, dragging } = input;
    ctx.clearRect(0, 0, width, height);

    const scale = width / DOMAIN_CM; // px per cm (square stage)
    const px = (cm: number) => cm * scale;

    // 1. Mask exterior outside the metal cavity & waveguide so PML stays cleanly hidden.
    this.drawExteriorMask(ctx, width, height, layout, scale);

    // 2. Brushed-metal cavity walls & waveguide feed housing.
    this.drawCavityHardware(ctx, layout, scale, nowSec);

    // 3. Glass turntable platter inside the cavity.
    this.drawTurntable(ctx, layout, state, scale);

    // 4. Rotating mode-stirrer paddle near the waveguide mouth.
    if (state.stirrerOn) {
      this.drawStirrer(ctx, layout, state.stirrerAngleRad, scale);
    }

    // 5. Food item + accumulated sigma*|E|^2 heat map (or metal fork + tip sparks).
    if (state.food !== 'empty') {
      this.drawFood(ctx, layout, state, heatTracker, viewMode, scale, nowSec, dragging);
    }
    if (state.food === 'fork' && forkTips.length > 0) {
      this.drawForkSparks(ctx, forkTips, scale, nowSec);
    }

    // 6. Clean lambda/2 speed-of-light caliper when melt stripes or empty standing waves are measured.
    if (spacing && spacing.peaksCm.length >= 2 && (state.food === 'chocolate' || state.food === 'empty')) {
      this.drawSpacingCaliper(ctx, layout, state, spacing, scale);
    }

    // 7. Subtle waveguide feed label.
    ctx.save();
    ctx.font = `500 ${Math.max(10, Math.round(scale * 0.72))}px ui-monospace, "SF Mono", Menlo, monospace`;
    ctx.fillStyle = 'rgba(210, 220, 235, 0.72)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const feedCx = px((layout.wgLeftCm + layout.wgRightCm) * 0.5);
    const feedLabelY = px(layout.wgBottomCm + WALL_THICK_CM + 0.75);
    ctx.fillText('2.45 GHz', feedCx, feedLabelY);
    ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
    ctx.fillText('FEED', feedCx, feedLabelY + Math.max(12, Math.round(scale * 0.9)));
    ctx.restore();
  }

  private drawExteriorMask(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    layout: MicrowaveLayout,
    scale: number,
  ) {
    const px = (cm: number) => cm * scale;
    const x0 = px(layout.cavLeftCm);
    const y0 = px(layout.cavTopCm);
    const cw = px(layout.cavRightCm - layout.cavLeftCm);
    const ch = px(layout.cavBottomCm - layout.cavTopCm);

    const wx0 = px(layout.wgLeftCm - 0.1);
    const wy0 = px(layout.wgTopCm);
    const ww = px(layout.wgRightCm - layout.wgLeftCm + 0.1);
    const wh = px(layout.wgBottomCm - layout.wgTopCm);

    ctx.save();
    ctx.fillStyle = '#090b10';
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    // Cut out cavity interior & waveguide interior using even-odd rule.
    ctx.rect(x0, y0, cw, ch);
    ctx.rect(wx0, wy0, ww, wh);
    ctx.fill('evenodd');
    ctx.restore();
  }

  private drawCavityHardware(
    ctx: CanvasRenderingContext2D,
    layout: MicrowaveLayout,
    scale: number,
    nowSec: number,
  ) {
    const px = (cm: number) => cm * scale;
    const w = px(WALL_THICK_CM);
    const x0 = px(layout.cavLeftCm);
    const x1 = px(layout.cavRightCm);
    const y0 = px(layout.cavTopCm);
    const y1 = px(layout.cavBottomCm);
    const wy0 = px(layout.wgTopCm);
    const wy1 = px(layout.wgBottomCm);
    const wx1 = px(layout.wgRightCm);

    ctx.save();
    // Outer metallic chassis bevel
    const metalGrad = ctx.createLinearGradient(x0 - w, y0 - w, x1 + w, y1 + w);
    metalGrad.addColorStop(0, '#3a4250');
    metalGrad.addColorStop(0.5, '#252b36');
    metalGrad.addColorStop(1, '#1a1f28');
    ctx.fillStyle = metalGrad;

    // Top, bottom, left, right-top, right-bottom walls
    ctx.fillRect(x0 - w, y0 - w, x1 - x0 + 2 * w, w);
    ctx.fillRect(x0 - w, y1, x1 - x0 + 2 * w, w);
    ctx.fillRect(x0 - w, y0 - w, w, y1 - y0 + 2 * w);
    ctx.fillRect(x1, y0 - w, w, wy0 - (y0 - w));
    ctx.fillRect(x1, wy1, w, y1 + w - wy1);

    // Waveguide top and bottom walls
    ctx.fillRect(x1, wy0 - w, wx1 - x1, w);
    ctx.fillRect(x1, wy1, wx1 - x1, w);

    // Crisp inner hairline highlight along cavity walls
    ctx.strokeStyle = 'rgba(186, 204, 228, 0.38)';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(x1, wy0);
    ctx.lineTo(x1, y0);
    ctx.lineTo(x0, y0);
    ctx.lineTo(x0, y1);
    ctx.lineTo(x1, y1);
    ctx.lineTo(x1, wy1);
    ctx.moveTo(x1, wy0);
    ctx.lineTo(wx1, wy0);
    ctx.moveTo(x1, wy1);
    ctx.lineTo(wx1, wy1);
    ctx.stroke();

    // Subtle magnetron feed probe glow inside the waveguide
    const probeX = px(layout.wgLeftCm + 2.8);
    const pulse = 0.65 + 0.35 * Math.sin(nowSec * 14);
    ctx.strokeStyle = `rgba(255, 174, 66, ${0.45 + 0.3 * pulse})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(probeX, wy0 + px(0.9));
    ctx.lineTo(probeX, wy1 - px(0.9));
    ctx.stroke();

    // Small glowing antenna nodes along the feed
    ctx.fillStyle = `rgba(255, 214, 130, ${0.65 + 0.35 * pulse})`;
    for (let i = 1; i <= 5; i++) {
      const py = wy0 + ((wy1 - wy0) * i) / 6;
      ctx.beginPath();
      ctx.arc(probeX, py, Math.max(1.8, scale * 0.14), 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  private drawTurntable(
    ctx: CanvasRenderingContext2D,
    layout: MicrowaveLayout,
    state: MicrowaveSimState,
    scale: number,
  ) {
    const cx = layout.cavCenterXCm * scale;
    const cy = layout.cavCenterYCm * scale;
    const r = TURNTABLE_R_CM * scale;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(state.foodAngleRad);

    // Subtle frosted glass rim
    ctx.strokeStyle = state.turntableOn
      ? 'rgba(125, 211, 252, 0.34)'
      : 'rgba(180, 196, 216, 0.18)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.stroke();

    // Inner track ring
    ctx.strokeStyle = 'rgba(180, 196, 216, 0.1)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.72, 0, Math.PI * 2);
    ctx.stroke();

    // Radial tick marks so rotation is immediately unmistakable
    ctx.strokeStyle = state.turntableOn
      ? 'rgba(125, 211, 252, 0.42)'
      : 'rgba(180, 196, 216, 0.18)';
    ctx.lineWidth = 1.25;
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      const r0 = k % 3 === 0 ? r - scale * 0.75 : r - scale * 0.42;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
      ctx.stroke();
    }

    ctx.restore();
  }

  private drawStirrer(
    ctx: CanvasRenderingContext2D,
    layout: MicrowaveLayout,
    angleRad: number,
    scale: number,
  ) {
    const cx = layout.stirrerXCm * scale;
    const cy = layout.stirrerYCm * scale;
    const len = layout.stirrerLenCm * scale;
    const thick = 0.68 * scale;

    ctx.save();
    ctx.translate(cx, cy);

    // Subtle swept-disk indicator
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.14)';
    ctx.setLineDash([3, 4]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, len, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Rotating metal paddle
    ctx.rotate(angleRad);
    const grad = ctx.createLinearGradient(-len, -thick, len, thick);
    grad.addColorStop(0, '#94a3b8');
    grad.addColorStop(0.5, '#e2e8f0');
    grad.addColorStop(1, '#64748b');
    ctx.fillStyle = grad;
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(-len, -thick / 2, len * 2, thick, thick * 0.35);
    ctx.fill();
    ctx.stroke();

    // Center hub
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.arc(0, 0, Math.max(3, scale * 0.38), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawFood(
    ctx: CanvasRenderingContext2D,
    layout: MicrowaveLayout,
    state: MicrowaveSimState,
    heatTracker: FoodHeatTracker,
    viewMode: 'ez' | 'energy',
    scale: number,
    nowSec: number,
    dragging: boolean,
  ) {
    const fcx = (layout.cavCenterXCm + state.foodOffsetXCm) * scale;
    const fcy = (layout.cavCenterYCm + state.foodOffsetYCm) * scale;

    ctx.save();
    ctx.translate(fcx, fcy);
    ctx.rotate(state.foodAngleRad);

    if (state.food === 'chocolate') {
      this.drawChocolate(ctx, heatTracker, viewMode, scale, dragging);
    } else if (state.food === 'water') {
      this.drawWater(ctx, heatTracker, viewMode, scale, nowSec, dragging);
    } else if (state.food === 'plate') {
      this.drawPlate(ctx, heatTracker, viewMode, scale, dragging);
    } else if (state.food === 'fork') {
      this.drawFork(ctx, scale, dragging);
    }

    ctx.restore();
  }

  private drawChocolate(
    ctx: CanvasRenderingContext2D,
    heatTracker: FoodHeatTracker,
    viewMode: 'ez' | 'energy',
    scale: number,
    dragging: boolean,
  ) {
    const w = 24.0 * scale;
    const h = 5.2 * scale;
    const x = -w / 2;
    const y = -h / 2;

    // Base translucent dark chocolate bar so standing waves shimmer through.
    ctx.save();
    ctx.fillStyle = viewMode === 'energy' ? 'rgba(42, 22, 14, 0.56)' : 'rgba(54, 28, 17, 0.68)';
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, Math.max(3, scale * 0.35));
    ctx.fill();

    // Molded chocolate bar squares (8 x 2)
    const cols = 8;
    const rows = 2;
    const pad = scale * 0.24;
    const sw = (w - pad * (cols + 1)) / cols;
    const sh = (h - pad * (rows + 1)) / rows;
    ctx.strokeStyle = 'rgba(130, 78, 52, 0.38)';
    ctx.lineWidth = 1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        ctx.strokeRect(x + pad + c * (sw + pad), y + pad + r * (sh + pad), sw, sh);
      }
    }

    // Live accumulated melt map composited directly onto the chocolate bar!
    this.paintHeatTexture(heatTracker, 'chocolate');
    const spanPx = HEAT_SPAN_CM * scale;
    ctx.globalCompositeOperation = 'screen';
    ctx.drawImage(this.heatCanvas, -spanPx / 2, -spanPx / 2, spanPx, spanPx);
    ctx.globalCompositeOperation = 'source-over';

    // Crisp outer rim
    ctx.strokeStyle = dragging ? 'rgba(251, 191, 36, 0.9)' : 'rgba(214, 162, 120, 0.62)';
    ctx.lineWidth = dragging ? 2 : 1.3;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, Math.max(3, scale * 0.35));
    ctx.stroke();
    ctx.restore();
  }

  private drawWater(
    ctx: CanvasRenderingContext2D,
    heatTracker: FoodHeatTracker,
    viewMode: 'ez' | 'energy',
    scale: number,
    nowSec: number,
    dragging: boolean,
  ) {
    const rOuter = 4.4 * scale;
    const rInner = 3.85 * scale;

    ctx.save();
    // Translucent water body so compressed wavelengths remain visible inside!
    ctx.fillStyle = viewMode === 'energy' ? 'rgba(18, 64, 108, 0.34)' : 'rgba(24, 96, 152, 0.42)';
    ctx.beginPath();
    ctx.arc(0, 0, rInner, 0, Math.PI * 2);
    ctx.fill();

    // Live thermal overlay inside the glass
    this.paintHeatTexture(heatTracker, 'water');
    const spanPx = HEAT_SPAN_CM * scale;
    ctx.globalCompositeOperation = 'screen';
    ctx.drawImage(this.heatCanvas, -spanPx / 2, -spanPx / 2, spanPx, spanPx);
    ctx.globalCompositeOperation = 'source-over';

    // Glass wall ring
    ctx.strokeStyle = dragging ? 'rgba(251, 191, 36, 0.9)' : 'rgba(186, 230, 253, 0.72)';
    ctx.lineWidth = Math.max(2, (rOuter - rInner) * 0.95);
    ctx.beginPath();
    ctx.arc(0, 0, (rOuter + rInner) * 0.5, 0, Math.PI * 2);
    ctx.stroke();

    // Subtle specular glass highlight arc
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, rOuter - 1, -Math.PI * 0.78, -Math.PI * 0.32);
    ctx.stroke();

    // Gentle animated vapor shimmer when water is hot
    const stats = heatTracker.computeStats('water');
    if (stats.peakTempC > 48) {
      const alpha = Math.min(0.45, (stats.peakTempC - 48) / 80);
      ctx.strokeStyle = `rgba(255, 236, 210, ${alpha * (0.6 + 0.4 * Math.sin(nowSec * 3.5))})`;
      ctx.lineWidth = 1.2;
      const pulseR = rInner * (0.55 + 0.3 * ((nowSec * 0.45) % 1));
      ctx.beginPath();
      ctx.arc(0, 0, pulseR, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawPlate(
    ctx: CanvasRenderingContext2D,
    heatTracker: FoodHeatTracker,
    viewMode: 'ez' | 'energy',
    scale: number,
    dragging: boolean,
  ) {
    const rPlate = 8.8 * scale;
    const rFood = 4.6 * scale;

    ctx.save();
    // Low-loss ceramic plate (subtle translucent matte glaze so waves show through)
    ctx.fillStyle = viewMode === 'energy' ? 'rgba(226, 232, 240, 0.16)' : 'rgba(226, 232, 240, 0.24)';
    ctx.beginPath();
    ctx.arc(0, 0, rPlate, 0, Math.PI * 2);
    ctx.fill();

    // Plate inner well ring
    ctx.strokeStyle = 'rgba(241, 245, 249, 0.28)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(0, 0, rPlate * 0.72, 0, Math.PI * 2);
    ctx.stroke();

    // Food center
    ctx.fillStyle = 'rgba(138, 76, 46, 0.42)';
    ctx.beginPath();
    ctx.arc(0, 0, rFood, 0, Math.PI * 2);
    ctx.fill();

    // Live heat texture (food glows hot, ceramic rim stays cool!)
    this.paintHeatTexture(heatTracker, 'plate');
    const spanPx = HEAT_SPAN_CM * scale;
    ctx.globalCompositeOperation = 'screen';
    ctx.drawImage(this.heatCanvas, -spanPx / 2, -spanPx / 2, spanPx, spanPx);
    ctx.globalCompositeOperation = 'source-over';

    // Crisp ceramic outer rim
    ctx.strokeStyle = dragging ? 'rgba(251, 191, 36, 0.9)' : 'rgba(241, 245, 249, 0.62)';
    ctx.lineWidth = dragging ? 2.2 : 1.8;
    ctx.beginPath();
    ctx.arc(0, 0, rPlate, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  private drawFork(ctx: CanvasRenderingContext2D, scale: number, dragging: boolean) {
    const px = (cm: number) => cm * scale;
    ctx.save();

    const grad = ctx.createLinearGradient(px(-7.5), px(-2.2), px(6.8), px(2.2));
    grad.addColorStop(0, '#94a3b8');
    grad.addColorStop(0.45, '#f1f5f9');
    grad.addColorStop(1, '#cbd5e1');
    ctx.fillStyle = grad;
    ctx.strokeStyle = dragging ? '#fbbf24' : '#334155';
    ctx.lineWidth = dragging ? 1.8 : 1.1;

    // Handle
    ctx.beginPath();
    ctx.roundRect(px(-7.5), px(-0.58), px(7.2), px(1.16), px(0.45));
    ctx.fill();
    ctx.stroke();

    // Shoulder
    ctx.beginPath();
    ctx.moveTo(px(-0.4), px(-0.58));
    ctx.lineTo(px(1.65), px(-2.15));
    ctx.lineTo(px(1.65), px(2.15));
    ctx.lineTo(px(-0.4), px(0.58));
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // 4 sharp tapered tines
    const tineYs = [-1.8, -0.6, 0.6, 1.8];
    for (const ty of tineYs) {
      ctx.beginPath();
      ctx.moveTo(px(1.6), px(ty - 0.24));
      ctx.lineTo(px(6.8), px(ty - 0.06));
      ctx.lineTo(px(6.8), px(ty + 0.06));
      ctx.lineTo(px(1.6), px(ty + 0.24));
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    ctx.restore();
  }

  private drawForkSparks(
    ctx: CanvasRenderingContext2D,
    tips: readonly ForkTipReading[],
    scale: number,
    nowSec: number,
  ) {
    ctx.save();
    for (let idx = 0; idx < tips.length; idx++) {
      const tip = tips[idx];
      if (tip.intensity < 0.14) continue;
      const x = tip.xCm * scale;
      const y = tip.yCm * scale;
      const power = Math.min(1.3, tip.intensity);
      const r = scale * (0.95 + 1.35 * power);

      // Electric-blue corona glow from real FDTD tip field concentration
      const glow = ctx.createRadialGradient(x, y, 0, x, y, r);
      glow.addColorStop(0, `rgba(255, 255, 255, ${Math.min(0.95, power * 0.85)})`);
      glow.addColorStop(0.28, `rgba(125, 211, 252, ${Math.min(0.85, power * 0.65)})`);
      glow.addColorStop(0.65, `rgba(56, 189, 248, ${Math.min(0.35, power * 0.25)})`);
      glow.addColorStop(1, 'rgba(56, 189, 248, 0)');
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();

      // Crackling micro-arc filaments when field concentration crosses breakdown threshold
      if (power > 0.34) {
        const seed = Math.floor(nowSec * 22) + idx * 17;
        const hash = (k: number) => {
          const s = Math.sin(k * 127.1 + seed * 311.7) * 43758.5453;
          return s - Math.floor(s);
        };
        const branches = power > 0.72 ? 3 : 2;
        for (let b = 0; b < branches; b++) {
          const ang = (hash(b * 3 + 1) - 0.5) * Math.PI * 1.4;
          const len = scale * (0.9 + hash(b * 3 + 2) * 1.6 * power);
          const mx = x + Math.cos(ang + 0.3) * len * 0.52;
          const my = y + Math.sin(ang + 0.3) * len * 0.52;
          const ex = x + Math.cos(ang) * len;
          const ey = y + Math.sin(ang) * len;

          ctx.strokeStyle = 'rgba(224, 242, 254, 0.92)';
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(mx, my);
          ctx.lineTo(ex, ey);
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  }

  private drawSpacingCaliper(
    ctx: CanvasRenderingContext2D,
    layout: MicrowaveLayout,
    state: MicrowaveSimState,
    spacing: SpacingMeasurement,
    scale: number,
  ) {
    // Only draw the bar caliper when the chocolate bar is nearly horizontal (not spinning wildly).
    const angMod = Math.abs(Math.sin(state.foodAngleRad));
    if (state.food === 'chocolate' && angMod > 0.32) return;

    const peaks = spacing.peaksCm;
    if (peaks.length < 2) return;

    // Pick the two clearest central peaks.
    const mid = Math.floor((peaks.length - 1) / 2);
    const p1 = peaks[mid];
    const p2 = peaks[mid + 1];

    const originX =
      state.food === 'chocolate'
        ? layout.cavCenterXCm + state.foodOffsetXCm
        : layout.cavLeftCm + 1.5;
    const x1 = (originX + p1) * scale;
    const x2 = (originX + p2) * scale;
    const baseY =
      state.food === 'chocolate'
        ? (layout.cavCenterYCm + state.foodOffsetYCm - 3.6) * scale
        : (layout.cavCenterYCm - 4.2) * scale;

    ctx.save();
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.88)';
    ctx.fillStyle = 'rgba(251, 191, 36, 0.95)';
    ctx.lineWidth = 1.4;

    // Horizontal dimension line & vertical end ticks
    ctx.beginPath();
    ctx.moveTo(x1, baseY);
    ctx.lineTo(x2, baseY);
    ctx.moveTo(x1, baseY - 5);
    ctx.lineTo(x1, baseY + 6);
    ctx.moveTo(x2, baseY - 5);
    ctx.lineTo(x2, baseY + 6);
    ctx.stroke();

    // Small dots on all detected peaks
    for (const p of peaks) {
      const pxPos = (originX + p) * scale;
      ctx.beginPath();
      ctx.arc(pxPos, baseY + 9, 2.2, 0, Math.PI * 2);
      ctx.fill();
    }

    // Label: "λ/2 ≈ 6.2 cm"
    const label = `λ/2 ≈ ${spacing.meanSpacingCm.toFixed(1)} cm`;
    ctx.font = `600 ${Math.max(11, Math.round(scale * 0.82))}px ui-monospace, "SF Mono", Menlo, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    const mx = (x1 + x2) * 0.5;
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(10, 12, 18, 0.82)';
    ctx.beginPath();
    ctx.roundRect(mx - tw / 2 - 6, baseY - 22, tw + 12, 18, 4);
    ctx.fill();
    ctx.fillStyle = '#fde68a';
    ctx.fillText(label, mx, baseY - 6);

    ctx.restore();
  }

  private paintHeatTexture(tracker: FoodHeatTracker, kind: 'chocolate' | 'water' | 'plate') {
    const data = this.heatImg.data;
    const heat = tracker.heat;
    const reg = tracker.regionMask;
    const len = HEAT_GRID * HEAT_GRID;

    for (let i = 0; i < len; i++) {
      const o = i * 4;
      const rMask = reg[i];
      if (rMask === 0) {
        data[o] = 0;
        data[o + 1] = 0;
        data[o + 2] = 0;
        data[o + 3] = 0;
        continue;
      }
      // Normalize heat into 0..1 visual melt/glow scale.
      const h = heat[i];
      const t = Math.max(0, Math.min(1, 1 - Math.exp(-h * 1.85)));
      if (t < 0.02) {
        data[o] = 0;
        data[o + 1] = 0;
        data[o + 2] = 0;
        data[o + 3] = 0;
        continue;
      }

      if (kind === 'chocolate') {
        // Warm molten caramel -> bright orange -> glowing golden melt stripes
        const r = Math.min(255, Math.round(255 * Math.pow(t, 0.55)));
        const g = Math.min(255, Math.round(220 * Math.pow(t, 1.35)));
        const b = Math.min(255, Math.round(130 * Math.pow(t, 2.8)));
        const a = Math.min(245, Math.round(255 * Math.pow(t, 0.72)));
        data[o] = r;
        data[o + 1] = g;
        data[o + 2] = b;
        data[o + 3] = a;
      } else if (kind === 'water') {
        // Deep thermal orange-red -> bright yellow-white
        const r = Math.min(255, Math.round(255 * Math.pow(t, 0.5)));
        const g = Math.min(255, Math.round(205 * Math.pow(t, 1.5)));
        const b = Math.min(255, Math.round(90 * Math.pow(t, 2.6)));
        const a = Math.min(235, Math.round(240 * Math.pow(t, 0.78)));
        data[o] = r;
        data[o + 1] = g;
        data[o + 2] = b;
        data[o + 3] = a;
      } else {
        // Plate: ceramic rim barely glows (low sigma), food center glows warmly
        const r = Math.min(255, Math.round(255 * Math.pow(t, 0.58)));
        const g = Math.min(255, Math.round(180 * Math.pow(t, 1.45)));
        const b = Math.min(255, Math.round(80 * Math.pow(t, 2.8)));
        const a = Math.min(230, Math.round(240 * Math.pow(t, 0.8)));
        data[o] = r;
        data[o + 1] = g;
        data[o + 2] = b;
        data[o + 3] = a;
      }
    }

    this.heatCtx.putImageData(this.heatImg, 0, 0);
  }
}
