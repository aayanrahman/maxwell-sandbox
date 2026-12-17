import { WGSL_CMAP, GLSL_CMAP } from '../../colormap';
import { DT, WORKGROUP } from '../../sim/constants';
import { forcedBackend } from '../../sim/create';
import { buildPmlTables } from '../../sim/pml';
import { WebGPUUnavailableError } from '../../sim/types';
import { buildCloakMaterials, type CloakParams } from './cloakPhysics';

export interface CloakView {
  mode: 'ez' | 'energy';
  showShell: boolean;
  hi: number;
}

export interface CloakBackend {
  readonly kind: 'webgpu' | 'webgl2';
  readonly width: number;
  readonly height: number;
  readonly deviceName: string;
  time: number;
  setParams(params: CloakParams, resetFields: boolean): void;
  setSourceOmega(omega: number): void;
  step(n: number): void;
  resetFields(): void;
  resize(): void;
  render(view: CloakView): void;
  readEz(): Promise<Float32Array>;
  readFrame(): Promise<Uint8Array>;
  dispose(): void;
}

const PARAM_BYTES = 80;

const WGSL_CLOAK_SIM = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  pml_y_offset: u32,
  pml_thick: u32,
  dt: f32,
  time: f32,
  source_x: u32,
  source_omega: f32,
  source_amp: f32,
  gamma_m_half: f32,
  view_mode: u32,
  show_shell: u32,
  hi: f32,
  persist_keep: f32,
  ramp_time: f32,
  pad0: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> pml: array<f32>;

@group(1) @binding(0) var<storage, read> ez_ro: array<f32>;
@group(1) @binding(1) var<storage, read_write> b_field: array<vec2f>;
@group(1) @binding(2) var<storage, read_write> psi_h: array<vec2f>;

@group(2) @binding(0) var<storage, read> b_ro: array<vec2f>;
@group(2) @binding(1) var<storage, read> hx_mat: array<vec4f>;
@group(2) @binding(2) var<storage, read> hy_mat: array<vec4f>;
@group(2) @binding(3) var<storage, read_write> h_field: array<vec2f>;
@group(2) @binding(4) var<storage, read_write> hx_hist: array<vec4f>;
@group(2) @binding(5) var<storage, read_write> hy_hist: array<vec4f>;

