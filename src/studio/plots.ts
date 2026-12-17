import type { AnalysisResult, RadiationPattern, SweepTrace } from './types';

const FONT_MONO = 'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace';
const FONT_SANS = '"Inter Variable", "Inter", -apple-system, BlinkMacSystemFont, sans-serif';

export interface SParamPlotOptions {
  result: AnalysisResult;
  activeFreqGhz: number;
  hoverFreqGhz: number | null;
  showS21: boolean;
  sweepTraces?: readonly SweepTrace[];
}

/**
 * Draw the clean S11 (and optional S21 / parameter sweep) return-loss plot.
 * Returns the plot box in CSS pixels so pointer hover/click maps accurately to frequency.
 */
export function drawSParamPlot(
  canvas: HTMLCanvasElement,
  opts: SParamPlotOptions,
): { left: number; right: number; top: number; bottom: number } {
  const { ctx, w, h } = prepareCanvas(canvas);
  const padL = 42;
  const padR = 14;
  const padT = 16;
  const padB = 28;
  const plotW = Math.max(20, w - padL - padR);
  const plotH = Math.max(20, h - padT - padB);

  const { result, activeFreqGhz, hoverFreqGhz, showS21, sweepTraces } = opts;
  const freqs = result.freqsGhz;
  const fMin = freqs[0];
  const fMax = freqs[freqs.length - 1];
  const yMax = 0;
  const yMin = -40;

  const xOf = (f: number) => padL + ((f - fMin) / Math.max(1e-6, fMax - fMin)) * plotW;
  const yOf = (db: number) => padT + ((yMax - Math.max(yMin, Math.min(yMax, db))) / (yMax - yMin)) * plotH;

  // Background
  ctx.fillStyle = '#080c15';
  ctx.fillRect(0, 0, w, h);

  // Plot frame fill
  ctx.fillStyle = 'rgba(15, 21, 34, 0.55)';
  ctx.fillRect(padL, padT, plotW, plotH);

  // Horizontal dB grid lines
  ctx.font = `10px ${FONT_MONO}`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let db = 0; db >= yMin; db -= 10) {
    const y = yOf(db);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    if (db === -10) {
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.35)';
    } else {
      ctx.setLineDash([]);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
    }
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = db === -10 ? 'rgba(52, 211, 153, 0.78)' : '#64748b';
    ctx.fillText(`${db}`, padL - 6, y);
  }

  // Vertical frequency grid lines
  const fTicks = 4;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let k = 0; k <= fTicks; k++) {
    const f = fMin + (k / fTicks) * (fMax - fMin);
    const x = xOf(f);
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#64748b';
    ctx.fillText(`${f.toFixed(1)}`, x, padT + plotH + 6);
  }

  // Axis unit labels
  ctx.fillStyle = '#475569';
  ctx.font = `9.5px ${FONT_SANS}`;
  ctx.textAlign = 'right';
  ctx.fillText('GHz', padL + plotW, padT + plotH + 16);
  ctx.save();
  ctx.translate(11, padT + plotH * 0.5);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.fillText('dB', 0, 0);
  ctx.restore();

  // Clip to plot region for traces
  ctx.save();
  ctx.beginPath();
  ctx.rect(padL, padT, plotW, plotH);
  ctx.clip();

  // Parameter sweep overlaid traces (Advanced)
  if (sweepTraces && sweepTraces.length > 0) {
    const palette = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#22d3ee'];
    for (let t = 0; t < sweepTraces.length; t++) {
      const tr = sweepTraces[t];
      ctx.beginPath();
      for (let i = 0; i < tr.freqsGhz.length; i++) {
        const x = xOf(tr.freqsGhz[i]);
        const y = yOf(tr.s11Db[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = palette[t % palette.length];
      ctx.lineWidth = 1.6;
      ctx.globalAlpha = 0.85;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  } else {
    // Primary S11 trace with subtle gradient fill
    const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    grad.addColorStop(0, 'rgba(56, 189, 248, 0.22)');
    grad.addColorStop(1, 'rgba(56, 189, 248, 0.01)');

    ctx.beginPath();
    for (let i = 0; i < freqs.length; i++) {
      const x = xOf(freqs[i]);
      const y = yOf(result.s11Db[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.lineTo(xOf(freqs[freqs.length - 1]), padT + plotH);
    ctx.lineTo(xOf(freqs[0]), padT + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // S11 stroke
    ctx.beginPath();
    for (let i = 0; i < freqs.length; i++) {
      const x = xOf(freqs[i]);
      const y = yOf(result.s11Db[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // S21 transmission curve if 2-port
    if (showS21 && result.s21Db) {
      ctx.beginPath();
      for (let i = 0; i < freqs.length; i++) {
        const x = xOf(freqs[i]);
        const y = yOf(result.s21Db[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = '#34d399';
      ctx.lineWidth = 1.8;
      ctx.stroke();
    }
  }

  // Active CW frequency vertical cursor
  if (activeFreqGhz >= fMin && activeFreqGhz <= fMax) {
    const ax = xOf(activeFreqGhz);
    ctx.beginPath();
    ctx.moveTo(ax, padT);
    ctx.lineTo(ax, padT + plotH);
    ctx.strokeStyle = 'rgba(251, 146, 60, 0.55)';
    ctx.lineWidth = 1.25;
    ctx.setLineDash([3, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Resonance markers
  if (!sweepTraces || sweepTraces.length === 0) {
    for (const res of result.resonances) {
      const rx = xOf(res.freqGhz);
      const ry = yOf(res.s11Db);
      ctx.beginPath();
      ctx.arc(rx, ry, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#05070c';
      ctx.fill();
      ctx.strokeStyle = '#7dd3fc';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  // Hover crosshair
  if (hoverFreqGhz !== null && hoverFreqGhz >= fMin && hoverFreqGhz <= fMax) {
    const hx = xOf(hoverFreqGhz);
    const idx = Math.round(((hoverFreqGhz - fMin) / Math.max(1e-6, fMax - fMin)) * (freqs.length - 1));
    const clampedIdx = Math.max(0, Math.min(freqs.length - 1, idx));
    const hy = yOf(result.s11Db[clampedIdx]);

    ctx.beginPath();
    ctx.moveTo(hx, padT);
    ctx.lineTo(hx, padT + plotH);
    ctx.strokeStyle = 'rgba(241, 245, 249, 0.25)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(hx, hy, 4, 0, Math.PI * 2);
    ctx.fillStyle = '#38bdf8';
    ctx.fill();
  }

  ctx.restore();

  // Crisp plot border
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = 1;
  ctx.strokeRect(padL + 0.5, padT + 0.5, plotW - 1, plotH - 1);

  // Compact top-right trace legend
  ctx.font = `10px ${FONT_SANS}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  if (sweepTraces && sweepTraces.length > 0) {
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(`Sweep (${sweepTraces.length} runs)`, padL + plotW - 6, padT + 10);
  } else {
    ctx.fillStyle = '#7dd3fc';
    ctx.fillText('S11', padL + plotW - 6, padT + 10);
    if (showS21 && result.s21Db) {
      ctx.fillStyle = '#34d399';
      ctx.fillText('S21', padL + plotW - 32, padT + 10);
    }
  }

  return { left: padL, right: padL + plotW, top: padT, bottom: padT + plotH };
}

/**
 * Draw the crisp 360° Far-Field Radiation Pattern polar plot.
 * Orientation matches the canvas: 0° = +x (right), -90° = -y (up), +90° = +y (down).
 */
export function drawRadiationPlot(canvas: HTMLCanvasElement, pattern: RadiationPattern): void {
  const { ctx, w, h } = prepareCanvas(canvas);
  ctx.fillStyle = '#080c15';
  ctx.fillRect(0, 0, w, h);

  const cx = w * 0.5;
  const cy = h * 0.5;
  const radius = Math.max(24, Math.min(w, h) * 0.5 - 24);
  const dbMin = -30;

  // Radial spokes every 30°
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
  ctx.lineWidth = 1;
  for (let deg = 0; deg < 360; deg += 30) {
    const rad = (deg * Math.PI) / 180;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(rad) * radius, cy + Math.sin(rad) * radius);
    ctx.stroke();
  }

  // Concentric dB circles (0, -10, -20 dB)
  const rings = [0, -10, -20];
  ctx.font = `9.5px ${FONT_MONO}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const db of rings) {
    const r = radius * ((db - dbMin) / -dbMin);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = db === 0 ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0.07)';
    ctx.stroke();
    if (db < 0) {
      ctx.fillStyle = '#475569';
      ctx.fillText(`${db}dB`, cx + 3, cy - r + 1);
    }
  }

  // Cardinal angle labels matching canvas axes
  ctx.fillStyle = '#64748b';
  ctx.font = `10px ${FONT_MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('0°', cx + radius + 12, cy);
  ctx.fillText('180°', cx - radius - 14, cy);
  ctx.fillText('−90°', cx, cy - radius - 11);
  ctx.fillText('+90°', cx, cy + radius + 11);

  // Polar pattern polygon
  ctx.beginPath();
  for (let i = 0; i < pattern.anglesDeg.length; i++) {
    const rad = (pattern.anglesDeg[i] * Math.PI) / 180;
    const db = Math.max(dbMin, Math.min(0, pattern.magDb[i]));
    const r = radius * ((db - dbMin) / -dbMin);
    const x = cx + Math.cos(rad) * r;
    const y = cy + Math.sin(rad) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();

  const radGrad = ctx.createRadialGradient(cx, cy, 4, cx, cy, radius);
  radGrad.addColorStop(0, 'rgba(56, 189, 248, 0.08)');
  radGrad.addColorStop(1, 'rgba(56, 189, 248, 0.34)');
  ctx.fillStyle = radGrad;
  ctx.fill();
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Peak direction ray
  const peakRad = (pattern.peakAngleDeg * Math.PI) / 180;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(peakRad) * radius, cy + Math.sin(peakRad) * radius);
  ctx.strokeStyle = 'rgba(251, 146, 60, 0.65)';
  ctx.lineWidth = 1.25;
  ctx.setLineDash([3, 3]);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.beginPath();
  ctx.arc(cx + Math.cos(peakRad) * radius, cy + Math.sin(peakRad) * radius, 3.5, 0, Math.PI * 2);
  ctx.fillStyle = '#fb923c';
  ctx.fill();
}

/** Draw a clean interactive Smith Chart (Advanced mode). */
export function drawSmithChart(canvas: HTMLCanvasElement, result: AnalysisResult, activeFreqGhz: number): void {
  const { ctx, w, h } = prepareCanvas(canvas);
  ctx.fillStyle = '#080c15';
  ctx.fillRect(0, 0, w, h);

  const cx = w * 0.5;
  const cy = h * 0.5;
  const R = Math.max(24, Math.min(w, h) * 0.5 - 16);

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.clip();

  ctx.fillStyle = 'rgba(15, 21, 34, 0.55)';
  ctx.fillRect(cx - R, cy - R, 2 * R, 2 * R);

  // Real axis
  ctx.beginPath();
  ctx.moveTo(cx - R, cy);
  ctx.lineTo(cx + R, cy);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Constant resistance circles: center (r/(1+r), 0), radius 1/(1+r)
  for (const rVal of [0.2, 0.5, 1, 2, 5]) {
    const cr = R / (1 + rVal);
    const rx = cx + R * (rVal / (1 + rVal));
    ctx.beginPath();
    ctx.arc(rx, cy, cr, 0, Math.PI * 2);
    ctx.strokeStyle = rVal === 1 ? 'rgba(56, 189, 248, 0.22)' : 'rgba(255, 255, 255, 0.07)';
    ctx.stroke();
  }

  // Constant reactance arcs: center (1, 1/x), radius 1/|x|
  for (const xVal of [0.5, 1, 2, -0.5, -1, -2]) {
    const xr = R / Math.abs(xVal);
    const xy = cy - R / xVal; // +jX upward
    ctx.beginPath();
    ctx.arc(cx + R, xy, xr, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.stroke();
  }

  // S11 trajectory colored by frequency (cool cyan -> warm amber)
  const n = result.s11.length;
  for (let i = 1; i < n; i++) {
    const a = result.s11[i - 1];
    const b = result.s11[i];
    const t = i / Math.max(1, n - 1);
    const r = Math.round(56 + t * (251 - 56));
    const g = Math.round(189 + t * (146 - 189));
    const bl = Math.round(248 + t * (60 - 248));
    ctx.beginPath();
    ctx.moveTo(cx + a.re * R, cy - a.im * R);
    ctx.lineTo(cx + b.re * R, cy - b.im * R);
    ctx.strokeStyle = `rgb(${r},${g},${bl})`;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // Active frequency marker
  let bestI = 0;
  let bestD = Infinity;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(result.freqsGhz[i] - activeFreqGhz);
    if (d < bestD) {
      bestD = d;
      bestI = i;
    }
  }
  const activeG = result.s11[bestI];
  ctx.beginPath();
  ctx.arc(cx + activeG.re * R, cy - activeG.im * R, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = '#fb923c';
  ctx.fill();
  ctx.strokeStyle = '#05070c';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.restore();

  // Outer unit circle
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
}

function prepareCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(10, Math.floor(canvas.clientWidth) || canvas.width || 300);
  const h = Math.max(10, Math.floor(canvas.clientHeight) || canvas.height || 180);
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}
