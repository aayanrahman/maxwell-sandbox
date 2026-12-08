import { presetPhased, presetSolidWall, slitRects, type Scene, type SlitRect } from './scene';

/** What `?demo=1` drives. The UI implements this; the script does not touch the GPU itself. */
export interface DemoHost {
  readonly grid: { width: number; height: number };
  demoCancelled: boolean;
  loadScene(scene: Scene): void;
  /** Grow the air slits from nothing to their full opening. `u` is 0..1. */
  revealSlits(slits: SlitRect[], u: number): void;
  setSteer(deg: number): void;
}

/**
 * Ten-second silent sequence for the launch clip:
 * a solid wall, slits drawn open so the wave diffracts, then the phased array steers −60° → +60°.
 * Any pointer press cancels it.
 */
export function startDemo(host: DemoHost) {
  const { width, height } = host.grid;
  const slits = slitRects(width, height);
  host.loadScene(presetSolidWall(width, height));
  const t0 = performance.now();
  let array = false;
  let opened = false;

  const frame = () => {
    if (host.demoCancelled) return;
    const t = (performance.now() - t0) / 1000;
    if (t >= 1.15 && t < 3.5) {
      host.revealSlits(slits, Math.min(1, (t - 1.15) / 2.2));
    } else if (t >= 3.5 && !opened) {
      opened = true;
      host.revealSlits(slits, 1);
    }
    if (t >= 4.7 && !array) {
      array = true;
      const scene = presetPhased(width, height, -60);
      host.loadScene(scene);
    }
    if (array && t >= 5.3 && t <= 10.4) {
      const u = Math.min(1, (t - 5.3) / 4.8);
      host.setSteer(-60 + u * 120);
    }
    if (t < 11.2) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
