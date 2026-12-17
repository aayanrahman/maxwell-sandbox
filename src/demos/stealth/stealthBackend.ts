import { DT, WORKGROUP } from '../../sim/constants';
import { forcedBackend } from '../../sim/create';
import { buildPmlTables } from '../../sim/pml';
import { WebGPUUnavailableError } from '../../sim/types';
import {
  IncidentWave1D,
  RCS_NUM_ANGLES,
  RcsProbeRing,
  type RcsSummary,
  type StealthSceneConfig,
} from './stealthPhysics';
import { rasterizeStealthTarget } from './stealthShapes';

export interface StealthView {
  /** 'scattered' shows pure radar echoes (Ez_tot - Ez_inc); 'total' shows incident pulse + echoes. */
  mode: 'scattered' | 'total';
  hi: number;
}

export interface StealthBackend {
  readonly kind: 'webgpu' | 'webgl2';
  readonly width: number;
  readonly height: number;
  readonly deviceName: string;
  readonly time: number;
  readonly incidentEnergy: number;
  setConfig(cfg: StealthSceneConfig, resetFields: boolean): void;
  triggerPulse(): void;
  resetFields(): void;
  step(n: number): void;
  resize(): void;
  render(view: StealthView): void;
  readRcsSummary(): Promise<RcsSummary>;
  readFrame(): Promise<Uint8Array>;
  dispose(): void;
}

const PARAM_BYTES = 64;

const WGSL_STEALTH_SIM = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  pml_y_offset: u32,
  pml_thick: u32,
  i0: u32,
  i1: u32,
  j0: u32,
  j1: u32,
  dt: f32,
  hi: f32,
  view_mode: u32,
  num_angles: u32,
  persist_keep: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> pml: array<f32>;
@group(0) @binding(2) var<storage, read> inc: array<vec2f>;

@group(1) @binding(0) var<storage, read> ez_ro: array<f32>;
@group(1) @binding(1) var<storage, read_write> h_field: array<vec2f>;
@group(1) @binding(2) var<storage, read_write> psi_h: array<vec2f>;

@group(2) @binding(0) var<storage, read_write> ez: array<f32>;
@group(2) @binding(1) var<storage, read> h_ro: array<vec2f>;
@group(2) @binding(2) var<storage, read_write> psi_e: array<vec2f>;
@group(2) @binding(3) var<storage, read> mat_cacb: array<vec2f>;
@group(2) @binding(4) var<storage, read_write> persist: array<f32>;

@group(3) @binding(0) var<storage, read> ez_ring_ro: array<f32>;
@group(3) @binding(1) var<storage, read> ring_idx: array<u32>;
@group(3) @binding(2) var<storage, read_write> ring_accum: array<f32>;

fn at(x: u32, y: u32) -> u32 {
  return y * params.width + x;
}

fn pml_node_x(i: u32) -> vec3f {
  let o = i * 6u;
  return vec3f(pml[o], pml[o + 1u], pml[o + 2u]);
}
fn pml_face_x(i: u32) -> vec3f {
  let o = i * 6u + 3u;
  return vec3f(pml[o], pml[o + 1u], pml[o + 2u]);
}
fn pml_node_y(j: u32) -> vec3f {
  let o = (params.pml_y_offset + j) * 6u;
  return vec3f(pml[o], pml[o + 1u], pml[o + 2u]);
}
fn pml_face_y(j: u32) -> vec3f {
  let o = (params.pml_y_offset + j) * 6u + 3u;
  return vec3f(pml[o], pml[o + 1u], pml[o + 2u]);
}

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn update_h(@builtin(global_invocation_id) gid: vec3u) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) { return; }
  let id = at(x, y);
  var psi = psi_h[id];
  var hv = h_field[id];

  if (y + 1u < params.height) {
    let face = pml_face_y(y);
    let d_ez = ez_ro[at(x, y + 1u)] - ez_ro[id];
    let next = face.y * psi.y + face.x * d_ez;
    psi.y = next;
    var hxv = hv.x - params.dt * (d_ez * face.z + next);
    if (x >= params.i0 && x <= params.i1) {
      if (y + 1u == params.j0) { hxv = hxv + params.dt * inc[x].x; }
      if (y == params.j1)      { hxv = hxv - params.dt * inc[x].x; }
    }
    hv.x = hxv;
  }

  if (x + 1u < params.width) {
    let face = pml_face_x(x);
    let d_ez = ez_ro[at(x + 1u, y)] - ez_ro[id];
    let next = face.y * psi.x + face.x * d_ez;
    psi.x = next;
    var hyv = hv.y + params.dt * (d_ez * face.z + next);
    if (y >= params.j0 && y <= params.j1) {
      if (x + 1u == params.i0) { hyv = hyv - params.dt * inc[params.i0].x; }
      if (x == params.i1)      { hyv = hyv + params.dt * inc[params.i1].x; }
    }
    hv.y = hyv;
  }

  h_field[id] = hv;
  psi_h[id] = psi;
}

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn update_e(@builtin(global_invocation_id) gid: vec3u) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) { return; }
  let id = at(x, y);
  let border = x == 0u || y == 0u || x + 1u == params.width || y + 1u == params.height;
  var value = 0.0;
  if (!border) {
    let cc = mat_cacb[id];
    if (cc.x > 0.0) {
      let node_x = pml_node_x(x);
      let node_y = pml_node_y(y);
      let h_here = h_ro[id];
      let d_hy = h_here.y - h_ro[at(x - 1u, y)].y;
      let d_hx = h_here.x - h_ro[at(x, y - 1u)].x;
      var psi = psi_e[id];
      let psi_x = node_x.y * psi.x + node_x.x * d_hy;
      let psi_y = node_y.y * psi.y + node_y.x * d_hx;
      psi_e[id] = vec2f(psi_x, psi_y);
      let curl = (d_hy * node_x.z + psi_x) - (d_hx * node_y.z + psi_y);
      value = cc.x * ez[id] + cc.y * curl;

      if (y >= params.j0 && y <= params.j1) {
        if (x == params.i0) { value = value - params.dt * inc[params.i0 - 1u].y; }
        if (x == params.i1) { value = value + params.dt * inc[params.i1].y; }
      }
    }
  }
  ez[id] = value;

  // Persist scattered-field energy so the echo trail glows cleanly
  let inside_tf = x >= params.i0 && x <= params.i1 && y >= params.j0 && y <= params.j1;
  let scat = select(value, value - inc[x].x, inside_tf);
  let keep = clamp(params.persist_keep, 0.0, 0.999);
  persist[id] = keep * persist[id] + (1.0 - keep) * scat * scat;
}

