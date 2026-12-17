import { DT, LINE_HIT, MAT_AIR, MAT_PEC, caCb, unpackMaterial } from '../sim/constants';
import { distToSeg } from '../sim/cpu';
import type { CellSample, SourceSpec } from '../sim/types';

export type DominantTerm = 'curl' | 'loss' | 'source' | 'pec' | 'quiet';

export interface CellAnalysis {
  x: number;
  y: number;
  ez: number;
  hx: number;
  hy: number;
  hMag: number;
  poyntingMag: number;
  matKind: number;
  matName: string;
  epsR: number;
  sigma: number;
  ca: number;
  cb: number;
  curlH: number;
  curlTerm: number;
  lossTerm: number;
  sourceTerm: number;
  dominant: DominantTerm;
}

function sourceWaveform(src: SourceSpec, t: number): number {
  if (src.kind === 1) {
    const x = (t - src.t0) / Math.max(src.tau, 1e-4);
    const g = Math.exp(-x * x);
    if (src.omega === 0) return g;
    return g * Math.sin(src.omega * (t - src.t0));
  }
  return Math.sin(src.omega * t + src.phase);
}

export function materialLabel(kind: number, epsR: number, sigma: number): string {
  if (kind === MAT_AIR) return 'air';
  if (kind === MAT_PEC) return 'PEC';
  if (kind === 3) return 'drywall';
  if (kind === 4) return 'concrete';
  if (kind === 5) return 'glass';
  if (kind === 6) return 'wood';
  return sigma > 0 ? `lossy εr=${epsR.toFixed(1)}` : `dielectric εr=${epsR.toFixed(1)}`;
}

/**
 * Evaluate the discrete TMz Ampère update terms at a single Yee cell (x, y):
 *
 *   Ez^{n+1} = Ca·Ez^n + Cb·[(Hy(i,j)−Hy(i−1,j)) − (Hx(i,j)−Hx(i,j−1))] + J_src
 *
 * Rewritten as ΔEz = [−(1 − Ca)·Ez^n] + [Cb·(∇×H)_z] + [J_src],
 * so we can compare the conductivity loss term, curl-of-H term, and source term directly.
 */
export function analyzeCell(
  x: number,
  y: number,
  sample: CellSample,
  sources: readonly SourceSpec[],
  time: number,
  dt = DT,
): CellAnalysis {
  const { kind, epsR, sigma } = unpackMaterial(sample.material);
  const { ca, cb } = caCb(sample.material, dt);

  const hxCenter = 0.5 * (sample.hx + sample.hxPrev);
  const hyCenter = 0.5 * (sample.hy + sample.hyPrev);
  const hMag = Math.hypot(hxCenter, hyCenter);
  const poyntingMag = Math.abs(sample.ez) * hMag;

  const dHy = sample.hy - sample.hyPrev;
  const dHx = sample.hx - sample.hxPrev;
  const curlH = dHy - dHx;
  const curlTerm = cb * curlH;
  const lossTerm = ca === 1 ? 0 : -(1 - ca) * sample.ez;

  let sourceTerm = 0;
  if (kind !== MAT_PEC) {
    for (const src of sources) {
      let hit = false;
      if (src.kind === 2) {
        hit = distToSeg(x, y, src.x, src.y, src.x2, src.y2) <= LINE_HIT;
      } else {
        hit = x === Math.floor(src.x + 0.5) && y === Math.floor(src.y + 0.5);
      }
      if (hit) {
        sourceTerm += src.amplitude * sourceWaveform(src, time);
      }
    }
  }

  let dominant: DominantTerm = 'quiet';
  if (kind === MAT_PEC) {
    dominant = 'pec';
  } else {
    const aCurl = Math.abs(curlTerm);
    const aLoss = Math.abs(lossTerm);
    const aSrc = Math.abs(sourceTerm);
    const peak = Math.max(aCurl, aLoss, aSrc);
    if (peak > 1e-5) {
      if (aSrc >= aCurl && aSrc >= aLoss) dominant = 'source';
      else if (aLoss >= aCurl && aLoss >= aSrc) dominant = 'loss';
      else dominant = 'curl';
    }
  }

  return {
    x,
    y,
    ez: sample.ez,
    hx: hxCenter,
    hy: hyCenter,
    hMag,
    poyntingMag,
    matKind: kind,
    matName: materialLabel(kind, epsR, sigma),
    epsR,
    sigma,
    ca,
    cb,
    curlH,
    curlTerm,
    lossTerm,
    sourceTerm,
    dominant,
  };
}