@group(3) @binding(0) var<storage, read_write> ez: array<f32>;
@group(3) @binding(1) var<storage, read_write> dz_persist: array<vec2f>;
@group(3) @binding(2) var<storage, read_write> e_hist: array<vec4f>;
@group(3) @binding(3) var<storage, read> h_ro: array<vec2f>;
@group(3) @binding(4) var<storage, read_write> psi_e: array<vec2f>;
@group(3) @binding(5) var<storage, read> e_mat: array<vec4f>;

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
fn update_b(@builtin(global_invocation_id) gid: vec3u) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) { return; }
  let id = at(x, y);
  var psi = psi_h[id];
  var bv = b_field[id];

  if (y + 1u < params.height) {
    let face = pml_face_y(y);
    let d_ez = ez_ro[at(x, y + 1u)] - ez_ro[id];
    let next = face.y * psi.y + face.x * d_ez;
    psi.y = next;
    bv.x = bv.x - params.dt * (d_ez * face.z + next);
  }

  if (x + 1u < params.width) {
    let face = pml_face_x(x);
    let d_ez = ez_ro[at(x + 1u, y)] - ez_ro[id];
    let next = face.y * psi.x + face.x * d_ez;
    psi.x = next;
    bv.y = bv.y + params.dt * (d_ez * face.z + next);
  }

  b_field[id] = bv;
  psi_h[id] = psi;
}

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn update_h(@builtin(global_invocation_id) gid: vec3u) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) { return; }
  let id = at(x, y);
  let c0 = 1.0 + params.gamma_m_half;
  let c2 = 1.0 - params.gamma_m_half;
  let bv = b_ro[id];
  var hv = h_field[id];

  if (y + 1u < params.height) {
    let m = hx_mat[id];
    let qm = m.w;
    let inv_mut = m.z;
    if (qm == 0.0 && inv_mut == 1.0) {
      hv.x = bv.x;
    } else {
      let xm = select(0u, x - 1u, x > 0u);
      let by_avg = 0.25 * (bv.y + b_ro[at(xm, y)].y + b_ro[at(x, y + 1u)].y + b_ro[at(xm, y + 1u)].y);
      let br = bv.x * m.x + by_avg * m.y;
      let bt = -bv.x * m.y + by_avg * m.x;
      let hst = hx_hist[id];
      let hr = (c0 * br - 2.0 * hst.x + c2 * hst.y + (2.0 - 2.0 * qm) * hst.z - (c2 + qm) * hst.w) / (c0 + qm);
      hx_hist[id] = vec4f(br, hst.x, hr, hst.z);
      let ht = bt * inv_mut;
      hv.x = hr * m.x - ht * m.y;
    }
  }

  if (x + 1u < params.width) {
    let m = hy_mat[id];
    let qm = m.w;
    let inv_mut = m.z;
    if (qm == 0.0 && inv_mut == 1.0) {
      hv.y = bv.y;
    } else {
      let ym = select(0u, y - 1u, y > 0u);
      let bx_avg = 0.25 * (bv.x + b_ro[at(x + 1u, y)].x + b_ro[at(x, ym)].x + b_ro[at(x + 1u, ym)].x);
      let br = bx_avg * m.x + bv.y * m.y;
      let bt = -bx_avg * m.y + bv.y * m.x;
      let hst = hy_hist[id];
      let hr = (c0 * br - 2.0 * hst.x + c2 * hst.y + (2.0 - 2.0 * qm) * hst.z - (c2 + qm) * hst.w) / (c0 + qm);
      hy_hist[id] = vec4f(br, hst.x, hr, hst.z);
      let ht = bt * inv_mut;
      hv.y = hr * m.y + ht * m.x;
    }
  }

  h_field[id] = hv;
}

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn update_e(@builtin(global_invocation_id) gid: vec3u) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) { return; }
  let id = at(x, y);
  let border = x == 0u || y == 0u || x + 1u == params.width || y + 1u == params.height;
  var value = 0.0;
  var dp = dz_persist[id];
  if (!border) {
    let m = e_mat[id];
    if (m.x > 0.0) {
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

      if (m.z > 0.0) {
        let ec0 = 1.0 + m.w;
        let ec2 = 1.0 - m.w;
        let qe = m.z;
        let dz_next = dp.x + params.dt * curl;
        dp.x = dz_next;
        let hst = e_hist[id];
        value = (ec0 * dz_next - 2.0 * hst.x + ec2 * hst.y + (2.0 - 2.0 * qe) * hst.z - (ec2 + qe) * hst.w) / (ec0 + qe);
        e_hist[id] = vec4f(dz_next, hst.x, value, hst.z);
      } else {
        value = m.x * ez[id] + m.y * curl;
      }

      if (x == params.source_x) {
        let margin = f32(params.pml_thick) + 4.0;
        let fy = f32(y);
        let fh = f32(params.height);
        var taper = 1.0;
        if (fy < margin + 14.0) {
          let u = clamp((fy - margin) / 14.0, 0.0, 1.0);
          taper = 0.5 * (1.0 - cos(3.14159265 * u));
        } else if (fy > fh - 1.0 - margin - 14.0) {
          let u = clamp((fh - 1.0 - margin - fy) / 14.0, 0.0, 1.0);
          taper = 0.5 * (1.0 - cos(3.14159265 * u));
        }
        let ramp = clamp(params.time / max(params.ramp_time, 1.0), 0.0, 1.0);
        value = value + params.source_amp * taper * ramp * sin(params.source_omega * params.time);
      }
    } else {
      dp.x = 0.0;
    }
  }
  ez[id] = value;
  let keep = clamp(params.persist_keep, 0.0, 0.999);
  dp.y = keep * dp.y + (1.0 - keep) * value * value;
  dz_persist[id] = dp;
}
`;

const WGSL_CLOAK_DRAW = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  pml_y_offset: u32,
  pml_thick: u32,
  dt: f32,
  time: f32,
  source_x: u32,
  source_omega: f32,
  source_amp: f32,
  gamma_m_half: f32,
  view_mode: u32,
  show_shell: u32,
  hi: f32,
  persist_keep: f32,
  ramp_time: f32,
  pad0: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> ez: array<f32>;
@group(0) @binding(2) var<storage, read> vis_mat: array<u32>;
@group(0) @binding(3) var<storage, read> dz_persist: array<vec2f>;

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

${WGSL_CMAP}

fn sample_ez_bilin(fx: f32, fy: f32) -> f32 {
  let w = i32(params.width);
  let h = i32(params.height);
  let x0 = clamp(i32(floor(fx)), 0, w - 1);
  let y0 = clamp(i32(floor(fy)), 0, h - 1);
  let x1 = min(x0 + 1, w - 1);
  let y1 = min(y0 + 1, h - 1);
  let tx = clamp(fx - f32(x0), 0.0, 1.0);
  let ty = clamp(fy - f32(y0), 0.0, 1.0);
  let a = mix(ez[u32(y0 * w + x0)], ez[u32(y0 * w + x1)], tx);
  let b = mix(ez[u32(y1 * w + x0)], ez[u32(y1 * w + x1)], tx);
  return mix(a, b, ty);
}

fn sample_persist_bilin(fx: f32, fy: f32) -> f32 {
  let w = i32(params.width);
  let h = i32(params.height);
  let x0 = clamp(i32(floor(fx)), 0, w - 1);
  let y0 = clamp(i32(floor(fy)), 0, h - 1);
  let x1 = min(x0 + 1, w - 1);
  let y1 = min(y0 + 1, h - 1);
  let tx = clamp(fx - f32(x0), 0.0, 1.0);
  let ty = clamp(fy - f32(y0), 0.0, 1.0);
  let a = mix(dz_persist[u32(y0 * w + x0)].y, dz_persist[u32(y0 * w + x1)].y, tx);
  let b = mix(dz_persist[u32(y1 * w + x0)].y, dz_persist[u32(y1 * w + x1)].y, tx);
  return mix(a, b, ty);
}

fn sample_vis(x: i32, y: i32) -> u32 {
  let w = i32(params.width);
  let h = i32(params.height);
  return vis_mat[u32(clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1))];
}

/** Dark-lab diverging colormap: obsidian zero -> electric cyan (-) / warm coral-amber (+). */
fn dark_wave_color(v: f32) -> vec3f {
  let bg = vec3f(0.024, 0.032, 0.052);
  let a = clamp(abs(v), 0.0, 1.0);
  let s = pow(a, 0.82);
  if (v >= 0.0) {
    let mid = vec3f(0.95, 0.36, 0.14);
    let hi = vec3f(1.0, 0.92, 0.72);
    return mix(bg, mix(mid, hi, smoothstep(0.45, 1.0, s)), s);
  }
  let mid = vec3f(0.06, 0.62, 0.96);
  let hi = vec3f(0.76, 0.95, 1.0);
  return mix(bg, mix(mid, hi, smoothstep(0.45, 1.0, s)), s);
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4f {
  let pml = f32(params.pml_thick);
  let w = f32(params.width);
  let h = f32(params.height);
  // Crop out the CPML absorber margins so the entire viewport is clean active physics!
  let fx = pml + clamp(in.uv.x, 0.0, 1.0) * (w - 2.0 * pml - 1.0);
  let fy = pml + clamp(in.uv.y, 0.0, 1.0) * (h - 2.0 * pml - 1.0);
  let ix = i32(floor(fx + 0.5));
  let iy = i32(floor(fy + 0.5));

  var color: vec3f;
  if (params.view_mode == 1u) {
    let p = sample_persist_bilin(fx, fy);
    let db = log(max(p, 1e-12)) * 4.342944819;
    let hi_db = log(max(params.hi * params.hi * 0.55, 1e-8)) * 4.342944819;
    let t = clamp((db - (hi_db - 26.0)) / 26.0, 0.0, 1.0);
    color = cmap_inferno(t);
  } else {
    let e = sample_ez_bilin(fx, fy);
    color = dark_wave_color(e / max(params.hi, 1e-4));
  }

  let tag = sample_vis(ix, iy);
  let kind = tag & 0xFFu;
  if (kind == 1u) {
    // Metallic PEC cylinder core with crisp specular edge
    let edge =
      select(0.0, 1.0, (sample_vis(ix - 1, iy) & 0xFFu) != 1u ||
                       (sample_vis(ix + 1, iy) & 0xFFu) != 1u ||
                       (sample_vis(ix, iy - 1) & 0xFFu) != 1u ||
                       (sample_vis(ix, iy + 1) & 0xFFu) != 1u);
    color = mix(vec3f(0.11, 0.14, 0.19), vec3f(0.72, 0.80, 0.90), edge);
  } else if (kind == 2u && params.show_shell != 0u) {
    // Subtle translucent metamaterial shell + outer contour so the bent wave shines right through!
    let t_shell = f32((tag >> 8u) & 0xFFu) / 255.0;
    let outer_edge =
      select(0.0, 1.0, (sample_vis(ix - 1, iy) & 0xFFu) == 0u ||
                       (sample_vis(ix + 1, iy) & 0xFFu) == 0u ||
                       (sample_vis(ix, iy - 1) & 0xFFu) == 0u ||
                       (sample_vis(ix, iy + 1) & 0xFFu) == 0u);
    let ring = smoothstep(0.92, 1.0, abs(cos(t_shell * 18.849556)));
    let tint = vec3f(0.22, 0.78, 0.96);
    color = mix(color, tint, 0.08 + 0.07 * ring);
    color = mix(color, vec3f(0.56, 0.90, 1.0), outer_edge * 0.75);
  } else if (kind == 3u) {
    color = vec3f(0.28, 0.34, 0.44);
  }

  return vec4f(color, 1.0);
}
`;