@compute @workgroup_size(64)
fn sample_ring(@builtin(global_invocation_id) gid: vec3u) {
  let k = gid.x;
  if (k >= params.num_angles) { return; }
  let cell = ring_idx[k];
  let v = ez_ring_ro[cell];
  ring_accum[k] = ring_accum[k] + v * v;
}
`;

const WGSL_STEALTH_DRAW = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  pml_y_offset: u32,
  pml_thick: u32,
  i0: u32,
  i1: u32,
  j0: u32,
  j1: u32,
  dt: f32,
  hi: f32,
  view_mode: u32,
  num_angles: u32,
  persist_keep: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> ez: array<f32>;
@group(0) @binding(2) var<storage, read> inc: array<vec2f>;
@group(0) @binding(3) var<storage, read> vis_mat: array<u32>;
@group(0) @binding(4) var<storage, read> persist: array<f32>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VsOut {
  var positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var uvs = array<vec2f, 3>(vec2f(0.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, -1.0));
  var out: VsOut;
  out.pos = vec4f(positions[vid], 0.0, 1.0);
  out.uv = uvs[vid];
  return out;
}

fn field_at(x: i32, y: i32) -> f32 {
  let w = i32(params.width);
  let h = i32(params.height);
  let xx = u32(clamp(x, 0, w - 1));
  let yy = u32(clamp(y, 0, h - 1));
  let raw = ez[yy * params.width + xx];
  let inc_v = inc[xx].x;
  let inside_tf = xx >= params.i0 && xx <= params.i1 && yy >= params.j0 && yy <= params.j1;
  if (params.view_mode == 0u) {
    // Pure scattered field everywhere (with a faint ghost of the incoming radar pulse so timing feels intuitive!)
    let scat = select(raw, raw - inc_v, inside_tf);
    return scat + inc_v * 0.14;
  }
  // Seamless total field everywhere
  return select(raw + inc_v, raw, inside_tf);
}

fn sample_field_bilin(fx: f32, fy: f32) -> f32 {
  let x0 = i32(floor(fx));
  let y0 = i32(floor(fy));
  let tx = clamp(fx - f32(x0), 0.0, 1.0);
  let ty = clamp(fy - f32(y0), 0.0, 1.0);
  let a = mix(field_at(x0, y0), field_at(x0 + 1, y0), tx);
  let b = mix(field_at(x0, y0 + 1), field_at(x0 + 1, y0 + 1), tx);
  return mix(a, b, ty);
}

fn sample_vis(x: i32, y: i32) -> u32 {
  let w = i32(params.width);
  let h = i32(params.height);
  return vis_mat[u32(clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1))];
}

fn dark_wave_color(v: f32) -> vec3f {
  let bg = vec3f(0.022, 0.030, 0.048);
  let a = clamp(abs(v), 0.0, 1.0);
  let s = pow(a, 0.78);
  if (v >= 0.0) {
    let mid = vec3f(0.97, 0.40, 0.14);
    let hi = vec3f(1.0, 0.93, 0.72);
    return mix(bg, mix(mid, hi, smoothstep(0.45, 1.0, s)), s);
  }
  let mid = vec3f(0.07, 0.66, 0.98);
  let hi = vec3f(0.78, 0.96, 1.0);
  return mix(bg, mix(mid, hi, smoothstep(0.45, 1.0, s)), s);
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4f {
  let pml = f32(params.pml_thick);
  let fx = pml + clamp(in.uv.x, 0.0, 1.0) * (f32(params.width) - 2.0 * pml - 1.0);
  let fy = pml + clamp(in.uv.y, 0.0, 1.0) * (f32(params.height) - 2.0 * pml - 1.0);
  let ix = i32(floor(fx + 0.5));
  let iy = i32(floor(fy + 0.5));

  let f = sample_field_bilin(fx, fy);
  var color = dark_wave_color(f / max(params.hi, 1e-4));

  // Subtle radar echo glow from persistence buffer
  let id = u32(clamp(iy, 0, i32(params.height) - 1) * i32(params.width) + clamp(ix, 0, i32(params.width) - 1));
  let glow = clamp(sqrt(persist[id]) / max(params.hi * 1.4, 1e-4), 0.0, 1.0);
  color = color + vec3f(0.04, 0.12, 0.18) * glow * 0.45;

  let vis = sample_vis(ix, iy);
  if (vis != 0u) {
    let edge =
      select(0.0, 1.0, sample_vis(ix - 1, iy) == 0u ||
                       sample_vis(ix + 1, iy) == 0u ||
                       sample_vis(ix, iy - 1) == 0u ||
                       sample_vis(ix, iy + 1) == 0u);
    if (vis == 1u) {
      // Faceted stealth jet: dark carbon-slate with razor cyan-silver edges
      color = mix(vec3f(0.09, 0.12, 0.17), vec3f(0.45, 0.85, 1.0), edge);
    } else if (vis == 2u) {
      // Holstein cow white hide
      color = mix(vec3f(0.88, 0.90, 0.93), vec3f(1.0, 0.72, 0.42), edge);
    } else {
      // Holstein cow black spot
      color = mix(vec3f(0.10, 0.12, 0.16), vec3f(1.0, 0.72, 0.42), edge);
    }
  }

  return vec4f(color, 1.0);
}
`;

class WebGPUStealthBackend implements StealthBackend {
  readonly kind = 'webgpu' as const;
  readonly width: number;
  readonly height: number;
  readonly deviceName: string;

  private readonly device: GPUDevice;
  private readonly context: GPUCanvasContext;
  private readonly format: GPUTextureFormat;
  private readonly canvas: HTMLCanvasElement;
  private cfg: StealthSceneConfig;
  private inc: IncidentWave1D;
  private ring: RcsProbeRing;
  private view: StealthView = { mode: 'scattered', hi: 0.36 };
  private configured = false;
  private disposed = false;

  private readonly paramBuf: GPUBuffer;
  private readonly paramData = new ArrayBuffer(PARAM_BYTES);
  private readonly paramU: Uint32Array;
  private readonly paramF: Float32Array;
  private readonly pmlBuf: GPUBuffer;
  private readonly incBuf: GPUBuffer;
  private readonly incUpload: Float32Array;
  private readonly ezBuf: GPUBuffer;
  private readonly hBuf: GPUBuffer;
  private readonly psiHBuf: GPUBuffer;
  private readonly psiEBuf: GPUBuffer;
  private readonly matBuf: GPUBuffer;
  private readonly visBuf: GPUBuffer;
  private readonly persistBuf: GPUBuffer;
  private readonly ringIdxBuf: GPUBuffer;
  private readonly ringAccumBuf: GPUBuffer;

  private readonly hPipe: GPUComputePipeline;
  private readonly ePipe: GPUComputePipeline;
  private readonly ringPipe: GPUComputePipeline;
  private readonly drawPipe: GPURenderPipeline;
  private readonly bg0: GPUBindGroup;
  private readonly bg1: GPUBindGroup;
  private readonly bg2: GPUBindGroup;
  private readonly bg3: GPUBindGroup;
  private readonly bgEmpty: GPUBindGroup;
  private readonly bgDraw: GPUBindGroup;
  private readonly wgx: number;
  private readonly wgy: number;
  private shotTex: GPUTexture | null = null;
  private shotW = 0;
  private shotH = 0;

