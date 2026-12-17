/**
 * Compare a simulated power map with handset RSSI.
 * One global dB offset, because the router's absolute power is unknown.
 */

export interface ErrorReport {
  /** Added to sim dB so it lines up with measured dBm. Least squares. */
  offset: number;
  rmse: number;
  mae: number;
  /** Rank correlation of sim vs measured. NaN when either side is constant. */
  spearman: number;
  count: number;
}

/** offset = mean(measured − sim). Minimizes Σ (measured − sim − offset)². */
export function fitDbOffset(simDb: readonly number[], measuredDbm: readonly number[]): number {
  if (simDb.length !== measuredDbm.length || simDb.length === 0) {
    throw new Error('sim and measured need the same non-zero length');
  }
  let sum = 0;
  for (let i = 0; i < simDb.length; i++) sum += measuredDbm[i] - simDb[i];
  return sum / simDb.length;
}

export function errorMetrics(simDb: readonly number[], measuredDbm: readonly number[]): ErrorReport {
  const offset = fitDbOffset(simDb, measuredDbm);
  let sq = 0;
  let abs = 0;
  for (let i = 0; i < simDb.length; i++) {
    const d = measuredDbm[i] - (simDb[i] + offset);
    sq += d * d;
    abs += Math.abs(d);
  }
  const n = simDb.length;
  return {
    offset,
    rmse: Math.sqrt(sq / n),
    mae: abs / n,
    spearman: spearman(simDb, measuredDbm),
    count: n,
  };
}

/** Average rank for ties, then Pearson correlation of the ranks. */
export function spearman(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length < 2) return Number.NaN;
  return pearson(ranks(a), ranks(b));
}

function ranks(xs: readonly number[]): number[] {
  const order = xs.map((v, i) => ({ v, i })).sort((p, q) => p.v - q.v);
  const out = new Array<number>(xs.length);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1].v === order[i].v) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) out[order[k].i] = avg;
    i = j + 1;
  }
  return out;
}

function pearson(a: readonly number[], b: readonly number[]): number {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const xa = a[i] - ma;
    const xb = b[i] - mb;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  if (da === 0 || db === 0) return Number.NaN;
  return num / Math.sqrt(da * db);
}

/** Mean of `field` inside a disk. Coordinates are Ez-sample indices. */
export function diskMean(
  field: ArrayLike<number>,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
): number {
  const r2 = radius * radius;
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(height - 1, Math.ceil(cy + radius));
  let sum = 0;
  let n = 0;
  for (let y = y0; y <= y1; y++) {
    const row = y * width;
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= r2) {
        sum += field[row + x];
        n++;
      }
    }
  }
  return n ? sum / n : 0;
}

/** 10·log10 of a power. Floor avoids −∞ on cells the wave has not reached. */
export function powerDb(power: number): number {
  return 10 * Math.log10(Math.max(power, 1e-20));
}

export function exposureWindow(values: readonly number[], pLo = 0.08, pHi = 0.98): { lo: number; hi: number } {
  if (!values.length) return { lo: -32, hi: -8 };
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))];
  let lo = at(pLo);
  let hi = at(pHi);
  if (!(hi > lo)) {
    const mid = (hi + lo) / 2;
    lo = mid - 4;
    hi = mid + 4;
  } else if (hi - lo < 6) {
    const mid = (hi + lo) / 2;
    lo = mid - 3;
    hi = mid + 3;
  }
  return { lo, hi };
}

/** Percentile window of 10·log10(|E|²), skipping untouched cells and the PML. */
export function energyExposure(
  field: ArrayLike<number>,
  width: number,
  height: number,
  pml: number,
): { lo: number; hi: number } {
  const y1 = Math.max(pml, height - pml);
  const x1 = Math.max(pml, width - pml);
  const spanX = Math.max(1, x1 - pml);
  const spanY = Math.max(1, y1 - pml);
  const step = Math.max(2, Math.floor(Math.sqrt((spanX * spanY) / 4096)));
  const maxSamples = Math.ceil(spanX / step) * Math.ceil(spanY / step);
  const buf = new Float32Array(maxSamples);
  let count = 0;
  for (let y = pml; y < y1; y += step) {
    const row = y * width;
    for (let x = pml; x < x1; x += step) {
      const p = field[row + x];
      if (p > 1e-6) buf[count++] = powerDb(p);
    }
  }
  if (count < 24) return { lo: -32, hi: -8 };
  const sorted = buf.subarray(0, count).sort();
  let lo = sorted[Math.floor(0.08 * (count - 1))];
  let hi = sorted[Math.floor(0.98 * (count - 1))];
  if (!(hi > lo)) {
    const mid = (hi + lo) / 2;
    lo = mid - 4;
    hi = mid + 4;
  } else if (hi - lo < 6) {
    const mid = (hi + lo) / 2;
    lo = mid - 3;
    hi = mid + 3;
  }
  return { lo, hi };
}

/** p98 of |Ez| inside the interior. The diverging map saturates here. */
export function ezExposure(field: ArrayLike<number>, width: number, height: number, pml: number): number {
  const y1 = Math.max(pml, height - pml);
  const x1 = Math.max(pml, width - pml);
  const spanX = Math.max(1, x1 - pml);
  const spanY = Math.max(1, y1 - pml);
  const step = Math.max(2, Math.floor(Math.sqrt((spanX * spanY) / 4096)));
  const maxSamples = Math.ceil(spanX / step) * Math.ceil(spanY / step);
  const buf = new Float32Array(maxSamples);
  let count = 0;
  for (let y = pml; y < y1; y += step) {
    const row = y * width;
    for (let x = pml; x < x1; x += step) {
      const a = Math.abs(field[row + x]);
      if (a > 1e-4) buf[count++] = a;
    }
  }
  if (count < 24) return 0.25;
  const sorted = buf.subarray(0, count).sort();
  return Math.max(1e-3, sorted[Math.floor(0.98 * (count - 1))]);
}
