import type { Scene } from './scene';

/** What `?demo=1` drives. The floor plan is already on screen when this starts. */
export interface DemoHost {
  readonly grid: { width: number; height: number };
  demoCancelled: boolean;
  loadScene(scene: Scene): void;
  drawWall(u: number): void;
  /** Close the structural doorway from the top down. `u` is 0..1. */
  sealDoor(u: number): void;
  /** Crosshair in grid-normalized coordinates. `on` false hides it. */
  setPen(nx: number, ny: number, on: boolean): void;
  setGain(gain: number): void;
  setSteer(deg: number): void;
  setView(mode: 'ez' | 'energy'): void;
}

/** Wall-clock length of `?demo=1`. */
export const DEMO_SECONDS = 10;
/** Bright phosphor for the clip. The live default stays lower. */
export const DEMO_GAIN = 6.4;
/** Pen starts closing the doorway, and finishes before the wavefront arrives. */
export const DEMO_DRAW_AT = 0.2;
export const DEMO_DRAW_END = 1.2;
/** Heat map. By now the new wall has a dark room behind it. */
export const DEMO_HEAT_AT = 4.2;

/**
 * Ten seconds, no intro. Frame 0 is a few bright rings around the router.
 * A crosshair then seals the doorway. The rings hit that new wall and stop.
 * The heat map is the payoff: the router room stays lit, the far rooms go dark.
 * `t` is seconds of the script, so a capture loop can pass a virtual clock.
 */
export function applyDemoTime(host: DemoHost, t: number) {
  if (host.demoCancelled) return;
  host.setGain(DEMO_GAIN);
  if (t < DEMO_DRAW_AT) {
    host.setView('ez');
    host.setPen(0, 0, false);
    return;
  }
  if (t < DEMO_HEAT_AT) {
    host.setView('ez');
    const u = t < DEMO_DRAW_END ? (t - DEMO_DRAW_AT) / (DEMO_DRAW_END - DEMO_DRAW_AT) : 1;
    host.sealDoor(u);
    return;
  }
  host.sealDoor(1);
  host.setPen(0, 0, false);
  host.setView('energy');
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