  private constructor(
    device: GPUDevice,
    context: GPUCanvasContext,
    format: GPUTextureFormat,
    canvas: HTMLCanvasElement,
    cfg: StealthSceneConfig,
    deviceName: string,
    bufs: Record<string, GPUBuffer>,
    pipes: {
      h: GPUComputePipeline;
      e: GPUComputePipeline;
      ring: GPUComputePipeline;
      draw: GPURenderPipeline;
      bg0: GPUBindGroup;
      bg1: GPUBindGroup;
      bg2: GPUBindGroup;
      bg3: GPUBindGroup;
      bgEmpty: GPUBindGroup;
      bgDraw: GPUBindGroup;
    },
  ) {
    this.device = device;
    this.context = context;
    this.format = format;
    this.canvas = canvas;
    this.width = cfg.width;
    this.height = cfg.height;
    this.deviceName = deviceName;
    this.cfg = cfg;
    this.inc = new IncidentWave1D(cfg);
    this.ring = new RcsProbeRing(cfg, RCS_NUM_ANGLES);

    this.paramBuf = bufs.param;
    this.pmlBuf = bufs.pml;
    this.incBuf = bufs.inc;
    this.incUpload = new Float32Array(cfg.width * 2);
    this.ezBuf = bufs.ez;
    this.hBuf = bufs.h;
    this.psiHBuf = bufs.psiH;
    this.psiEBuf = bufs.psiE;
    this.matBuf = bufs.mat;
    this.visBuf = bufs.vis;
    this.persistBuf = bufs.persist;
    this.ringIdxBuf = bufs.ringIdx;
    this.ringAccumBuf = bufs.ringAccum;

    this.hPipe = pipes.h;
    this.ePipe = pipes.e;
    this.ringPipe = pipes.ring;
    this.drawPipe = pipes.draw;
    this.bg0 = pipes.bg0;
    this.bg1 = pipes.bg1;
    this.bg2 = pipes.bg2;
    this.bg3 = pipes.bg3;
    this.bgEmpty = pipes.bgEmpty;
    this.bgDraw = pipes.bgDraw;

    this.paramU = new Uint32Array(this.paramData);
    this.paramF = new Float32Array(this.paramData);
    this.wgx = Math.ceil(this.width / WORKGROUP);
    this.wgy = Math.ceil(this.height / WORKGROUP);

    this.setConfig(cfg, true);
    this.resize();
  }

  static async create(canvas: HTMLCanvasElement, cfg: StealthSceneConfig): Promise<WebGPUStealthBackend> {
    if (!navigator.gpu) throw new WebGPUUnavailableError('No WebGPU API');
    let adapter: GPUAdapter | null = null;
    for (let i = 0; i < 6 && !adapter; i++) {
      adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter && i < 5) await new Promise((r) => setTimeout(r, 40 * (i + 1)));
    }
    if (!adapter) throw new WebGPUUnavailableError('No WebGPU adapter');
    const device = await adapter.requestDevice();
    const format = navigator.gpu.getPreferredCanvasFormat();

    const simMod = device.createShaderModule({ label: 'stealth-sim', code: WGSL_STEALTH_SIM });
    const drawMod = device.createShaderModule({ label: 'stealth-draw', code: WGSL_STEALTH_DRAW });
    const infos = await Promise.all([simMod.getCompilationInfo(), drawMod.getCompilationInfo()]);
    const errs = infos.flatMap((info, idx) =>
      info.messages.filter((m) => m.type === 'error').map((m) => `${idx}:${m.lineNum}:${m.linePos} ${m.message}`),
    );
    if (errs.length) throw new Error(errs.join('\n'));

    const n = cfg.width * cfg.height;
    const mk = (label: string, size: number) =>
      device.createBuffer({
        label,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      });