class WebGPUCloakBackend implements CloakBackend {
  readonly kind = 'webgpu' as const;
  readonly width: number;
  readonly height: number;
  readonly deviceName: string;
  time = 0;

  private readonly device: GPUDevice;
  private readonly context: GPUCanvasContext;
  private readonly format: GPUTextureFormat;
  private readonly canvas: HTMLCanvasElement;
  private readonly pmlThick: number;
  private sourceX: number;
  private sourceOmega: number;
  private sourceAmp: number;
  private gammaMHalf: number;
  private rampTime: number;
  private view: CloakView = { mode: 'ez', showShell: true, hi: 0.12 };
  private configured = false;
  private disposed = false;

  private readonly paramBuf: GPUBuffer;
  private readonly paramData = new ArrayBuffer(PARAM_BYTES);
  private readonly paramU: Uint32Array;
  private readonly paramF: Float32Array;
  private readonly pmlBuf: GPUBuffer;
  private readonly ezBuf: GPUBuffer;
  private readonly dzPersistBuf: GPUBuffer;
  private readonly eHistBuf: GPUBuffer;
  private readonly bBuf: GPUBuffer;
  private readonly hBuf: GPUBuffer;
  private readonly hxHistBuf: GPUBuffer;
  private readonly hyHistBuf: GPUBuffer;
  private readonly psiHBuf: GPUBuffer;
  private readonly psiEBuf: GPUBuffer;
  private readonly eMatBuf: GPUBuffer;
  private readonly hxMatBuf: GPUBuffer;
  private readonly hyMatBuf: GPUBuffer;
  private readonly visMatBuf: GPUBuffer;

  private readonly bPipe: GPUComputePipeline;
  private readonly hPipe: GPUComputePipeline;
  private readonly ePipe: GPUComputePipeline;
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
    params: CloakParams,
    deviceName: string,
    bufs: Record<string, GPUBuffer>,
    pipes: {
      b: GPUComputePipeline;
      h: GPUComputePipeline;
      e: GPUComputePipeline;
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
    this.width = params.width;
    this.height = params.height;
    this.pmlThick = params.pml;
    this.deviceName = deviceName;
    this.sourceX = Math.max(params.pml + 8, Math.round(params.width * 0.14));
    this.sourceOmega = (2 * Math.PI) / params.sourceLambda;
    this.sourceAmp = 0.085;
    this.gammaMHalf = 0.5 * params.gammaRatio * ((2 * Math.PI) / params.designLambda) * DT;
    this.rampTime = 2.5 * params.sourceLambda;

    this.paramBuf = bufs.param;
    this.pmlBuf = bufs.pml;
    this.ezBuf = bufs.ez;
    this.dzPersistBuf = bufs.dzPersist;
    this.eHistBuf = bufs.eHist;
    this.bBuf = bufs.b;
    this.hBuf = bufs.h;
    this.hxHistBuf = bufs.hxHist;
    this.hyHistBuf = bufs.hyHist;
    this.psiHBuf = bufs.psiH;
    this.psiEBuf = bufs.psiE;
    this.eMatBuf = bufs.eMat;
    this.hxMatBuf = bufs.hxMat;
    this.hyMatBuf = bufs.hyMat;
    this.visMatBuf = bufs.visMat;

    this.bPipe = pipes.b;
    this.hPipe = pipes.h;
    this.ePipe = pipes.e;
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

    this.setParams(params, true);
    this.resize();
  }

  static async create(canvas: HTMLCanvasElement, params: CloakParams): Promise<WebGPUCloakBackend> {
    if (!navigator.gpu) throw new WebGPUUnavailableError('No WebGPU API');
    let adapter: GPUAdapter | null = null;
    for (let i = 0; i < 6 && !adapter; i++) {
      adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter && i < 5) await new Promise((r) => setTimeout(r, 40 * (i + 1)));
    }
    if (!adapter) throw new WebGPUUnavailableError('No WebGPU adapter');
    const device = await adapter.requestDevice();
    const format = navigator.gpu.getPreferredCanvasFormat();

    const simMod = device.createShaderModule({ label: 'cloak-sim', code: WGSL_CLOAK_SIM });
    const drawMod = device.createShaderModule({ label: 'cloak-draw', code: WGSL_CLOAK_DRAW });
    const infos = await Promise.all([simMod.getCompilationInfo(), drawMod.getCompilationInfo()]);
    const errs = infos.flatMap((info, idx) =>
      info.messages.filter((m) => m.type === 'error').map((m) => `${idx}:${m.lineNum}:${m.linePos} ${m.message}`),
    );
    if (errs.length) throw new Error(errs.join('\n'));

    const n = params.width * params.height;
    const mk = (label: string, size: number) =>
      device.createBuffer({
        label,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      });

