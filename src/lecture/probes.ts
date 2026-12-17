export interface FieldProbe {
  id: number;
  x: number;
  y: number;
  color: string;
  ez: number[];
  hMag: number[];
}

const PROBE_COLORS = ['#38bdf8', '#34d399', '#fbbf24', '#f87171'];
const MAX_PROBES = 4;
const HISTORY_LEN = 180;

export class ProbeStore {
  private probes: FieldProbe[] = [];
  private nextId = 1;

  list(): readonly FieldProbe[] {
    return this.probes;
  }

  setCoords(coords: ReadonlyArray<{ x: number; y: number }>) {
    this.probes = [];
    this.nextId = 1;
    for (const c of coords.slice(0, MAX_PROBES)) {
      this.add(c.x, c.y);
    }
  }

  add(x: number, y: number): FieldProbe {
    const rx = Math.round(x);
    const ry = Math.round(y);
    if (this.probes.length >= MAX_PROBES) {
      this.probes.shift();
    }
    const used = new Set(this.probes.map((p) => p.color));
    const color = PROBE_COLORS.find((c) => !used.has(c)) ?? PROBE_COLORS[(this.nextId - 1) % PROBE_COLORS.length];
    const probe: FieldProbe = {
      id: this.nextId++,
      x: rx,
      y: ry,
      color,
      ez: [],
      hMag: [],
    };
    this.probes.push(probe);
    return probe;
  }

  remove(id: number) {
    this.probes = this.probes.filter((p) => p.id !== id);
  }

  clear() {
    this.probes = [];
  }

  hitTest(x: number, y: number, radiusCells: number): FieldProbe | null {
    let best: FieldProbe | null = null;
    let bestD = radiusCells;
    for (const p of this.probes) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    return best;
  }

  pushSample(index: number, ez: number, hMag: number) {
    const p = this.probes[index];
    if (!p) return;
    p.ez.push(ez);
    p.hMag.push(hMag);
    if (p.ez.length > HISTORY_LEN) p.ez.shift();
    if (p.hMag.length > HISTORY_LEN) p.hMag.shift();
  }

  resetHistory() {
    for (const p of this.probes) {
      p.ez.length = 0;
      p.hMag.length = 0;
    }
  }

  toCoords(): Array<{ x: number; y: number }> {
    return this.probes.map((p) => ({ x: p.x, y: p.y }));
  }
}

/** Draw placed field probe markers onto the 2D overlay canvas. */
export function drawProbesOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  gridW: number,
  gridH: number,
  probes: readonly FieldProbe[],
) {
  if (!probes.length) return;
  const sx = width / gridW;
  const sy = height / gridH;
  ctx.save();
  ctx.font = '600 11px "SF Mono", "Menlo", "Consolas", monospace';
  ctx.textBaseline = 'middle';
  probes.forEach((p, idx) => {
    const px = (p.x + 0.5) * sx;
    const py = (p.y + 0.5) * sy;

    ctx.strokeStyle = '#0b0d12';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(px, py, 6.5, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = p.color;
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.arc(px, py, 6.5, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(px, py, 2.2, 0, Math.PI * 2);
    ctx.fill();

    const label = `P${idx + 1}`;
    const lx = Math.min(width - 28, px + 10);
    ctx.fillStyle = 'rgba(11, 13, 18, 0.85)';
    ctx.fillRect(lx - 3, py - 8, 22, 16);
    ctx.fillStyle = p.color;
    ctx.fillText(label, lx, py);
  });
  ctx.restore();
}

/** Draw live time-series traces (Ez solid, |H| dashed) on the probe oscilloscope canvas. */
export function drawProbeScope(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  probes: readonly FieldProbe[],
) {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#0b0d12';
  ctx.fillRect(0, 0, width, height);

  // Subtle horizontal grid + zero axis
  const midY = height / 2;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, height * 0.25);
  ctx.lineTo(width, height * 0.25);
  ctx.moveTo(0, height * 0.75);
  ctx.lineTo(width, height * 0.75);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(width, midY);
  ctx.stroke();

  let peak = 0.05;
  for (const p of probes) {
    for (const v of p.ez) peak = Math.max(peak, Math.abs(v));
  }
  const scale = (height * 0.42) / peak;

  for (const p of probes) {
    const n = p.ez.length;
    if (n < 2) continue;
    const dx = width / (HISTORY_LEN - 1);
    const x0 = width - (n - 1) * dx;

    // Ez(t) solid trace
    ctx.strokeStyle = p.color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = x0 + i * dx;
      const y = midY - p.ez[i] * scale;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // Scale label
  ctx.fillStyle = 'rgba(148, 163, 184, 0.8)';
  ctx.font = '10px "SF Mono", "Menlo", "Consolas", monospace';
  ctx.textBaseline = 'top';
  ctx.fillText(`±${peak.toFixed(2)}`, 5, 4);
}