    const pml = buildPmlTables(cfg.width, cfg.height, cfg.pml, cfg.pml);
    const bufs: Record<string, GPUBuffer> = {
      param: device.createBuffer({
        label: 'param',
        size: PARAM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
      pml: mk('pml', pml.data.byteLength),
      inc: mk('inc', cfg.width * 8),
      ez: mk('ez', n * 4),
      h: mk('h', n * 8),
      psiH: mk('psiH', n * 8),
      psiE: mk('psiE', n * 8),
      mat: mk('mat', n * 8),
      vis: mk('vis', n * 4),
      persist: mk('persist', n * 4),
      ringIdx: mk('ringIdx', RCS_NUM_ANGLES * 4),
      ringAccum: mk('ringAccum', RCS_NUM_ANGLES * 4),
    };
    device.queue.writeBuffer(bufs.pml, 0, pml.data as unknown as BufferSource);

    const uni = (binding: number, vis: GPUShaderStageFlags) => ({
      binding,
      visibility: vis,
      buffer: { type: 'uniform' as const },
    });
    const ro = (binding: number, vis: GPUShaderStageFlags) => ({
      binding,
      visibility: vis,
      buffer: { type: 'read-only-storage' as const },
    });
    const rw = (binding: number) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'storage' as const },
    });

    const g0 = device.createBindGroupLayout({
      entries: [
        uni(0, GPUShaderStage.COMPUTE),
        ro(1, GPUShaderStage.COMPUTE),
        ro(2, GPUShaderStage.COMPUTE),
      ],
    });
    const g1 = device.createBindGroupLayout({
      entries: [ro(0, GPUShaderStage.COMPUTE), rw(1), rw(2)],
    });
    const g2 = device.createBindGroupLayout({
      entries: [
        rw(0),
        ro(1, GPUShaderStage.COMPUTE),
        rw(2),
        ro(3, GPUShaderStage.COMPUTE),
        rw(4),
      ],
    });
    const g3 = device.createBindGroupLayout({
      entries: [ro(0, GPUShaderStage.COMPUTE), ro(1, GPUShaderStage.COMPUTE), rw(2)],
    });
    const gEmpty = device.createBindGroupLayout({ entries: [] });
    const gDraw = device.createBindGroupLayout({
      entries: [
        uni(0, GPUShaderStage.FRAGMENT),
        ro(1, GPUShaderStage.FRAGMENT),
        ro(2, GPUShaderStage.FRAGMENT),
        ro(3, GPUShaderStage.FRAGMENT),
        ro(4, GPUShaderStage.FRAGMENT),
      ],
    });

    const bg0 = device.createBindGroup({
      layout: g0,
      entries: [
        { binding: 0, resource: { buffer: bufs.param } },
        { binding: 1, resource: { buffer: bufs.pml } },
        { binding: 2, resource: { buffer: bufs.inc } },
      ],
    });
    const bg1 = device.createBindGroup({
      layout: g1,
      entries: [
        { binding: 0, resource: { buffer: bufs.ez } },
        { binding: 1, resource: { buffer: bufs.h } },
        { binding: 2, resource: { buffer: bufs.psiH } },
      ],
    });
    const bg2 = device.createBindGroup({
      layout: g2,
      entries: [
        { binding: 0, resource: { buffer: bufs.ez } },
        { binding: 1, resource: { buffer: bufs.h } },
        { binding: 2, resource: { buffer: bufs.psiE } },
        { binding: 3, resource: { buffer: bufs.mat } },
        { binding: 4, resource: { buffer: bufs.persist } },
      ],
    });
    const bg3 = device.createBindGroup({
      layout: g3,
      entries: [
        { binding: 0, resource: { buffer: bufs.ez } },
        { binding: 1, resource: { buffer: bufs.ringIdx } },
        { binding: 2, resource: { buffer: bufs.ringAccum } },
      ],
    });
    const bgEmpty = device.createBindGroup({ layout: gEmpty, entries: [] });
    const bgDraw = device.createBindGroup({
      layout: gDraw,
      entries: [
        { binding: 0, resource: { buffer: bufs.param } },
        { binding: 1, resource: { buffer: bufs.ez } },
        { binding: 2, resource: { buffer: bufs.inc } },
        { binding: 3, resource: { buffer: bufs.vis } },
        { binding: 4, resource: { buffer: bufs.persist } },
      ],
    });

    const [h, e, ring, draw] = await Promise.all([
      device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [g0, g1] }),
        compute: { module: simMod, entryPoint: 'update_h' },
      }),
      device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [g0, gEmpty, g2] }),
        compute: { module: simMod, entryPoint: 'update_e' },
      }),
      device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [g0, gEmpty, gEmpty, g3] }),
        compute: { module: simMod, entryPoint: 'sample_ring' },
      }),
      device.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [gDraw] }),
        vertex: { module: drawMod, entryPoint: 'vs' },
        fragment: { module: drawMod, entryPoint: 'fs', targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
      }),
    ]);

    const context = canvas.getContext('webgpu');
    if (!context) throw new WebGPUUnavailableError('No WebGPU context');

    const info = adapter.info;
    const deviceName = [info?.vendor, info?.architecture, info?.device].filter(Boolean).join(' ');
    return new WebGPUStealthBackend(device, context, format, canvas, cfg, deviceName, bufs, {
      h,
      e,
      ring,
      draw,
      bg0,
      bg1,
      bg2,
      bg3,
      bgEmpty,
      bgDraw,
    });
  }

  get time() {
    return this.inc.time;
  }

  get incidentEnergy() {
    return this.inc.incidentEnergy;
  }

  setConfig(cfg: StealthSceneConfig, resetFields: boolean) {
    this.cfg = cfg;
    this.ring = new RcsProbeRing(cfg, RCS_NUM_ANGLES);
    const mat = rasterizeStealthTarget(cfg.width, cfg.height, DT, [
      { kind: cfg.target, cx: cfg.cx, cy: cfg.cy, halfSpan: cfg.halfSpan, yawDeg: cfg.yawDeg },
    ]);
    const packed = new Float32Array(cfg.width * cfg.height * 2);
    for (let i = 0; i < mat.ca.length; i++) {
      packed[i * 2] = mat.ca[i];
      packed[i * 2 + 1] = mat.cb[i];
    }
    this.device.queue.writeBuffer(this.matBuf, 0, packed as unknown as BufferSource);
    this.device.queue.writeBuffer(this.visBuf, 0, mat.visMat as unknown as BufferSource);

    const ringIndices = new Uint32Array(RCS_NUM_ANGLES);
    for (let k = 0; k < RCS_NUM_ANGLES; k++) {
      ringIndices[k] = this.ring.sampleY[k] * cfg.width + this.ring.sampleX[k];
    }
    this.device.queue.writeBuffer(this.ringIdxBuf, 0, ringIndices as unknown as BufferSource);
    if (resetFields) this.resetFields();
  }

  triggerPulse() {
    this.resetFields();
  }

  resetFields() {
    this.inc = new IncidentWave1D(this.cfg);
    this.ring.reset();
    const enc = this.device.createCommandEncoder();
    for (const buf of [
      this.incBuf,
      this.ezBuf,
      this.hBuf,
      this.psiHBuf,
      this.psiEBuf,
      this.persistBuf,
      this.ringAccumBuf,
    ]) {
      enc.clearBuffer(buf);
    }
    this.device.queue.submit([enc.finish()]);
  }

  private uploadIncident() {
    const w = this.width;
    const ez = this.inc.ez;
    const hy = this.inc.hy;
    for (let i = 0; i < w; i++) {
      this.incUpload[i * 2] = ez[i];
      this.incUpload[i * 2 + 1] = hy[i];
    }
    this.device.queue.writeBuffer(this.incBuf, 0, this.incUpload as unknown as BufferSource);
  }

  step(n: number) {
    if (this.disposed || n <= 0) return;
    const ringWg = Math.ceil(RCS_NUM_ANGLES / 64);
    for (let s = 0; s < n; s++) {
      // Advance 1D H first so inc.ez holds Ez_inc^n (for TF/SF H) AND inc.hy holds Hy_inc^{n+1/2} (for TF/SF E)!
      this.inc.stepH();
      this.uploadIncident();
      this.writeParams();

      const enc = this.device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(this.hPipe);
      pass.setBindGroup(0, this.bg0);
      pass.setBindGroup(1, this.bg1);
      pass.dispatchWorkgroups(this.wgx, this.wgy);

      pass.setPipeline(this.ePipe);
      pass.setBindGroup(0, this.bg0);
      pass.setBindGroup(1, this.bgEmpty);
      pass.setBindGroup(2, this.bg2);
      pass.dispatchWorkgroups(this.wgx, this.wgy);

      pass.setPipeline(this.ringPipe);
      pass.setBindGroup(0, this.bg0);
      pass.setBindGroup(1, this.bgEmpty);
      pass.setBindGroup(2, this.bgEmpty);
      pass.setBindGroup(3, this.bg3);
      pass.dispatchWorkgroups(ringWg);
      pass.end();
      this.device.queue.submit([enc.finish()]);

      this.inc.stepE();
    }
    // Sync incBuf with Ez_inc^{n+1} for render() TF/SF display subtraction
    this.uploadIncident();
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.floor(this.canvas.clientWidth * dpr) || this.canvas.width || 2);
    const h = Math.max(2, Math.floor(this.canvas.clientHeight * dpr) || this.canvas.height || 2);
    if (this.configured && this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.context.configure({ device: this.device, format: this.format, alphaMode: 'opaque' });
    this.configured = true;
  }

  render(view: StealthView) {
    if (this.disposed) return;
    this.view = view;
    this.resize();
    this.writeParams();
    const enc = this.device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0.022, g: 0.030, b: 0.048, a: 1 },
        },
      ],
    });
    pass.setPipeline(this.drawPipe);
    pass.setBindGroup(0, this.bgDraw);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([enc.finish()]);
  }

  async readRcsSummary(): Promise<RcsSummary> {
    const size = this.ringAccumBuf.size;
    const staging = this.device.createBuffer({
      size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.ringAccumBuf, 0, staging, 0, size);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Float32Array(staging.getMappedRange());
    for (let k = 0; k < this.ring.numAngles; k++) {
      this.ring.accum[k] = raw[k];
    }
    staging.unmap();
    staging.destroy();
    return this.ring.summarize(this.inc.incidentEnergy);
  }

  async readFrame(): Promise<Uint8Array> {
    const w = Math.max(2, Math.floor(this.canvas.clientWidth) || this.canvas.width || 2);
    const h = Math.max(2, Math.floor(this.canvas.clientHeight) || this.canvas.height || 2);
    if (!this.shotTex || this.shotW !== w || this.shotH !== h) {
      this.shotTex?.destroy();
      this.shotTex = this.device.createTexture({
        size: [w, h],
        format: this.format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      this.shotW = w;
      this.shotH = h;
    }
    this.writeParams();
    const enc = this.device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [
        {
          view: this.shotTex.createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0.022, g: 0.030, b: 0.048, a: 1 },
        },
      ],
    });
    pass.setPipeline(this.drawPipe);
    pass.setBindGroup(0, this.bgDraw);
    pass.draw(3);
    pass.end();
    const bpr = Math.ceil((w * 4) / 256) * 256;
    const staging = this.device.createBuffer({
      size: bpr * h,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    enc.copyTextureToBuffer({ texture: this.shotTex }, { buffer: staging, bytesPerRow: bpr }, { width: w, height: h });
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(staging.getMappedRange());
    const out = new Uint8Array(w * h * 4);
    const bgra = this.format.startsWith('bgra');
    for (let y = 0; y < h; y++) out.set(src.subarray(y * bpr, y * bpr + w * 4), y * w * 4);
    if (bgra) {
      for (let i = 0; i < out.length; i += 4) {
        const b = out[i];
        out[i] = out[i + 2];
        out[i + 2] = b;
      }
    }
    staging.unmap();
    staging.destroy();
    return out;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.shotTex?.destroy();
    for (const buf of [
      this.paramBuf,
      this.pmlBuf,
      this.incBuf,
      this.ezBuf,
      this.hBuf,
      this.psiHBuf,
      this.psiEBuf,
      this.matBuf,
      this.visBuf,
      this.persistBuf,
      this.ringIdxBuf,
      this.ringAccumBuf,
    ]) {
      buf.destroy();
    }
    this.device.destroy();
  }

  private writeParams() {
    this.paramU[0] = this.width;
    this.paramU[1] = this.height;
    this.paramU[2] = this.width;
    this.paramU[3] = this.cfg.pml;
    this.paramU[4] = this.cfg.tfsf.i0;
    this.paramU[5] = this.cfg.tfsf.i1;
    this.paramU[6] = this.cfg.tfsf.j0;
    this.paramU[7] = this.cfg.tfsf.j1;
    this.paramF[8] = DT;
    this.paramF[9] = this.view.hi;
    this.paramU[10] = this.view.mode === 'total' ? 1 : 0;
    this.paramU[11] = RCS_NUM_ANGLES;
    this.paramF[12] = 0.965;
    this.device.queue.writeBuffer(this.paramBuf, 0, this.paramData);
  }
}

/* ==================== WebGL2 Fallback Backend ==================== */

const GL_VERT = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  vUv = vec2(p.x, 1.0 - p.y);
}
`;

const GL_FRAG_H = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uE;    // r=ez, g=persist, b=psiEx, a=psiEy
uniform sampler2D uH;    // r=hx, g=hy, b=psiHx, a=psiHy
uniform sampler2D uPml;
uniform sampler2D uInc;  // row 0: r=ezInc, g=hyInc
uniform int uW;
uniform int uHgt;
uniform ivec4 uBox;      // i0, i1, j0, j1
uniform float uDt;

layout(location = 0) out vec4 outH;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 h = texelFetch(uH, p, 0);
  float ez = texelFetch(uE, p, 0).r;

  if (p.y + 1 < uHgt) {
    vec3 face = texelFetch(uPml, ivec2(uW + p.y, 1), 0).xyz;
    float dEz = texelFetch(uE, ivec2(p.x, p.y + 1), 0).r - ez;
    float next = face.y * h.a + face.x * dEz;
    h.a = next;
    h.r -= uDt * (dEz * face.z + next);
    if (p.x >= uBox.x && p.x <= uBox.y) {
      float eInc = texelFetch(uInc, ivec2(p.x, 0), 0).r;
      if (p.y + 1 == uBox.z) h.r += uDt * eInc;
      if (p.y == uBox.w)     h.r -= uDt * eInc;
    }
  }

  if (p.x + 1 < uW) {
    vec3 face = texelFetch(uPml, ivec2(p.x, 1), 0).xyz;
    float dEz = texelFetch(uE, ivec2(p.x + 1, p.y), 0).r - ez;
    float next = face.y * h.b + face.x * dEz;
    h.b = next;
    h.g += uDt * (dEz * face.z + next);
    if (p.y >= uBox.z && p.y <= uBox.w) {
      if (p.x + 1 == uBox.x) h.g -= uDt * texelFetch(uInc, ivec2(uBox.x, 0), 0).r;
      if (p.x == uBox.y)     h.g += uDt * texelFetch(uInc, ivec2(uBox.y, 0), 0).r;
    }
  }

  outH = h;
}
`;

