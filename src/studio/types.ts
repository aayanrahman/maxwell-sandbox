export type BuiltinMaterialId = 'metal' | 'fr4' | 'glass' | 'water' | 'air' | 'rogers' | 'copper';

export interface StudioMaterial {
  id: string;
  name: string;
  shortName: string;
  /** 'pec' forces Ez = 0. 'air' is εr=1, σ=0. 'dielectric' uses epsR and sigmaSi. */
  kind: 'air' | 'pec' | 'dielectric';
  epsR: number;
  /** Physical conductivity in S/m. */
  sigmaSi: number;
  /** CSS hex color used for chip & CAD overlay. */
  color: string;
  /** True for the 5 core chips shown in Simple mode. */
  core?: boolean;
  /** Short honest physics description. */
  note: string;
}

export type ShapeKind = 'rect' | 'circle' | 'wire' | 'polygon' | 'arc';

export interface BaseShape {
  id: string;
  kind: ShapeKind;
  name: string;
  materialId: string;
  layer: string;
  visible: boolean;
  /** Rotation around shape center in degrees (clockwise on screen). */
  rotationDeg: number;
}

export interface RectShape extends BaseShape {
  kind: 'rect';
  /** Center X in mm. */
  x: number;
  /** Center Y in mm. */
  y: number;
  /** Width in mm. */
  w: number;
  /** Height in mm. */
  h: number;
}

export interface CircleShape extends BaseShape {
  kind: 'circle';
  x: number;
  y: number;
  /** Radius in mm. */
  r: number;
}

export interface WireShape extends BaseShape {
  kind: 'wire';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Line thickness in mm. */
  thickness: number;
}

export interface PolygonShape extends BaseShape {
  kind: 'polygon';
  /** Vertices in mm (absolute coordinates). */
  points: Array<[number, number]>;
}

export interface ArcShape extends BaseShape {
  kind: 'arc';
  x: number;
  y: number;
  radius: number;
  thickness: number;
  /** Start angle in degrees (0 = +x, 90 = +y). */
  startDeg: number;
  /** End angle in degrees. */
  endDeg: number;
}

export type StudioShape = RectShape | CircleShape | WireShape | PolygonShape | ArcShape;

export interface PortSpec {
  id: string;
  name: string;
  /** Center X in mm. */
  x: number;
  /** Center Y in mm. */
  y: number;
  /** Port span in mm. 0 = single-cell lumped point port; >0 = distributed line port. */
  lengthMm: number;
  /** Orientation of the port line in degrees (90 = vertical line along y). */
  angleDeg: number;
  /** Reference impedance in Ohms (default 50). */
  z0Ohm: number;
  /**
   * 'lumped': resistive Thevenin lumped port (good for antennas, cavities, waveguides).
   * 'plane': soft incident/reflected reference-calibrated wave port (exact for Bragg mirrors / slabs).
   */
  mode: 'lumped' | 'plane';
  /** Optional transverse taper: 'uniform' (plane wave) or 'sin' (TM1 waveguide mode). */
  profile?: 'uniform' | 'sin';
  /** For 'plane' mode: direction of forward incidence (+1 = +x, -1 = -x). */
  monitorOffsetMm?: number;
}

export interface ProbeSpec {
  id: string;
  name: string;
  x: number;
  y: number;
}

export interface StudioProject {
  version: 1;
  name: string;
  templateId: string;
  /** Physical interior domain size in mm (excluding CPML). */
  domainMm: { width: number; height: number };
  /** Snap grid spacing in mm. */
  snapMm: number;
  /** Analysis frequency sweep bounds in GHz. */
  freqMinGhz: number;
  freqMaxGhz: number;
  /** Active CW visualization frequency in GHz. */
  activeFreqGhz: number;
  /** Custom user materials (in addition to built-in library). */
  customMaterials: StudioMaterial[];
  /** Shapes rasterized in array order (later shapes overwrite earlier ones). */
  shapes: StudioShape[];
  /** Excitation/measurement ports. Port 0 is always the driven port for S11/S21. */
  ports: PortSpec[];
  /** Optional field probes (Advanced). */
  probes: ProbeSpec[];
  /** Short 1-line lesson note for the current template. */
  lesson?: string;
}

export interface Complex {
  re: number;
  im: number;
}

export interface ResonanceMarker {
  freqGhz: number;
  s11Db: number;
  bandwidthGhz: number | null;
  qFactor: number | null;
  zIn: Complex;
}

export interface RadiationPattern {
  freqGhz: number;
  /** Angles in degrees, 0..358 step 2 (0 = +x right, 90 = +y down). */
  anglesDeg: number[];
  /** Normalized linear |E_far(phi)| in [0, 1]. */
  magLinear: number[];
  /** Normalized dB 20*log10(|E_far|/max), clamped to [-40, 0]. */
  magDb: number[];
  /** Angle of maximum radiation in degrees [-180, 180). */
  peakAngleDeg: number;
  /** 2D directivity D_2D = 2*pi * |E_max|^2 / integral |E|^2 dphi, in dB. */
  directivityDb: number;
  /** Half-power (-3 dB) beamwidth of the main lobe in degrees, if well-defined. */
  hpbwDeg: number | null;
  /** Front-to-back ratio in dB (peak vs peak + 180 deg). */
  frontToBackDb: number;
}

export interface AnalysisResult {
  /** Frequency axis in GHz. */
  freqsGhz: number[];
  /** Complex S11 at each frequency. */
  s11: Complex[];
  /** |S11| in dB at each frequency. */
  s11Db: number[];
  /** Complex S21 if >= 2 ports exist. */
  s21: Complex[] | null;
  /** |S21| in dB if >= 2 ports exist. */
  s21Db: number[] | null;
  /** Complex input impedance Z_in (Ohms) at Port 1. */
  zIn: Complex[];
  /** Reference impedance used (Ohms). */
  z0Ohm: number;
  /** Detected return-loss resonance minima. */
  resonances: ResonanceMarker[];
  /** Primary far-field pattern (at primary resonance or active frequency). */
  pattern: RadiationPattern;
  /** Cached patterns at multiple frequencies across the band for instant scrub. */
  patternsByFreq: RadiationPattern[];
  /** Probe |Ez(f)| spectra in dB (normalized), keyed by probe id. */
  probeSpectra: Record<string, number[]>;
  /** Solver metadata for transparency. */
  meta: {
    gridWidth: number;
    gridHeight: number;
    dxMm: number;
    steps: number;
    elapsedMs: number;
    cellsPerLambdaMin: number;
  };
}

export interface SweepTrace {
  label: string;
  value: number;
  unit: string;
  freqsGhz: number[];
  s11Db: number[];
  bestFreqGhz: number;
  bestS11Db: number;
}

export interface GridFit {
  width: number;
  height: number;
  pml: number;
  dxMm: number;
  /** Interior origin in cell coordinates (corresponding to mm (0, 0)). */
  originX: number;
  originY: number;
  /** Interior width/height in cells. */
  interiorW: number;
  interiorH: number;
}