    const pml = buildPmlTables(params.width, params.height, params.pml, params.pml);
    const bufs: Record<string, GPUBuffer> = {
      param: device.createBuffer({
        label: 'param',
        size: PARAM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
      pml: mk('pml', pml.data.byteLength),
      ez: mk('ez', n * 4),
      dzPersist: mk('dzPersist', n * 8),
      eHist: mk('eHist', n * 16),
      b: mk('b', n * 8),
      h: mk('h', n * 8),
      hxHist: mk('hxHist', n * 16),
      hyHist: mk('hyHist', n * 16),
      psiH: mk('psiH', n * 8),
      psiE: mk('psiE', n * 8),
      eMat: mk('eMat', n * 16),
      hxMat: mk('hxMat', n * 16),
      hyMat: mk('hyMat', n * 16),
      visMat: mk('visMat', n * 4),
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
      entries: [uni(0, GPUShaderStage.COMPUTE), ro(1, GPUShaderStage.COMPUTE)],
    });
    const g1 = device.createBindGroupLayout({
      entries: [ro(0, GPUShaderStage.COMPUTE), rw(1), rw(2)],
    });
    const g2 = device.createBindGroupLayout({
      entries: [
        ro(0, GPUShaderStage.COMPUTE),
        ro(1, GPUShaderStage.COMPUTE),
        ro(2, GPUShaderStage.COMPUTE),
        rw(3),
        rw(4),
        rw(5),
      ],
    });
    const g3 = device.createBindGroupLayout({
      entries: [
        rw(0),
        rw(1),
        rw(2),
        ro(3, GPUShaderStage.COMPUTE),
        rw(4),
        ro(5, GPUShaderStage.COMPUTE),
      ],
    });
    const gEmpty = device.createBindGroupLayout({ entries: [] });
    const gDraw = device.createBindGroupLayout({
      entries: [
        uni(0, GPUShaderStage.FRAGMENT),
        ro(1, GPUShaderStage.FRAGMENT),
        ro(2, GPUShaderStage.FRAGMENT),
        ro(3, GPUShaderStage.FRAGMENT),
      ],
    });

    const bg0 = device.createBindGroup({
      layout: g0,
      entries: [
        { binding: 0, resource: { buffer: bufs.param } },
        { binding: 1, resource: { buffer: bufs.pml } },
      ],
    });
    const bg1 = device.createBindGroup({
      layout: g1,
      entries: [
        { binding: 0, resource: { buffer: bufs.ez } },
        { binding: 1, resource: { buffer: bufs.b } },
        { binding: 2, resource: { buffer: bufs.psiH } },
      ],
    });
    const bg2 = device.createBindGroup({
      layout: g2,
      entries: [
        { binding: 0, resource: { buffer: bufs.b } },
        { binding: 1, resource: { buffer: bufs.hxMat } },
        { binding: 2, resource: { buffer: bufs.hyMat } },
        { binding: 3, resource: { buffer: bufs.h } },
        { binding: 4, resource: { buffer: bufs.hxHist } },
        { binding: 5, resource: { buffer: bufs.hyHist } },
      ],
    });
    const bg3 = device.createBindGroup({
      layout: g3,
      entries: [
        { binding: 0, resource: { buffer: bufs.ez } },
        { binding: 1, resource: { buffer: bufs.dzPersist } },
        { binding: 2, resource: { buffer: bufs.eHist } },
        { binding: 3, resource: { buffer: bufs.h } },
        { binding: 4, resource: { buffer: bufs.psiE } },
        { binding: 5, resource: { buffer: bufs.eMat } },
      ],
    });
    const bgEmpty = device.createBindGroup({ layout: gEmpty, entries: [] });
    const bgDraw = device.createBindGroup({
      layout: gDraw,
      entries: [
        { binding: 0, resource: { buffer: bufs.param } },
        { binding: 1, resource: { buffer: bufs.ez } },
        { binding: 2, resource: { buffer: bufs.visMat } },
        { binding: 3, resource: { buffer: bufs.dzPersist } },
      ],
    });

    const [b, h, e, draw] = await Promise.all([
      device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [g0, g1] }),
        compute: { module: simMod, entryPoint: 'update_b' },
      }),
      device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [g0, gEmpty, g2] }),
        compute: { module: simMod, entryPoint: 'update_h' },
      }),
      device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [g0, gEmpty, gEmpty, g3] }),
        compute: { module: simMod, entryPoint: 'update_e' },
      }),
      device.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [gDraw] }),
        vertex: { module: drawMod, entryPoint: 'vs' },
        fragment: { module: drawMod, entryPoint: 'fs', targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
      }),
    ]);

    const context = canvas.getContext('webgpu');
    if (!context) throw new WebGPUUnavailableError('No WebGPU canvas context');

    const info = adapter.info;
    const deviceName = [info?.vendor, info?.architecture, info?.device].filter(Boolean).join(' ');
    return new WebGPUCloakBackend(device, context, format, canvas, params, deviceName, bufs, {
      b,
      h,
      e,
      draw,
      bg0,
      bg1,
      bg2,
      bg3,
      bgEmpty,
      bgDraw,
    });
  }

  setParams(params: CloakParams, reset: boolean) {
    const mats = buildCloakMaterials(params);
    this.sourceOmega = (2 * Math.PI) / params.sourceLambda;
    this.gammaMHalf = 0.5 * params.gammaRatio * ((2 * Math.PI) / params.designLambda) * DT;
    this.rampTime = 2.5 * params.sourceLambda;
    this.device.queue.writeBuffer(this.eMatBuf, 0, mats.eMat as unknown as BufferSource);
    this.device.queue.writeBuffer(this.hxMatBuf, 0, mats.hxMat as unknown as BufferSource);
    this.device.queue.writeBuffer(this.hyMatBuf, 0, mats.hyMat as unknown as BufferSource);
    this.device.queue.writeBuffer(this.visMatBuf, 0, mats.visMat as unknown as BufferSource);
    if (reset) {
      this.resetFields();
    } else {
      // Clear Drude histories when toggling cloak live so the wave reforms cleanly without glitches!
      const enc = this.device.createCommandEncoder();
      enc.clearBuffer(this.dzPersistBuf);
      enc.clearBuffer(this.eHistBuf);
      enc.clearBuffer(this.hxHistBuf);
      enc.clearBuffer(this.hyHistBuf);
      this.device.queue.submit([enc.finish()]);
    }
  }

  setSourceOmega(omega: number) {
    this.sourceOmega = omega;
  }

  step(n: number) {
    if (this.disposed || n <= 0) return;
    for (let i = 0; i < n; i++) {
      this.time += DT;
      this.writeParams();
      const enc = this.device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(this.bPipe);
      pass.setBindGroup(0, this.bg0);
      pass.setBindGroup(1, this.bg1);
      pass.dispatchWorkgroups(this.wgx, this.wgy);

      pass.setPipeline(this.hPipe);
      pass.setBindGroup(0, this.bg0);
      pass.setBindGroup(1, this.bgEmpty);
      pass.setBindGroup(2, this.bg2);
      pass.dispatchWorkgroups(this.wgx, this.wgy);

      pass.setPipeline(this.ePipe);
      pass.setBindGroup(0, this.bg0);
      pass.setBindGroup(1, this.bgEmpty);
      pass.setBindGroup(2, this.bgEmpty);
      pass.setBindGroup(3, this.bg3);
      pass.dispatchWorkgroups(this.wgx, this.wgy);
      pass.end();
      this.device.queue.submit([enc.finish()]);
    }
  }

  resetFields() {
    const enc = this.device.createCommandEncoder();
    for (const buf of [
      this.ezBuf,
      this.dzPersistBuf,
      this.eHistBuf,
      this.bBuf,
      this.hBuf,
      this.hxHistBuf,
      this.hyHistBuf,
      this.psiHBuf,
      this.psiEBuf,
    ]) {
      enc.clearBuffer(buf);
    }
    this.device.queue.submit([enc.finish()]);
    this.time = 0;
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

  render(view: CloakView) {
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
          clearValue: { r: 0.024, g: 0.032, b: 0.052, a: 1 },
        },
      ],
    });
    pass.setPipeline(this.drawPipe);
    pass.setBindGroup(0, this.bgDraw);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([enc.finish()]);
  }

  async readEz(): Promise<Float32Array> {
    const size = this.ezBuf.size;
    const staging = this.device.createBuffer({
      size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.ezBuf, 0, staging, 0, size);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(size / 4);
    out.set(new Float32Array(staging.getMappedRange()));
    staging.unmap();
    staging.destroy();
    return out;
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
          clearValue: { r: 0.024, g: 0.032, b: 0.052, a: 1 },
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
      this.ezBuf,
      this.dzPersistBuf,
      this.eHistBuf,
      this.bBuf,
      this.hBuf,
      this.hxHistBuf,
      this.hyHistBuf,
      this.psiHBuf,
      this.psiEBuf,
      this.eMatBuf,
      this.hxMatBuf,
      this.hyMatBuf,
      this.visMatBuf,
    ]) {
      buf.destroy();
    }
    this.device.destroy();
  }

  private writeParams() {
    this.paramU[0] = this.width;
    this.paramU[1] = this.height;
    this.paramU[2] = this.width;
    this.paramU[3] = this.pmlThick;
    this.paramF[4] = DT;
    this.paramF[5] = this.time;
    this.paramU[6] = this.sourceX;
    this.paramF[7] = this.sourceOmega;
    this.paramF[8] = this.sourceAmp;
    this.paramF[9] = this.gammaMHalf;
    this.paramU[10] = this.view.mode === 'energy' ? 1 : 0;
    this.paramU[11] = this.view.showShell ? 1 : 0;
    this.paramF[12] = this.view.hi;
    this.paramF[13] = this.view.mode === 'energy' ? 0.985 : 0.95;
    this.paramF[14] = this.rampTime;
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

const GL_FRAG_B = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uE;    // r=ez, g=dz, b=psiEx, a=psiEy
uniform sampler2D uB;    // r=bx, g=by, b=psiHx, a=psiHy
uniform sampler2D uPml;
uniform int uW;
uniform int uH;
uniform float uDt;

layout(location = 0) out vec4 outB;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 b = texelFetch(uB, p, 0);
  float ez = texelFetch(uE, p, 0).r;
  if (p.y + 1 < uH) {
    vec3 face = texelFetch(uPml, ivec2(uW + p.y, 1), 0).xyz;
    float dEz = texelFetch(uE, ivec2(p.x, p.y + 1), 0).r - ez;
    float next = face.y * b.a + face.x * dEz;
    b.a = next;
    b.r -= uDt * (dEz * face.z + next);
  }
  if (p.x + 1 < uW) {
    vec3 face = texelFetch(uPml, ivec2(p.x, 1), 0).xyz;
    float dEz = texelFetch(uE, ivec2(p.x + 1, p.y), 0).r - ez;
    float next = face.y * b.b + face.x * dEz;
    b.b = next;
    b.g += uDt * (dEz * face.z + next);
  }
  outB = b;
}
`;

const GL_FRAG_H = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uB;
uniform sampler2D uHxMat;
uniform sampler2D uHyMat;
uniform sampler2D uHxHist;
uniform sampler2D uHyHist;
uniform int uW;
uniform int uH;
uniform float uGammaHalf;

layout(location = 0) out vec4 outH;      // r=hx, g=hy
layout(location = 1) out vec4 outHxHist;
layout(location = 2) out vec4 outHyHist;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 b = texelFetch(uB, p, 0);
  float c0 = 1.0 + uGammaHalf;
  float c2 = 1.0 - uGammaHalf;

  float hxVal = 0.0;
  vec4 hxh = texelFetch(uHxHist, p, 0);
  if (p.y + 1 < uH) {
    vec4 m = texelFetch(uHxMat, p, 0);
    if (m.w == 0.0 && m.z == 1.0) {
      hxVal = b.r;
    } else {
      int xm = max(0, p.x - 1);
      float byAvg = 0.25 * (
        b.g +
        texelFetch(uB, ivec2(xm, p.y), 0).g +
        texelFetch(uB, ivec2(p.x, p.y + 1), 0).g +
        texelFetch(uB, ivec2(xm, p.y + 1), 0).g
      );
      float br = b.r * m.x + byAvg * m.y;
      float bt = -b.r * m.y + byAvg * m.x;
      float hr = (c0 * br - 2.0 * hxh.x + c2 * hxh.y + (2.0 - 2.0 * m.w) * hxh.z - (c2 + m.w) * hxh.w) / (c0 + m.w);
      hxh = vec4(br, hxh.x, hr, hxh.z);
      float ht = bt * m.z;
      hxVal = hr * m.x - ht * m.y;
    }
  }

  float hyVal = 0.0;
  vec4 hyh = texelFetch(uHyHist, p, 0);
  if (p.x + 1 < uW) {
    vec4 m = texelFetch(uHyMat, p, 0);
    if (m.w == 0.0 && m.z == 1.0) {
      hyVal = b.g;
    } else {
      int ym = max(0, p.y - 1);
      float bxAvg = 0.25 * (
        b.r +
        texelFetch(uB, ivec2(p.x + 1, p.y), 0).r +
        texelFetch(uB, ivec2(p.x, ym), 0).r +
        texelFetch(uB, ivec2(p.x + 1, ym), 0).r
      );
      float br = bxAvg * m.x + b.g * m.y;
      float bt = -bxAvg * m.y + b.g * m.x;
      float hr = (c0 * br - 2.0 * hyh.x + c2 * hyh.y + (2.0 - 2.0 * m.w) * hyh.z - (c2 + m.w) * hyh.w) / (c0 + m.w);
      hyh = vec4(br, hyh.x, hr, hyh.z);
      float ht = bt * m.z;
      hyVal = hr * m.y + ht * m.x;
    }
  }

  outH = vec4(hxVal, hyVal, 0.0, 0.0);
  outHxHist = hxh;
  outHyHist = hyh;
}
`;

