import { arrayPhase } from '../../sim/constants';
import { pmlFor, type Scene, type SceneSource, type Shape } from '../../scene';

export interface BeamConfig {
  /** Number of phased-array elements (4–32). */
  elements: number;
  /** Inter-element spacing in wavelengths (d / λ, 0.25–1.5). */
  spacingLambda: number;
  /** Main-lobe steering angle in degrees (-75° to +75°, +y is positive). */
  steerDeg: number;
  /** Smoothly sweep the beam until the user moves the pointer or touches. */
  autoSweep: boolean;
  /** Quarter-wave PEC reflector behind the array to direct energy forward. */
  reflector: boolean;
}

export const DEFAULT_BEAM_CONFIG: BeamConfig = {
  elements: 12,
  spacingLambda: 0.5,
  steerDeg: 0,
  autoSweep: true,
  reflector: true,
};

export const MIN_ELEMENTS = 4;
export const MAX_ELEMENTS = 32;
export const MIN_SPACING = 0.25;
export const MAX_SPACING = 1.5;
export const MAX_STEER_DEG = 75;

export function clampBeamConfig(partial?: Partial<BeamConfig>): BeamConfig {
  const base = { ...DEFAULT_BEAM_CONFIG, ...partial };
  return {
    elements: Math.max(MIN_ELEMENTS, Math.min(MAX_ELEMENTS, Math.round(base.elements))),
    spacingLambda: Math.round(Math.max(MIN_SPACING, Math.min(MAX_SPACING, base.spacingLambda)) * 100) / 100,
    steerDeg: Math.max(-MAX_STEER_DEG, Math.min(MAX_STEER_DEG, base.steerDeg)),
    autoSweep: Boolean(base.autoSweep),
    reflector: base.reflector !== false,
  };
}

/**
 * Pick cells-per-wavelength so the array aperture stays well inside the CPML
 * while maintaining crisp wave propagation (>= 10 cells/λ).
 */
export function beamLambdaForGrid(
  w: number,
  h: number,
  elements: number,
  spacingLambda: number,
): number {
  const pml = pmlFor(Math.min(w, h));
  const usableH = Math.max(64, h - 2 * pml - 12);
  const preferred = Math.max(14, Math.min(28, Math.round(Math.min(w, h) * 0.028)));
  const apertureLambdas = Math.max(1, (elements - 1) * spacingLambda);
  const maxLam = Math.floor(usableH / apertureLambdas);
  return Math.max(8, Math.min(preferred, maxLam));
}

/** Array center in grid cell coordinates. */
export function beamArrayCenter(w: number, h: number): { x: number; y: number } {
  return { x: Math.round(w * 0.27), y: (h - 1) / 2 };
}

/**
 * Compute steering angle (degrees) from the array center toward a pointer target.
 * Positive angles point downward (+y), matching `arrayPhase`.
 */
export function steeringAngleFromPoint(
  arrayX: number,
  arrayY: number,
  targetX: number,
  targetY: number,
  maxDeg = MAX_STEER_DEG,
): number {
  const dx = Math.max(1, targetX - arrayX);
  const dy = targetY - arrayY;
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  return Math.max(-maxDeg, Math.min(maxDeg, deg));
}

/**
 * Normalized linear array factor |AF(θ)| ∈ [0, 1] for an N-element uniform
 * linear array with spacing `d/λ` steered to `steerDeg`.
 *
 *   ψ(θ) = 2π (d/λ) (sin θ − sin θ₀)
 *   |AF(θ)| = |sin(N ψ / 2) / (N sin(ψ / 2))|
 */
export function arrayFactor(
  thetaDeg: number,
  elements: number,
  spacingLambda: number,
  steerDeg: number,
): number {
  const n = Math.max(1, Math.round(elements));
  const theta = (thetaDeg * Math.PI) / 180;
  const theta0 = (steerDeg * Math.PI) / 180;
  const psi = 2 * Math.PI * spacingLambda * (Math.sin(theta) - Math.sin(theta0));
  const half = psi * 0.5;
  const denom = Math.sin(half);
  if (Math.abs(denom) < 1e-9) return 1;
  return Math.min(1, Math.abs(Math.sin(n * half) / (n * denom)));
}

/**
 * Exact visible grating lobe angles in (-90°, +90°).
 * Grating lobes occur where sin(θ_g) = sin(θ₀) + m / (d/λ) for integer m ≠ 0.
 * When d/λ ≤ 0.5, no grating lobes appear for any |θ₀| < 90°.
 */
export function gratingLobeAngles(spacingLambda: number, steerDeg: number): number[] {
  if (spacingLambda <= 0) return [];
  const sin0 = Math.sin((steerDeg * Math.PI) / 180);
  const step = 1 / spacingLambda;
  const maxM = Math.ceil(2 * spacingLambda) + 1;
  const angles: number[] = [];
  for (let m = -maxM; m <= maxM; m++) {
    if (m === 0) continue;
    const sinG = sin0 + m * step;
    if (sinG > -0.999 && sinG < 0.999) {
      angles.push((Math.asin(sinG) * 180) / Math.PI);
    }
  }
  angles.sort((a, b) => a - b);
  return angles;
}

/**
 * Approximate 3 dB (half-power) beamwidth in degrees for a broadside/steered ULA.
 */
export function halfPowerBeamwidthDeg(
  elements: number,
  spacingLambda: number,
  steerDeg: number,
): number {
  const cos0 = Math.max(0.2, Math.cos((steerDeg * Math.PI) / 180));
  const rad = 0.886 / Math.max(0.5, elements * spacingLambda * cos0);
  return Math.min(180, (rad * 180) / Math.PI);
}

/** Build the beam-steering Scene for the given grid size and configuration. */
export function buildBeamScene(
  w: number,
  h: number,
  partial?: Partial<BeamConfig>,
): Scene {
  const cfg = clampBeamConfig(partial);
  const lam = beamLambdaForGrid(w, h, cfg.elements, cfg.spacingLambda);
  const d = cfg.spacingLambda * lam;
  const center = beamArrayCenter(w, h);
  const amp = Math.max(0.18, Math.min(0.65, 2.8 / Math.sqrt(cfg.elements)));

  const sources: SceneSource[] = [];
  for (let i = 0; i < cfg.elements; i++) {
    const y = center.y + (i - (cfg.elements - 1) / 2) * d;
    sources.push({
      kind: 'sine',
      x: center.x,
      y,
      amplitude: amp,
      phase: arrayPhase(y, center.y, cfg.steerDeg, lam),
      array: true,
    });
  }

  const shapes: Shape[] = [];
  if (cfg.reflector) {
    const face = center.x - Math.max(3, Math.round(lam / 4));
    const thick = Math.max(4, Math.round(w * 0.01));
    const span = Math.min(h - 2 * pmlFor(Math.min(w, h)) - 8, (cfg.elements + 1) * d + lam * 0.5);
    shapes.push({
      kind: 'rect',
      material: 'pec',
      x: face - thick,
      y: center.y - span / 2,
      w: thick,
      h: span,
    });
  }

  return {
    version: 1,
    grid: { width: w, height: h },
    shapes,
    sources,
    params: {
      cellsPerLambda: lam,
      epsR: 4,
      stepsPerFrame: 4,
      view: 'ez',
      steerDeg: cfg.steerDeg,
      preset: 'beam',
      simTime: 0,
      gain: 2.6,
      beam: {
        elements: cfg.elements,
        spacingLambda: cfg.spacingLambda,
        autoSweep: cfg.autoSweep,
        reflector: cfg.reflector,
      },
    },
  };
}