const GL_FRAG_E = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uE;
uniform sampler2D uH;
uniform sampler2D uMat;  // r=ca, g=cb
uniform sampler2D uPml;
uniform sampler2D uInc;
uniform int uW;
uniform int uHgt;
uniform ivec4 uBox;
uniform float uDt;

layout(location = 0) out vec4 outE;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  bool border = p.x == 0 || p.y == 0 || p.x + 1 == uW || p.y + 1 == uHgt;
  vec4 prev = texelFetch(uE, p, 0);
  float val = 0.0;
  vec2 psi = prev.ba;

  if (!border) {
    vec2 cc = texelFetch(uMat, p, 0).rg;
    if (cc.x > 0.0) {
      vec3 nx = texelFetch(uPml, ivec2(p.x, 0), 0).xyz;
      vec3 ny = texelFetch(uPml, ivec2(uW + p.y, 0), 0).xyz;
      vec2 hNow = texelFetch(uH, p, 0).rg;
      float dHy = hNow.y - texelFetch(uH, ivec2(p.x - 1, p.y), 0).g;
      float dHx = hNow.x - texelFetch(uH, ivec2(p.x, p.y - 1), 0).r;
      psi.x = nx.y * psi.x + nx.x * dHy;
      psi.y = ny.y * psi.y + ny.x * dHx;
      float curl = (dHy * nx.z + psi.x) - (dHx * ny.z + psi.y);
      val = cc.x * prev.r + cc.y * curl;
      if (p.y >= uBox.z && p.y <= uBox.w) {
        if (p.x == uBox.x) val -= uDt * texelFetch(uInc, ivec2(uBox.x - 1, 0), 0).g;
        if (p.x == uBox.y) val += uDt * texelFetch(uInc, ivec2(uBox.y, 0), 0).g;
      }
    }
  }

  bool inTf = p.x >= uBox.x && p.x <= uBox.y && p.y >= uBox.z && p.y <= uBox.w;
  float incE = texelFetch(uInc, ivec2(p.x, 0), 0).r;
  float scat = inTf ? (val - incE) : val;
  float persist = 0.965 * prev.g + 0.035 * scat * scat;
  outE = vec4(val, persist, psi.x, psi.y);
}
`;

const GL_FRAG_RING = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uE;
uniform sampler2D uCoords; // x = sampleX, y = sampleY
uniform sampler2D uPrev;

layout(location = 0) out vec4 outAccum;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 c = texelFetch(uCoords, p, 0).rg;
  float v = texelFetch(uE, ivec2(int(c.x + 0.5), int(c.y + 0.5)), 0).r;
  float prev = texelFetch(uPrev, p, 0).r;
  outAccum = vec4(prev + v * v, 0.0, 0.0, 1.0);
}
`;