const GL_FRAG_E = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uE;
uniform sampler2D uEHist;
uniform sampler2D uH;
uniform sampler2D uEMat;
uniform sampler2D uPml;
uniform sampler2D uPersist;
uniform int uW;
uniform int uHgt;
uniform int uPmlThick;
uniform int uSrcX;
uniform float uDt;
uniform float uTime;
uniform float uOmega;
uniform float uAmp;
uniform float uKeep;
uniform float uRamp;

layout(location = 0) out vec4 outE;
layout(location = 1) out vec4 outEHist;
layout(location = 2) out vec4 outPersist;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  bool border = p.x == 0 || p.y == 0 || p.x + 1 == uW || p.y + 1 == uHgt;
  vec4 prevE = texelFetch(uE, p, 0);
  vec4 hst = texelFetch(uEHist, p, 0);
  float ezVal = 0.0;
  float dzVal = prevE.g;
  vec2 psi = prevE.ba;

  if (!border) {
    vec4 m = texelFetch(uEMat, p, 0);
    if (m.x > 0.0) {
      vec3 nodeX = texelFetch(uPml, ivec2(p.x, 0), 0).xyz;
      vec3 nodeY = texelFetch(uPml, ivec2(uW + p.y, 0), 0).xyz;
      vec2 hNow = texelFetch(uH, p, 0).rg;
      float dHy = hNow.y - texelFetch(uH, ivec2(p.x - 1, p.y), 0).g;
      float dHx = hNow.x - texelFetch(uH, ivec2(p.x, p.y - 1), 0).r;
      psi.x = nodeX.y * psi.x + nodeX.x * dHy;
      psi.y = nodeY.y * psi.y + nodeY.x * dHx;
      float curl = (dHy * nodeX.z + psi.x) - (dHx * nodeY.z + psi.y);

      if (m.z > 0.0) {
        float ec0 = 1.0 + m.w;
        float ec2 = 1.0 - m.w;
        dzVal = prevE.g + uDt * curl;
        ezVal = (ec0 * dzVal - 2.0 * hst.x + ec2 * hst.y + (2.0 - 2.0 * m.z) * hst.z - (ec2 + m.z) * hst.w) / (ec0 + m.z);
        hst = vec4(dzVal, hst.x, ezVal, hst.z);
      } else {
        ezVal = m.x * prevE.r + m.y * curl;
      }

      if (p.x == uSrcX) {
        float margin = float(uPmlThick) + 4.0;
        float fy = float(p.y);
        float fh = float(uHgt);
        float taper = 1.0;
        if (fy < margin + 14.0) {
          float u = clamp((fy - margin) / 14.0, 0.0, 1.0);
          taper = 0.5 * (1.0 - cos(3.14159265 * u));
        } else if (fy > fh - 1.0 - margin - 14.0) {
          float u = clamp((fh - 1.0 - margin - fy) / 14.0, 0.0, 1.0);
          taper = 0.5 * (1.0 - cos(3.14159265 * u));
        }
        float ramp = clamp(uTime / max(uRamp, 1.0), 0.0, 1.0);
        ezVal += uAmp * taper * ramp * sin(uOmega * uTime);
      }
    } else {
      dzVal = 0.0;
    }
  }

  float prevP = texelFetch(uPersist, p, 0).r;
  float nextP = uKeep * prevP + (1.0 - uKeep) * ezVal * ezVal;
  outE = vec4(ezVal, dzVal, psi.x, psi.y);
  outEHist = hst;
  outPersist = vec4(nextP, 0.0, 0.0, 1.0);
}
`;

const GL_FRAG_DRAW = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;

uniform sampler2D uE;
uniform sampler2D uPersist;
uniform usampler2D uVis;
uniform int uW;
uniform int uH;
uniform int uPmlThick;
uniform int uView;
uniform int uShowShell;
uniform float uHi;

in vec2 vUv;
out vec4 outColor;

${GLSL_CMAP}

float sampleBilin(sampler2D tex, float fx, float fy) {
  int x0 = clamp(int(floor(fx)), 0, uW - 1);
  int y0 = clamp(int(floor(fy)), 0, uH - 1);
  int x1 = min(x0 + 1, uW - 1);
  int y1 = min(y0 + 1, uH - 1);
  float tx = clamp(fx - float(x0), 0.0, 1.0);
  float ty = clamp(fy - float(y0), 0.0, 1.0);
  float a = mix(texelFetch(tex, ivec2(x0, y0), 0).r, texelFetch(tex, ivec2(x1, y0), 0).r, tx);
  float b = mix(texelFetch(tex, ivec2(x0, y1), 0).r, texelFetch(tex, ivec2(x1, y1), 0).r, tx);
  return mix(a, b, ty);
}

uint sampleVis(int x, int y) {
  return texelFetch(uVis, ivec2(clamp(x, 0, uW - 1), clamp(y, 0, uH - 1)), 0).r;
}

vec3 darkWaveColor(float v) {
  vec3 bg = vec3(0.024, 0.032, 0.052);
  float a = clamp(abs(v), 0.0, 1.0);
  float s = pow(a, 0.82);
  if (v >= 0.0) {
    vec3 mid = vec3(0.95, 0.36, 0.14);
    vec3 hi = vec3(1.0, 0.92, 0.72);
    return mix(bg, mix(mid, hi, smoothstep(0.45, 1.0, s)), s);
  }
  vec3 mid = vec3(0.06, 0.62, 0.96);
  vec3 hi = vec3(0.76, 0.95, 1.0);
  return mix(bg, mix(mid, hi, smoothstep(0.45, 1.0, s)), s);
}

void main() {
  float pml = float(uPmlThick);
  float fx = pml + clamp(vUv.x, 0.0, 1.0) * (float(uW) - 2.0 * pml - 1.0);
  float fy = pml + clamp(vUv.y, 0.0, 1.0) * (float(uH) - 2.0 * pml - 1.0);
  int ix = int(floor(fx + 0.5));
  int iy = int(floor(fy + 0.5));

  vec3 color;
  if (uView == 1) {
    float p = sampleBilin(uPersist, fx, fy);
    float db = log(max(p, 1e-12)) * 4.342944819;
    float hiDb = log(max(uHi * uHi * 0.55, 1e-8)) * 4.342944819;
    float t = clamp((db - (hiDb - 26.0)) / 26.0, 0.0, 1.0);
    color = cmapInferno(t);
  } else {
    float e = sampleBilin(uE, fx, fy);
    color = darkWaveColor(e / max(uHi, 1e-4));
  }

  uint tag = sampleVis(ix, iy);
  uint kind = tag & 0xFFu;
  if (kind == 1u) {
    bool isE = (sampleVis(ix - 1, iy) & 0xFFu) != 1u ||
               (sampleVis(ix + 1, iy) & 0xFFu) != 1u ||
               (sampleVis(ix, iy - 1) & 0xFFu) != 1u ||
               (sampleVis(ix, iy + 1) & 0xFFu) != 1u;
    color = mix(vec3(0.11, 0.14, 0.19), vec3(0.72, 0.80, 0.90), isE ? 1.0 : 0.0);
  } else if (kind == 2u && uShowShell != 0) {
    float tShell = float((tag >> 8u) & 0xFFu) / 255.0;
    bool outer = (sampleVis(ix - 1, iy) & 0xFFu) == 0u ||
                 (sampleVis(ix + 1, iy) & 0xFFu) == 0u ||
                 (sampleVis(ix, iy - 1) & 0xFFu) == 0u ||
                 (sampleVis(ix, iy + 1) & 0xFFu) == 0u;
    float ring = smoothstep(0.92, 1.0, abs(cos(tShell * 18.849556)));
    color = mix(color, vec3(0.22, 0.78, 0.96), 0.08 + 0.07 * ring);
    if (outer) color = mix(color, vec3(0.56, 0.90, 1.0), 0.75);
  } else if (kind == 3u) {
    color = vec3(0.28, 0.34, 0.44);
  }

  outColor = vec4(color, 1.0);
}
`;

