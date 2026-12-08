import type { Scene } from './scene';

/** What `?demo=1` drives. The floor plan is already on screen when this starts. */
export interface DemoHost {
  readonly grid: { width: number; height: number };
  demoCancelled: boolean;
  loadScene(scene: Scene): void;
  drawWall(u: number): void;
  setSteer(deg: number): void;
  setView(mode: 'ez' | 'energy'): void;
}

/** Wall-clock length of `?demo=1`, and when the trace flips to the heat map. */
export const DEMO_SECONDS = 10;
export const DEMO_HEAT_AT = 2.4;

/**
 * Ten seconds, no intro. The apartment and the router are already on screen.
 * The trace runs until DEMO_HEAT_AT, then the view becomes the running |E|²
 * heatmap so the dead rooms show up. Any pointer press cancels it.
 * `t` is seconds from the start of the script, not from process start, so a
 * capture loop can pass a virtual clock.
 */
export function applyDemoTime(host: DemoHost, t: number) {
  if (host.demoCancelled) return;
  if (t >= DEMO_HEAT_AT) host.setView('energy');
}

export function startDemo(host: DemoHost) {
  const t0 = performance.now();
  const frame = () => {
    if (host.demoCancelled) return;
    const t = (performance.now() - t0) / 1000;
    applyDemoTime(host, t);
    if (t < DEMO_SECONDS) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