const GL_FRAG_DRAW = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;

uniform sampler2D uE;
uniform sampler2D uInc;
uniform usampler2D uVis;
uniform int uW;
uniform int uH;
uniform int uPml;
uniform ivec4 uBox;
uniform int uView;
uniform float uHi;

in vec2 vUv;
out vec4 outColor;

float fieldAt(int x, int y) {
  int xx = clamp(x, 0, uW - 1);
  int yy = clamp(y, 0, uH - 1);
  float raw = texelFetch(uE, ivec2(xx, yy), 0).r;
  float inc = texelFetch(uInc, ivec2(xx, 0), 0).r;
  bool inTf = xx >= uBox.x && xx <= uBox.y && yy >= uBox.z && yy <= uBox.w;
  if (uView == 0) {
    float scat = inTf ? (raw - inc) : raw;
    return scat + inc * 0.14;
  }
  return inTf ? raw : (raw + inc);
}

uint sampleVis(int x, int y) {
  return texelFetch(uVis, ivec2(clamp(x, 0, uW - 1), clamp(y, 0, uH - 1)), 0).r;
}

vec3 darkWaveColor(float v) {
  vec3 bg = vec3(0.022, 0.030, 0.048);
  float a = clamp(abs(v), 0.0, 1.0);
  float s = pow(a, 0.78);
  if (v >= 0.0) {
    vec3 mid = vec3(0.97, 0.40, 0.14);
    vec3 hi = vec3(1.0, 0.93, 0.72);
    return mix(bg, mix(mid, hi, smoothstep(0.45, 1.0, s)), s);
  }
  vec3 mid = vec3(0.07, 0.66, 0.98);
  vec3 hi = vec3(0.78, 0.96, 1.0);
  return mix(bg, mix(mid, hi, smoothstep(0.45, 1.0, s)), s);
}