interface GlMrt {
  tex: WebGLTexture[];
  fbo: WebGLFramebuffer;
  bufs: number[];
}

class WebGL2CloakBackend implements CloakBackend {
  readonly kind = 'webgl2' as const;
  readonly width: number;
  readonly height: number;
  readonly deviceName: string;
  time = 0;

  private readonly gl: WebGL2RenderingContext;
  private readonly canvas: HTMLCanvasElement;
  private readonly vao: WebGLVertexArrayObject;
  private readonly pmlThick: number;
  private readonly sourceX: number;
  private sourceOmega: number;
  private readonly sourceAmp = 0.085;
  private gammaMHalf: number;
  private rampTime: number;
  private view: CloakView = { mode: 'ez', showShell: true, hi: 0.12 };
  private disposed = false;

  private readonly bProg: WebGLProgram;
  private readonly hProg: WebGLProgram;
  private readonly eProg: WebGLProgram;
  private readonly dProg: WebGLProgram;

  private readonly bPing: { pair: [GlMrt, GlMrt]; read: number };
  private readonly hPing: { pair: [GlMrt, GlMrt]; read: number };
  private readonly ePing: { pair: [GlMrt, GlMrt]; read: number };
  private readonly pmlTex: WebGLTexture;
  private readonly eMatTex: WebGLTexture;
  private readonly hxMatTex: WebGLTexture;
  private readonly hyMatTex: WebGLTexture;
  private readonly visTex: WebGLTexture;

