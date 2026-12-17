import type { SolverKind } from '../../sim/create';

export type HeroDemoId = 'cloak' | 'faraday' | 'stealth';

function isCoarseOrSmall(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const shortSide = Math.min(window.innerWidth, window.innerHeight);
  return (coarse && shortSide < 900) || shortSide < 680;
}

function isLowPower(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
  if (nav.connection?.saveData) return true;
  if (typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 && nav.deviceMemory <= 2) return true;
  const cores = nav.hardwareConcurrency ?? 8;
  return cores > 0 && cores <= 2;
}

/**
 * Choose a smooth, Apple-Silicon-friendly grid size for each hero demo,
 * gracefully degrading on WebGL2 fallback, mobile, or weak GPUs.
 * `?grid=` always overrides (rounded to a multiple of 16, 128..1024).
 */
export function chooseDemoGrid(demo: HeroDemoId, backend: SolverKind, search = location.search): number {
  const req = Number(new URLSearchParams(search).get('grid'));
  if (Number.isFinite(req) && req >= 128) {
    return Math.min(1024, Math.max(128, Math.round(req / 16) * 16));
  }
  const tight = isCoarseOrSmall() || isLowPower();
  if (demo === 'cloak') {
    if (backend === 'webgl2') return tight ? 224 : 320;
    return tight ? 352 : 512;
  }
  if (demo === 'stealth') {
    if (backend === 'webgl2') return tight ? 224 : 320;
    return tight ? 352 : 512;
  }
  // faraday uses the fast standard TMz solver
  if (backend === 'webgl2') return tight ? 256 : 384;
  return tight ? 384 : 640;
}

/** Default leapfrog substeps per animation frame for smooth visual speed. */
export function defaultStepsPerFrame(demo: HeroDemoId, backend: SolverKind, grid: number): number {
  const req = Number(new URLSearchParams(typeof location !== 'undefined' ? location.search : '').get('steps'));
  if (Number.isFinite(req) && req >= 1) return Math.min(16, Math.round(req));
  if (backend === 'webgl2' && grid >= 320) return demo === 'cloak' ? 3 : 4;
  if (demo === 'cloak') return grid >= 480 ? 5 : 4;
  if (demo === 'stealth') return grid >= 480 ? 5 : 4;
  return grid >= 512 ? 5 : 4;
}