void main() {
  float pml = float(uPml);
  float fx = pml + clamp(vUv.x, 0.0, 1.0) * (float(uW) - 2.0 * pml - 1.0);
  float fy = pml + clamp(vUv.y, 0.0, 1.0) * (float(uH) - 2.0 * pml - 1.0);
  int x0 = int(floor(fx));
  int y0 = int(floor(fy));
  float tx = clamp(fx - float(x0), 0.0, 1.0);
  float ty = clamp(fy - float(y0), 0.0, 1.0);
  float a = mix(fieldAt(x0, y0), fieldAt(x0 + 1, y0), tx);
  float b = mix(fieldAt(x0, y0 + 1), fieldAt(x0 + 1, y0 + 1), tx);
  vec3 color = darkWaveColor(mix(a, b, ty) / max(uHi, 1e-4));

  int ix = int(floor(fx + 0.5));
  int iy = int(floor(fy + 0.5));
  float p = texelFetch(uE, ivec2(clamp(ix, 0, uW - 1), clamp(iy, 0, uH - 1)), 0).g;
  float glow = clamp(sqrt(p) / max(uHi * 1.4, 1e-4), 0.0, 1.0);
  color += vec3(0.04, 0.12, 0.18) * glow * 0.45;

  uint vis = sampleVis(ix, iy);
  if (vis != 0u) {
    bool isE = sampleVis(ix - 1, iy) == 0u || sampleVis(ix + 1, iy) == 0u ||
               sampleVis(ix, iy - 1) == 0u || sampleVis(ix, iy + 1) == 0u;
    if (vis == 1u) color = mix(vec3(0.09, 0.12, 0.17), vec3(0.45, 0.85, 1.0), isE ? 1.0 : 0.0);
    else if (vis == 2u) color = mix(vec3(0.88, 0.90, 0.93), vec3(1.0, 0.72, 0.42), isE ? 1.0 : 0.0);
    else color = mix(vec3(0.10, 0.12, 0.16), vec3(1.0, 0.72, 0.42), isE ? 1.0 : 0.0);
  }
  outColor = vec4(color, 1.0);
}
`;

interface GlSingle {
  tex: WebGLTexture;
  fbo: WebGLFramebuffer;
}

class WebGL2StealthBackend implements StealthBackend {
  readonly kind = 'webgl2' as const;
  readonly width: number;
  readonly height: number;
  readonly deviceName: string;

  private readonly gl: WebGL2RenderingContext;
  private readonly canvas: HTMLCanvasElement;
  private readonly vao: WebGLVertexArrayObject;
  private cfg: StealthSceneConfig;
  private inc: IncidentWave1D;
  private ring: RcsProbeRing;
  private view: StealthView = { mode: 'scattered', hi: 0.36 };
  private disposed = false;

  private readonly hProg: WebGLProgram;
  private readonly eProg: WebGLProgram;
  private readonly rProg: WebGLProgram;
  private readonly dProg: WebGLProgram;
  private readonly hPing: { pair: [GlSingle, GlSingle]; read: number };
  private readonly ePing: { pair: [GlSingle, GlSingle]; read: number };
  private readonly rPing: { pair: [GlSingle, GlSingle]; read: number };
  private readonly pmlTex: WebGLTexture;
  private readonly incTex: WebGLTexture;
  private readonly matTex: WebGLTexture;
  private readonly visTex: WebGLTexture;
  private readonly coordsTex: WebGLTexture;
  private readonly incPack: Float32Array;

  private constructor(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement, cfg: StealthSceneConfig) {
    this.gl = gl;
    this.canvas = canvas;
    this.width = cfg.width;
    this.height = cfg.height;
    this.cfg = cfg;
    this.inc = new IncidentWave1D(cfg);
    this.ring = new RcsProbeRing(cfg, RCS_NUM_ANGLES);
    this.incPack = new Float32Array(cfg.width * 4);

    const extDbg = gl.getExtension('WEBGL_debug_renderer_info');
    this.deviceName =
      (extDbg && String(gl.getParameter(extDbg.UNMASKED_RENDERER_WEBGL))) ||
      String(gl.getParameter(gl.RENDERER) || 'webgl2');

    this.vao = gl.createVertexArray()!;
    this.hProg = linkGl(gl, GL_VERT, GL_FRAG_H, 'stealth-h');
    this.eProg = linkGl(gl, GL_VERT, GL_FRAG_E, 'stealth-e');
    this.rProg = linkGl(gl, GL_VERT, GL_FRAG_RING, 'stealth-ring');
    this.dProg = linkGl(gl, GL_VERT, GL_FRAG_DRAW, 'stealth-draw');

    this.hPing = { pair: [mkTarget(gl, this.width, this.height), mkTarget(gl, this.width, this.height)], read: 0 };
    this.ePing = { pair: [mkTarget(gl, this.width, this.height), mkTarget(gl, this.width, this.height)], read: 0 };
    this.rPing = { pair: [mkTarget(gl, RCS_NUM_ANGLES, 1), mkTarget(gl, RCS_NUM_ANGLES, 1)], read: 0 };

    const pml = buildPmlTables(this.width, this.height, cfg.pml, cfg.pml);
    const cols = this.width + this.height;
    const pmlData = new Float32Array(cols * 2 * 4);
    for (let i = 0; i < cols; i++) {
      const o = i * 6;
      const n0 = i * 4;
      const f0 = (cols + i) * 4;
      pmlData[n0] = pml.data[o];
      pmlData[n0 + 1] = pml.data[o + 1];
      pmlData[n0 + 2] = pml.data[o + 2];
      pmlData[f0] = pml.data[o + 3];
      pmlData[f0 + 1] = pml.data[o + 4];
      pmlData[f0 + 2] = pml.data[o + 5];
    }
    this.pmlTex = mkFloatTex(gl, cols, 2, pmlData);
    this.incTex = mkFloatTex(gl, this.width, 1, this.incPack);
    this.matTex = mkFloatTex(gl, this.width, this.height, null);
    this.visTex = mkUintTex(gl, this.width, this.height, new Uint32Array(this.width * this.height));
    this.coordsTex = mkFloatTex(gl, RCS_NUM_ANGLES, 1, null);

    this.setConfig(cfg, true);
    this.resize();
  }

  static create(canvas: HTMLCanvasElement, cfg: StealthSceneConfig): WebGL2StealthBackend {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new WebGPUUnavailableError('No WebGL2 context');
    if (!gl.getExtension('EXT_color_buffer_float')) {
      throw new WebGPUUnavailableError('WebGL2 requires EXT_color_buffer_float');
    }
    return new WebGL2StealthBackend(gl, canvas, cfg);
  }

  get time() {
    return this.inc.time;
  }

  get incidentEnergy() {
    return this.inc.incidentEnergy;
  }

  setConfig(cfg: StealthSceneConfig, resetFields: boolean) {
    this.cfg = cfg;
    this.ring = new RcsProbeRing(cfg, RCS_NUM_ANGLES);
    const mat = rasterizeStealthTarget(cfg.width, cfg.height, DT, [
      { kind: cfg.target, cx: cfg.cx, cy: cfg.cy, halfSpan: cfg.halfSpan, yawDeg: cfg.yawDeg },
    ]);
    const packed = new Float32Array(cfg.width * cfg.height * 4);
    for (let i = 0; i < mat.ca.length; i++) {
      packed[i * 4] = mat.ca[i];
      packed[i * 4 + 1] = mat.cb[i];
    }
    uploadFloat(this.gl, this.matTex, cfg.width, cfg.height, packed);
    this.gl.activeTexture(this.gl.TEXTURE0);
    this.gl.bindTexture(this.gl.TEXTURE_2D, this.visTex);
    this.gl.pixelStorei(this.gl.UNPACK_ALIGNMENT, 1);
    this.gl.texSubImage2D(this.gl.TEXTURE_2D, 0, 0, 0, cfg.width, cfg.height, this.gl.RED_INTEGER, this.gl.UNSIGNED_INT, mat.visMat);

    const coords = new Float32Array(RCS_NUM_ANGLES * 4);
    for (let k = 0; k < RCS_NUM_ANGLES; k++) {
      coords[k * 4] = this.ring.sampleX[k];
      coords[k * 4 + 1] = this.ring.sampleY[k];
    }
    uploadFloat(this.gl, this.coordsTex, RCS_NUM_ANGLES, 1, coords);
    if (resetFields) this.resetFields();
  }

  triggerPulse() {
    this.resetFields();
  }

  resetFields() {
    this.inc = new IncidentWave1D(this.cfg);
    this.ring.reset();
    const gl = this.gl;
    gl.clearColor(0, 0, 0, 0);
    for (const p of [this.hPing, this.ePing, this.rPing]) {
      for (const s of p.pair) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, s.fbo);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      p.read = 0;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.incPack.fill(0);
    uploadFloat(gl, this.incTex, this.width, 1, this.incPack);
  }

  step(n: number) {
    if (this.disposed || n <= 0) return;
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    const { i0, i1, j0, j1 } = this.cfg.tfsf;

    for (let s = 0; s < n; s++) {
      for (let i = 0; i < this.width; i++) this.incPack[i * 4] = this.inc.ez[i];
      this.inc.stepH();
      for (let i = 0; i < this.width; i++) this.incPack[i * 4 + 1] = this.inc.hy[i];
      uploadFloat(gl, this.incTex, this.width, 1, this.incPack);

      gl.viewport(0, 0, this.width, this.height);
      // H pass
      {
        const hr = this.hPing.pair[this.hPing.read];
        const hw = this.hPing.pair[this.hPing.read ^ 1];
        const er = this.ePing.pair[this.ePing.read];
        gl.useProgram(this.hProg);
        gl.bindFramebuffer(gl.FRAMEBUFFER, hw.fbo);
        bindUnit(gl, 0, er.tex);
        bindUnit(gl, 1, hr.tex);
        bindUnit(gl, 2, this.pmlTex);
        bindUnit(gl, 3, this.incTex);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uE'), 0);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uH'), 1);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uPml'), 2);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uInc'), 3);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uW'), this.width);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uHgt'), this.height);
        gl.uniform4i(gl.getUniformLocation(this.hProg, 'uBox'), i0, i1, j0, j1);
        gl.uniform1f(gl.getUniformLocation(this.hProg, 'uDt'), DT);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.hPing.read ^= 1;
      }
      // E pass
      {
        const hr = this.hPing.pair[this.hPing.read];
        const er = this.ePing.pair[this.ePing.read];
        const ew = this.ePing.pair[this.ePing.read ^ 1];
        gl.useProgram(this.eProg);
        gl.bindFramebuffer(gl.FRAMEBUFFER, ew.fbo);
        bindUnit(gl, 0, er.tex);
        bindUnit(gl, 1, hr.tex);
        bindUnit(gl, 2, this.matTex);
        bindUnit(gl, 3, this.pmlTex);
        bindUnit(gl, 4, this.incTex);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uE'), 0);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uH'), 1);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uMat'), 2);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uPml'), 3);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uInc'), 4);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uW'), this.width);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uHgt'), this.height);
        gl.uniform4i(gl.getUniformLocation(this.eProg, 'uBox'), i0, i1, j0, j1);
        gl.uniform1f(gl.getUniformLocation(this.eProg, 'uDt'), DT);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.ePing.read ^= 1;
      }
      // 180-pixel ring accumulation pass (takes microseconds!)
      {
        const er = this.ePing.pair[this.ePing.read];
        const rr = this.rPing.pair[this.rPing.read];
        const rw = this.rPing.pair[this.rPing.read ^ 1];
        gl.viewport(0, 0, RCS_NUM_ANGLES, 1);
        gl.useProgram(this.rProg);
        gl.bindFramebuffer(gl.FRAMEBUFFER, rw.fbo);
        bindUnit(gl, 0, er.tex);
        bindUnit(gl, 1, this.coordsTex);
        bindUnit(gl, 2, rr.tex);
        gl.uniform1i(gl.getUniformLocation(this.rProg, 'uE'), 0);
        gl.uniform1i(gl.getUniformLocation(this.rProg, 'uCoords'), 1);
        gl.uniform1i(gl.getUniformLocation(this.rProg, 'uPrev'), 2);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.rPing.read ^= 1;
      }
      this.inc.stepE();
    }
    for (let i = 0; i < this.width; i++) this.incPack[i * 4] = this.inc.ez[i];
    uploadFloat(gl, this.incTex, this.width, 1, this.incPack);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.floor(this.canvas.clientWidth * dpr) || this.canvas.width || 2);
    const h = Math.max(2, Math.floor(this.canvas.clientHeight * dpr) || this.canvas.height || 2);
    if (this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
  }

  render(view: StealthView) {
    if (this.disposed) return;
    this.view = view;
    this.resize();
    const gl = this.gl;
    const er = this.ePing.pair[this.ePing.read];
    const { i0, i1, j0, j1 } = this.cfg.tfsf;
    gl.bindVertexArray(this.vao);
    gl.useProgram(this.dProg);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    bindUnit(gl, 0, er.tex);
    bindUnit(gl, 1, this.incTex);
    bindUnit(gl, 2, this.visTex);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uE'), 0);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uInc'), 1);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uVis'), 2);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uW'), this.width);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uH'), this.height);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uPml'), this.cfg.pml);
    gl.uniform4i(gl.getUniformLocation(this.dProg, 'uBox'), i0, i1, j0, j1);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uView'), view.mode === 'total' ? 1 : 0);
    gl.uniform1f(gl.getUniformLocation(this.dProg, 'uHi'), view.hi);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  async readRcsSummary(): Promise<RcsSummary> {
    const gl = this.gl;
    const rr = this.rPing.pair[this.rPing.read];
    gl.bindFramebuffer(gl.FRAMEBUFFER, rr.fbo);
    const buf = new Float32Array(RCS_NUM_ANGLES * 4);
    gl.readPixels(0, 0, RCS_NUM_ANGLES, 1, gl.RGBA, gl.FLOAT, buf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (let k = 0; k < RCS_NUM_ANGLES; k++) {
      this.ring.accum[k] = buf[k * 4];
    }
    return this.ring.summarize(this.inc.incidentEnergy);
  }

  async readFrame(): Promise<Uint8Array> {
    this.render(this.view);
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const raw = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    const out = new Uint8Array(w * h * 4);
    const row = w * 4;
    for (let y = 0; y < h; y++) out.set(raw.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    return out;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    for (const p of [this.hPing, this.ePing, this.rPing]) {
      for (const s of p.pair) {
        gl.deleteFramebuffer(s.fbo);
        gl.deleteTexture(s.tex);
      }
    }
    for (const t of [this.pmlTex, this.incTex, this.matTex, this.visTex, this.coordsTex]) gl.deleteTexture(t);
    for (const p of [this.hProg, this.eProg, this.rProg, this.dProg]) gl.deleteProgram(p);
    gl.deleteVertexArray(this.vao);
  }
}

function linkGl(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string, label: string): WebGLProgram {
  const prog = gl.createProgram()!;
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`${label}: ${gl.getShaderInfoLog(s) ?? ''}`);
    return s;
  };
  const v = compile(gl.VERTEX_SHADER, vsSrc);
  const f = compile(gl.FRAGMENT_SHADER, fsSrc);
  gl.attachShader(prog, v);
  gl.attachShader(prog, f);
  gl.linkProgram(prog);
  gl.deleteShader(v);
  gl.deleteShader(f);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`${label} link: ${gl.getProgramInfoLog(prog) ?? ''}`);
  return prog;
}

function mkFloatTex(gl: WebGL2RenderingContext, w: number, h: number, data: Float32Array | null): WebGLTexture {
  const t = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

function uploadFloat(gl: WebGL2RenderingContext, t: WebGLTexture, w: number, h: number, data: Float32Array) {
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.FLOAT, data);
}

function mkUintTex(gl: WebGL2RenderingContext, w: number, h: number, data: Uint32Array): WebGLTexture {
  const t = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, w, h, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

function mkTarget(gl: WebGL2RenderingContext, w: number, h: number): GlSingle {
  const tex = mkFloatTex(gl, w, h, null);
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { tex, fbo };
}

function bindUnit(gl: WebGL2RenderingContext, unit: number, tex: WebGLTexture) {
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, tex);
}

export async function createStealthBackend(canvas: HTMLCanvasElement, cfg: StealthSceneConfig): Promise<StealthBackend> {
  if (forcedBackend() === 'webgl2') return WebGL2StealthBackend.create(canvas, cfg);
  try {
    return await WebGPUStealthBackend.create(canvas, cfg);
  } catch (err) {
    if (err instanceof WebGPUUnavailableError || /webgpu|adapter|GPU/i.test(String(err))) {
      return WebGL2StealthBackend.create(canvas, cfg);
    }
    throw err;
  }
}