  private constructor(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement, params: CloakParams) {
    this.gl = gl;
    this.canvas = canvas;
    this.width = params.width;
    this.height = params.height;
    this.pmlThick = params.pml;
    this.sourceX = Math.max(params.pml + 8, Math.round(params.width * 0.14));
    this.sourceOmega = (2 * Math.PI) / params.sourceLambda;
    this.gammaMHalf = 0.5 * params.gammaRatio * ((2 * Math.PI) / params.designLambda) * DT;
    this.rampTime = 2.5 * params.sourceLambda;

    const extDbg = gl.getExtension('WEBGL_debug_renderer_info');
    this.deviceName =
      (extDbg && String(gl.getParameter(extDbg.UNMASKED_RENDERER_WEBGL))) ||
      String(gl.getParameter(gl.RENDERER) || 'webgl2');

    const vao = gl.createVertexArray();
    if (!vao) throw new Error('WebGL2 VAO failed');
    this.vao = vao;

    this.bProg = linkGl(gl, GL_VERT, GL_FRAG_B, 'cloak-b');
    this.hProg = linkGl(gl, GL_VERT, GL_FRAG_H, 'cloak-h');
    this.eProg = linkGl(gl, GL_VERT, GL_FRAG_E, 'cloak-e');
    this.dProg = linkGl(gl, GL_VERT, GL_FRAG_DRAW, 'cloak-draw');

    this.bPing = { pair: [this.mkMrt(1), this.mkMrt(1)], read: 0 };
    this.hPing = { pair: [this.mkMrt(3), this.mkMrt(3)], read: 0 };
    this.ePing = { pair: [this.mkMrt(3), this.mkMrt(3)], read: 0 };

    const pml = buildPmlTables(this.width, this.height, params.pml, params.pml);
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
    this.eMatTex = mkFloatTex(gl, this.width, this.height, null);
    this.hxMatTex = mkFloatTex(gl, this.width, this.height, null);
    this.hyMatTex = mkFloatTex(gl, this.width, this.height, null);
    this.visTex = mkUintTex(gl, this.width, this.height, new Uint32Array(this.width * this.height));

    this.setParams(params, true);
    this.resize();
  }

