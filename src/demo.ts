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

/**
 * Ten seconds, no intro. Frame 0 is the apartment with the router already
 * transmitting (trace). At 3 s the view becomes the running |E|² heatmap
 * so the dead rooms show up. Any pointer press cancels it.
 */
export function startDemo(host: DemoHost) {
  const t0 = performance.now();
  let heated = false;
  const frame = () => {
    if (host.demoCancelled) return;
    const t = (performance.now() - t0) / 1000;
    if (!heated && t >= 3) {
      heated = true;
      host.setView('energy');
    }
    if (t < 10) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
