/**
 * Backend contract shared by the WebGPU solver and a future WebGL2 solver.
 * The UI talks only to MaxwellBackend. See docs/ARCHITECTURE.md.
 */

export interface GridConfig {
  width: number;
  height: number;
  /** CPML thickness in cells. The outer cell is a PEC back-wall. */
  pml: number;
}

export interface RenderView {
  /** 'ez' is the signed field. 'energy' is the time average of |Ez|². */
  mode: 'ez' | 'energy';
  /** Kept for older callers. Exposure is the percentile window (lo, hi). */
  gain: number;
  showMaterials: boolean;
  /** 0 inferno, 1 turbo, 2 coolwarm. Energy views use 0 or 1. Ez uses 2. */
  cmap?: number;
  /** Low end of the window. dB for energy, unused for Ez. */
  lo?: number;
  /** High end. dB for energy, |Ez| saturation for the diverging map. */
  hi?: number;
  /**
   * Radius (in cells) for wall-aware linear |E|² spatial averaging in energy view.
   * 0 disables spatial averaging.
   */
  smoothRadius?: number;
}

/**
 * A source injected on Ez after the E update.
 *
 * kind 0: continuous sine point at round(x), round(y)
 * kind 1: gaussian pulse point. Envelope peaks at t0. omega 0 → baseband gaussian.
 * kind 2: continuous sine line from (x, y) to (x2, y2)
 */
export interface SourceSpec {
  id: number;
  kind: 0 | 1 | 2;
  x: number;
  y: number;
  x2: number;
  y2: number;
  amplitude: number;
  omega: number;
  phase: number;
  t0: number;
  tau: number;
}

export interface MaxwellBackend {
  readonly kind: 'webgpu' | 'webgl2';
  readonly width: number;
  readonly height: number;
  readonly dx: number;
  readonly dt: number;
  readonly courant: number;
  /** Simulation time in cell-lengths. The field at this time is Ez after the last step. */
  time: number;

  /** Replace the material buffer. `words.length` must be width*height, row-major. */
  setMaterials(words: Uint32Array): void;
  /** Paint a disk in cell space and upload the dirty rows. */
  stampDisk(cx: number, cy: number, radius: number, word: number): void;
  /** Paint an axis-aligned rectangle [x, x+w) × [y, y+h). */
  stampRect(x: number, y: number, w: number, h: number, word: number): void;
  setSources(sources: readonly SourceSpec[]): void;
  /** Leapfrog `n` times: update H (and CPML), update E (and CPML), inject sources. */
  step(n: number): void;
  /**
   * Invert one leapfrog step. Exact in lossless cells (air, glass, PEC)
   * outside the CPML. The absorber is not reversed. Optional: a backend
   * without it simply has no rewind control.
   */
  stepBackward?(n: number): void;
  resetFields(): void;
  /** Match the drawing buffer to the canvas CSS size. */
  resize(): void;
  render(view: RenderView): void;
  /** Copy Ez back to the CPU. Required so tests can compare backends. */
  readEz(): Promise<Float32Array>;
  /** Copy the running average of Ez². Same layout as readEz. */
  readEnergy(): Promise<Float32Array>;
  dispose(): void;
}

export class WebGPUUnavailableError extends Error {
  readonly code = 'WEBGPU_UNAVAILABLE' as const;
  constructor(message: string) {
    super(message);
    this.name = 'WebGPUUnavailableError';
  }
}