  static create(canvas: HTMLCanvasElement, params: CloakParams): WebGL2CloakBackend {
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
      throw new WebGPUUnavailableError('WebGL2 requires EXT_color_buffer_float for cloak simulation.');
    }
    return new WebGL2CloakBackend(gl, canvas, params);
  }

  setParams(params: CloakParams, reset: boolean) {
    const mats = buildCloakMaterials(params);
    this.sourceOmega = (2 * Math.PI) / params.sourceLambda;
    this.gammaMHalf = 0.5 * params.gammaRatio * ((2 * Math.PI) / params.designLambda) * DT;
    this.rampTime = 2.5 * params.sourceLambda;
    const gl = this.gl;
    uploadFloatTex(gl, this.eMatTex, this.width, this.height, mats.eMat);
    uploadFloatTex(gl, this.hxMatTex, this.width, this.height, mats.hxMat);
    uploadFloatTex(gl, this.hyMatTex, this.width, this.height, mats.hyMat);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.visTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.width, this.height, gl.RED_INTEGER, gl.UNSIGNED_INT, mats.visMat);
    if (reset) this.resetFields();
  }

  setSourceOmega(omega: number) {
    this.sourceOmega = omega;
  }

  resetFields() {
    const gl = this.gl;
    gl.clearColor(0, 0, 0, 0);
    for (const p of [this.bPing, this.hPing, this.ePing]) {
      for (const m of p.pair) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, m.fbo);
        gl.drawBuffers(m.bufs);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      p.read = 0;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.time = 0;
  }

  step(n: number) {
    if (this.disposed || n <= 0) return;
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.viewport(0, 0, this.width, this.height);

    for (let s = 0; s < n; s++) {
      this.time += DT;
      // 1. Update B
      {
        const br = this.bPing.pair[this.bPing.read];
        const bw = this.bPing.pair[this.bPing.read ^ 1];
        const er = this.ePing.pair[this.ePing.read];
        gl.useProgram(this.bProg);
        gl.bindFramebuffer(gl.FRAMEBUFFER, bw.fbo);
        gl.drawBuffers(bw.bufs);
        bindUnit(gl, 0, er.tex[0]);
        bindUnit(gl, 1, br.tex[0]);
        bindUnit(gl, 2, this.pmlTex);
        gl.uniform1i(gl.getUniformLocation(this.bProg, 'uE'), 0);
        gl.uniform1i(gl.getUniformLocation(this.bProg, 'uB'), 1);
        gl.uniform1i(gl.getUniformLocation(this.bProg, 'uPml'), 2);
        gl.uniform1i(gl.getUniformLocation(this.bProg, 'uW'), this.width);
        gl.uniform1i(gl.getUniformLocation(this.bProg, 'uH'), this.height);
        gl.uniform1f(gl.getUniformLocation(this.bProg, 'uDt'), DT);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.bPing.read ^= 1;
      }
      // 2. Update H
      {
        const br = this.bPing.pair[this.bPing.read];
        const hr = this.hPing.pair[this.hPing.read];
        const hw = this.hPing.pair[this.hPing.read ^ 1];
        gl.useProgram(this.hProg);
        gl.bindFramebuffer(gl.FRAMEBUFFER, hw.fbo);
        gl.drawBuffers(hw.bufs);
        bindUnit(gl, 0, br.tex[0]);
        bindUnit(gl, 1, this.hxMatTex);
        bindUnit(gl, 2, this.hyMatTex);
        bindUnit(gl, 3, hr.tex[1]);
        bindUnit(gl, 4, hr.tex[2]);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uB'), 0);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uHxMat'), 1);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uHyMat'), 2);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uHxHist'), 3);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uHyHist'), 4);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uW'), this.width);
        gl.uniform1i(gl.getUniformLocation(this.hProg, 'uH'), this.height);
        gl.uniform1f(gl.getUniformLocation(this.hProg, 'uGammaHalf'), this.gammaMHalf);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.hPing.read ^= 1;
      }
      // 3. Update E
      {
        const hr = this.hPing.pair[this.hPing.read];
        const er = this.ePing.pair[this.ePing.read];
        const ew = this.ePing.pair[this.ePing.read ^ 1];
        gl.useProgram(this.eProg);
        gl.bindFramebuffer(gl.FRAMEBUFFER, ew.fbo);
        gl.drawBuffers(ew.bufs);
        bindUnit(gl, 0, er.tex[0]);
        bindUnit(gl, 1, er.tex[1]);
        bindUnit(gl, 2, hr.tex[0]);
        bindUnit(gl, 3, this.eMatTex);
        bindUnit(gl, 4, this.pmlTex);
        bindUnit(gl, 5, er.tex[2]);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uE'), 0);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uEHist'), 1);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uH'), 2);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uEMat'), 3);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uPml'), 4);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uPersist'), 5);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uW'), this.width);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uHgt'), this.height);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uPmlThick'), this.pmlThick);
        gl.uniform1i(gl.getUniformLocation(this.eProg, 'uSrcX'), this.sourceX);
        gl.uniform1f(gl.getUniformLocation(this.eProg, 'uDt'), DT);
        gl.uniform1f(gl.getUniformLocation(this.eProg, 'uTime'), this.time);
        gl.uniform1f(gl.getUniformLocation(this.eProg, 'uOmega'), this.sourceOmega);
        gl.uniform1f(gl.getUniformLocation(this.eProg, 'uAmp'), this.sourceAmp);
        gl.uniform1f(gl.getUniformLocation(this.eProg, 'uKeep'), this.view.mode === 'energy' ? 0.985 : 0.95);
        gl.uniform1f(gl.getUniformLocation(this.eProg, 'uRamp'), this.rampTime);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.ePing.read ^= 1;
      }
    }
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

  render(view: CloakView) {
    if (this.disposed) return;
    this.view = view;
    this.resize();
    const gl = this.gl;
    const er = this.ePing.pair[this.ePing.read];
    gl.bindVertexArray(this.vao);
    gl.useProgram(this.dProg);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    bindUnit(gl, 0, er.tex[0]);
    bindUnit(gl, 1, er.tex[2]);
    bindUnit(gl, 2, this.visTex);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uE'), 0);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uPersist'), 1);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uVis'), 2);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uW'), this.width);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uH'), this.height);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uPmlThick'), this.pmlThick);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uView'), view.mode === 'energy' ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.dProg, 'uShowShell'), view.showShell ? 1 : 0);
    gl.uniform1f(gl.getUniformLocation(this.dProg, 'uHi'), view.hi);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  async readEz(): Promise<Float32Array> {
    const gl = this.gl;
    const er = this.ePing.pair[this.ePing.read];
    gl.bindFramebuffer(gl.FRAMEBUFFER, er.fbo);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    const n = this.width * this.height;
    const buf = new Float32Array(n * 4);
    gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.FLOAT, buf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = buf[i * 4];
    return out;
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
    for (const p of [this.bPing, this.hPing, this.ePing]) {
      for (const m of p.pair) {
        gl.deleteFramebuffer(m.fbo);
        for (const t of m.tex) gl.deleteTexture(t);
      }
    }
    for (const t of [this.pmlTex, this.eMatTex, this.hxMatTex, this.hyMatTex, this.visTex]) gl.deleteTexture(t);
    for (const p of [this.bProg, this.hProg, this.eProg, this.dProg]) gl.deleteProgram(p);
    gl.deleteVertexArray(this.vao);
  }

  private mkMrt(count: number): GlMrt {
    const gl = this.gl;
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const tex: WebGLTexture[] = [];
    const bufs: number[] = [];
    for (let i = 0; i < count; i++) {
      const t = mkFloatTex(gl, this.width, this.height, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
      tex.push(t);
      bufs.push(gl.COLOR_ATTACHMENT0 + i);
    }
    gl.drawBuffers(bufs);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('WebGL2 cloak MRT incomplete');
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, bufs };
  }
}

function linkGl(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string, label: string): WebGLProgram {
  const prog = gl.createProgram()!;
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error(`${label}: ${gl.getShaderInfoLog(s) ?? ''}`);
    }
    return s;
  };
  const v = compile(gl.VERTEX_SHADER, vsSrc);
  const f = compile(gl.FRAGMENT_SHADER, fsSrc);
  gl.attachShader(prog, v);
  gl.attachShader(prog, f);
  gl.linkProgram(prog);
  gl.deleteShader(v);
  gl.deleteShader(f);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(`${label} link: ${gl.getProgramInfoLog(prog) ?? ''}`);
  }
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

function uploadFloatTex(gl: WebGL2RenderingContext, t: WebGLTexture, w: number, h: number, data: Float32Array) {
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

function bindUnit(gl: WebGL2RenderingContext, unit: number, tex: WebGLTexture) {
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, tex);
}

export async function createCloakBackend(canvas: HTMLCanvasElement, params: CloakParams): Promise<CloakBackend> {
  if (forcedBackend() === 'webgl2') return WebGL2CloakBackend.create(canvas, params);
  try {
    return await WebGPUCloakBackend.create(canvas, params);
  } catch (err) {
    if (err instanceof WebGPUUnavailableError || /webgpu|adapter|GPU/i.test(String(err))) {
      return WebGL2CloakBackend.create(canvas, params);
    }
    throw err;
  }
}
