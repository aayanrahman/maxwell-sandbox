import { arrayFactor, gratingLobeAngles } from './math';

export interface PolarPlotOptions {
  elements: number;
  spacingLambda: number;
  steerDeg: number;
  dark?: boolean;
}

/**
 * Draw a forward-hemisphere (-90° to +90°) array-factor polar plot.
 * 0° points right (+x) and +90° points down (+y), matching the simulation canvas.
 */
export function drawPolarPlot(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  opts: PolarPlotOptions,
) {
  const dark = Boolean(opts.dark);
  const bg = dark ? '#141210' : '#f4f1ea';
  const ink = dark ? '#f4f1ea' : '#1c1915';
  const muted = dark ? 'rgba(244,241,234,0.28)' : 'rgba(28,25,21,0.22)';
  const labelColor = dark ? 'rgba(244,241,234,0.75)' : '#575049';
  const mainFill = dark ? 'rgba(56, 189, 248, 0.24)' : 'rgba(29, 78, 216, 0.16)';
  const mainStroke = dark ? '#38bdf8' : '#1d4ed8';
  const warnColor = '#dc2626';

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  const cx = Math.round(width * 0.16);
  const cy = Math.round(height * 0.5);
  const R = Math.min(width - cx - 22, height * 0.44);

  // Concentric semicircular rings (0.25, 0.5, 0.75, 1.0)
  ctx.strokeStyle = muted;
  ctx.lineWidth = 1;
  for (const frac of [0.25, 0.5, 0.75, 1.0]) {
    ctx.beginPath();
    ctx.arc(cx, cy, R * frac, -Math.PI / 2, Math.PI / 2);
    ctx.stroke();
  }

  // Radial spokes and degree labels
  ctx.font = '10px "SF Mono", "Menlo", "Consolas", monospace';
  ctx.fillStyle = labelColor;
  ctx.textBaseline = 'middle';
  for (const deg of [-60, -30, 0, 30, 60]) {
    const rad = (deg * Math.PI) / 180;
    const x1 = cx + Math.cos(rad) * R;
    const y1 = cy + Math.sin(rad) * R;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(x1, y1);
    ctx.stroke();

    const lx = cx + Math.cos(rad) * (R + 11);
    const ly = cy + Math.sin(rad) * (R + 11);
    ctx.textAlign = deg === 0 ? 'left' : 'center';
    ctx.fillText(`${deg > 0 ? '+' : ''}${deg}°`, lx, ly);
  }

  // Array axis vertical line
  ctx.strokeStyle = ink;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cx, cy - R);
  ctx.lineTo(cx, cy + R);
  ctx.stroke();

  // Grating lobe rays (drawn underneath the AF curve)
  const gratings = gratingLobeAngles(opts.spacingLambda, opts.steerDeg);
  if (gratings.length > 0) {
    ctx.save();
    ctx.strokeStyle = warnColor;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([3, 3]);
    for (const gDeg of gratings) {
      const rad = (gDeg * Math.PI) / 180;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(rad) * R, cy + Math.sin(rad) * R);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Array factor lobe curve
  const samples = 240;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  for (let i = 0; i <= samples; i++) {
    const deg = -90 + (180 * i) / samples;
    const rad = (deg * Math.PI) / 180;
    const mag = arrayFactor(deg, opts.elements, opts.spacingLambda, opts.steerDeg);
    const r = mag * R;
    ctx.lineTo(cx + Math.cos(rad) * r, cy + Math.sin(rad) * r);
  }
  ctx.closePath();
  ctx.fillStyle = mainFill;
  ctx.fill();
  ctx.strokeStyle = mainStroke;
  ctx.lineWidth = 1.75;
  ctx.stroke();

  // Main-lobe steering ray
  const sRad = (opts.steerDeg * Math.PI) / 180;
  ctx.save();
  ctx.strokeStyle = ink;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(sRad) * R, cy + Math.sin(sRad) * R);
  ctx.stroke();
  ctx.restore();

  // Tip dot on main lobe
  ctx.fillStyle = mainStroke;
  ctx.beginPath();
  ctx.arc(cx + Math.cos(sRad) * R, cy + Math.sin(sRad) * R, 3.2, 0, Math.PI * 2);
  ctx.fill();

  // Grating lobe tip dots
  ctx.fillStyle = warnColor;
  for (const gDeg of gratings) {
    const rad = (gDeg * Math.PI) / 180;
    ctx.beginPath();
    ctx.arc(cx + Math.cos(rad) * R, cy + Math.sin(rad) * R, 3.2, 0, Math.PI * 2);
    ctx.fill();
  }
}
