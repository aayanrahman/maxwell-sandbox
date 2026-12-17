import { WGSL_CMAP } from '../colormap';
import { LINE_HIT, WORKGROUP } from './constants';

/**
 * WGSL for the TMz leapfrog. The H and E kernels are the GPU image of CpuSim.stepH / stepE.
 * CPML auxiliaries live in vec2 buffers:
 *   psiH.x tracks ∂Ez/∂x for Hy, psiH.y tracks ∂Ez/∂y for Hx
 *   psiE.x tracks ∂Hy/∂x for Ez, psiE.y tracks ∂Hx/∂y for Ez
 */
export const shaderSource = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  pml_y_offset: u32,
  n_sources: u32,
  dt: f32,
  db: f32,
  time: f32,
  gain: f32,
  view_mode: u32,
  show_mat: u32,
  pad0: u32,
  pad1: u32,
}

struct Source {
  kind: u32,
  amp: f32,
  omega: f32,
  phase: f32,
  x: f32,
  y: f32,
  x2: f32,
  y2: f32,
  t0: f32,
  tau: f32,
  pad0: f32,
  pad1: f32,
}

@group(0) @binding(0) var<storage, read> params: Params;
@group(0) @binding(1) var<storage, read> pml: array<f32>;

@group(1) @binding(0) var<storage, read> ez_ro: array<f32>;
@group(1) @binding(1) var<storage, read_write> hx: array<f32>;
@group(1) @binding(2) var<storage, read_write> hy: array<f32>;
@group(1) @binding(3) var<storage, read_write> psi_h: array<vec2f>;

@group(2) @binding(0) var<storage, read_write> ez: array<f32>;
@group(2) @binding(1) var<storage, read> hx_ro: array<f32>;
@group(2) @binding(2) var<storage, read> hy_ro: array<f32>;
@group(2) @binding(3) var<storage, read_write> psi_e: array<vec2f>;
@group(2) @binding(4) var<storage, read> material: array<u32>;
@group(2) @binding(5) var<storage, read> sources: array<Source>;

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

fn ca_cb(word: u32) -> vec2f {
  let kind = word & 0xFFu;
  if (kind == 1u) {
    return vec2f(0.0, 0.0);
  }
  var eps = 1.0;
  if (kind >= 2u) {
    let milli = (word >> 8u) & 0xFFFFu;
    eps = max(f32(milli) / 1000.0, 1.0);
  }
  let sig = f32((word >> 24u) & 0xFFu) / 200.0;
  let s = sig * params.dt / (2.0 * eps);
  let den = 1.0 + s;
  return vec2f((1.0 - s) / den, (params.dt / eps) / den);
}

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn update_h(@builtin(global_invocation_id) gid: vec3u) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) {
    return;
  }
  let id = at(x, y);
  let ez_c = ez_ro[id];
  let has_y = y + 1u < params.height;
  let has_x = x + 1u < params.width;
  let face_y = pml_face_y(y);
  let face_x = pml_face_x(x);
  let in_pml = (has_y && (face_y.x != 0.0 || face_y.z != 1.0)) || (has_x && (face_x.x != 0.0 || face_x.z != 1.0));

  if (!in_pml) {
    if (has_y) {
      let d_ez = ez_ro[at(x, y + 1u)] - ez_c;
      hx[id] = hx[id] - params.db * d_ez;
    }
    if (has_x) {
      let d_ez = ez_ro[at(x + 1u, y)] - ez_c;
      hy[id] = hy[id] + params.db * d_ez;
    }
    return;
  }

  var psi = psi_h[id];

  if (has_y) {
    let d_ez = ez_ro[at(x, y + 1u)] - ez_c;
    let next = face_y.y * psi.y + face_y.x * d_ez;
    psi.y = next;
    hx[id] = hx[id] - params.db * (d_ez * face_y.z + next);
  }

  if (has_x) {
    let d_ez = ez_ro[at(x + 1u, y)] - ez_c;
    let next = face_x.y * psi.x + face_x.x * d_ez;
    psi.x = next;
    hy[id] = hy[id] + params.db * (d_ez * face_x.z + next);
  }

  psi_h[id] = psi;
}

fn waveform(src: Source, t: f32) -> f32 {
  if (src.kind == 1u) {
    let x = (t - src.t0) / max(src.tau, 1e-4);
    let g = exp(-x * x);
    if (src.omega == 0.0) {
      return g;
    }
    return g * sin(src.omega * (t - src.t0));
  }
  return sin(src.omega * t + src.phase);
}

fn dist_to_seg(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
  let abx = bx - ax;
  let aby = by - ay;
  let apx = px - ax;
  let apy = py - ay;
  let ab2 = abx * abx + aby * aby;
  var t = 0.0;
  if (ab2 > 1e-6) {
    t = clamp((apx * abx + apy * aby) / ab2, 0.0, 1.0);
  }
  let dx = apx - abx * t;
  let dy = apy - aby * t;
  return sqrt(dx * dx + dy * dy);
}

fn nearest_cell(v: f32) -> i32 {
  return i32(floor(v + 0.5));
}

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn update_e(@builtin(global_invocation_id) gid: vec3u) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) {
    return;
  }
  let id = at(x, y);
  let border = x == 0u || y == 0u || x + 1u == params.width || y + 1u == params.height;
  var value = 0.0;
  if (!border) {
    let word = material[id];
    let kind = word & 0xFFu;
    if (kind != 1u) {
      let coeff = ca_cb(word);
      let node_x = pml_node_x(x);
      let node_y = pml_node_y(y);
      let d_hy = hy_ro[id] - hy_ro[at(x - 1u, y)];
      let d_hx = hx_ro[id] - hx_ro[at(x, y - 1u)];
      var curl: f32;
      if (node_x.x != 0.0 || node_x.z != 1.0 || node_y.x != 0.0 || node_y.z != 1.0) {
        var psi = psi_e[id];
        let psi_x = node_x.y * psi.x + node_x.x * d_hy;
        let psi_y = node_y.y * psi.y + node_y.x * d_hx;
        psi.x = psi_x;
        psi.y = psi_y;
        psi_e[id] = psi;
        curl = (d_hy * node_x.z + psi_x) - (d_hx * node_y.z + psi_y);
      } else {
        curl = d_hy - d_hx;
      }
      value = coeff.x * ez[id] + coeff.y * curl;
      if (params.n_sources > 0u) {
        let fx = f32(x);
        let fy = f32(y);
        let ix = i32(x);
        let iy = i32(y);
        for (var s = 0u; s < params.n_sources; s = s + 1u) {
          let src = sources[s];
          if (src.kind == 2u) {
            if (dist_to_seg(fx, fy, src.x, src.y, src.x2, src.y2) <= ${LINE_HIT}) {
              value = value + src.amp * waveform(src, params.time);
            }
          } else {
            let dx = abs(ix - nearest_cell(src.x));
            let dy = abs(iy - nearest_cell(src.y));
            if (dx <= 1 && dy <= 1) {
              let wx = select(0.25, 0.5, dx == 0);
              let wy = select(0.25, 0.5, dy == 0);
              value = value + (wx * wy) * src.amp * waveform(src, params.time);
            }
          }
        }
      }
    }
  }
  ez[id] = value;
}

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn reverse_h(@builtin(global_invocation_id) gid: vec3u) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) {
    return;
  }
  let id = at(x, y);
  // Sign-flipped curl. ψ is not updated: outside the CPML it is already 0,
  // and inside the absorber the step is not the true inverse.
  if (y + 1u < params.height) {
    let face = pml_face_y(y);
    let d_ez = ez_ro[at(x, y + 1u)] - ez_ro[id];
    hx[id] = hx[id] + params.db * (d_ez * face.z);
  }
  if (x + 1u < params.width) {
    let face = pml_face_x(x);
    let d_ez = ez_ro[at(x + 1u, y)] - ez_ro[id];
    hy[id] = hy[id] - params.db * (d_ez * face.z);
  }
}

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn reverse_e(@builtin(global_invocation_id) gid: vec3u) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) {
    return;
  }
  let id = at(x, y);
  let border = x == 0u || y == 0u || x + 1u == params.width || y + 1u == params.height;
  var value = 0.0;
  if (!border) {
    let word = material[id];
    let kind = word & 0xFFu;
    var current = ez[id];
    if (kind != 1u) {
      if (params.n_sources > 0u) {
        let fx = f32(x);
        let fy = f32(y);
        let ix = i32(x);
        let iy = i32(y);
        for (var s = 0u; s < params.n_sources; s = s + 1u) {
          let src = sources[s];
          if (src.kind == 2u) {
            if (dist_to_seg(fx, fy, src.x, src.y, src.x2, src.y2) <= ${LINE_HIT}) {
              current = current - src.amp * waveform(src, params.time);
            }
          } else {
            let dx = abs(ix - nearest_cell(src.x));
            let dy = abs(iy - nearest_cell(src.y));
            if (dx <= 1 && dy <= 1) {
              let wx = select(0.25, 0.5, dx == 0);
              let wy = select(0.25, 0.5, dy == 0);
              current = current - (wx * wy) * src.amp * waveform(src, params.time);
            }
          }
        }
      }
      let coeff = ca_cb(word);
      let node_x = pml_node_x(x);
      let node_y = pml_node_y(y);
      let d_hy = hy_ro[id] - hy_ro[at(x - 1u, y)];
      let d_hx = hx_ro[id] - hx_ro[at(x, y - 1u)];
      let curl = d_hy * node_x.z - d_hx * node_y.z;
      value = coeff.x * current - coeff.y * curl;
    }
  }
  ez[id] = value;
}
`;

/** Fullscreen colormap. Reads Ez and materials as read-only storage (fragment stage). */
export const renderShader = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  pml_y_offset: u32,
  n_sources: u32,
  dt: f32,
  db: f32,
  time: f32,
  gain: f32,
  view_mode: u32,
  show_mat: u32,
  persist_keep: f32,
  cmap: u32,
  lo: f32,
  hi: f32,
  smooth_radius: f32,
  pad2: u32,
}

@group(0) @binding(0) var<storage, read> params: Params;
@group(0) @binding(1) var<storage, read> ez: array<f32>;
@group(0) @binding(2) var<storage, read> material: array<u32>;
@group(0) @binding(3) var<storage, read> persist: array<f32>;
@group(0) @binding(4) var<storage, read> hx: array<f32>;
@group(0) @binding(5) var<storage, read> hy: array<f32>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VsOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0),
  );
  // uv.y = 0 at the top of the screen, matching pointer y and row 0.
  var uvs = array<vec2f, 3>(
    vec2f(0.0, 1.0),
    vec2f(2.0, 1.0),
    vec2f(0.0, -1.0),
  );
  var out: VsOut;
  out.pos = vec4f(positions[vid], 0.0, 1.0);
  out.uv = uvs[vid];
  return out;
}

fn at(x: u32, y: u32) -> u32 {
  return y * params.width + x;
}

fn sample_ez(x: i32, y: i32) -> f32 {
  let w = i32(params.width);
  let h = i32(params.height);
  let xx = clamp(x, 0, w - 1);
  let yy = clamp(y, 0, h - 1);
  return ez[at(u32(xx), u32(yy))];
}

fn sample_mat(x: i32, y: i32) -> u32 {
  let w = i32(params.width);
  let h = i32(params.height);
  let xx = clamp(x, 0, w - 1);
  let yy = clamp(y, 0, h - 1);
  return material[at(u32(xx), u32(yy))];
}

fn sample_persist(x: i32, y: i32) -> f32 {
  let w = i32(params.width);
  let h = i32(params.height);
  let xx = clamp(x, 0, w - 1);
  let yy = clamp(y, 0, h - 1);
  return persist[at(u32(xx), u32(yy))];
}

fn sample_hx(x: i32, y: i32) -> f32 {
  let w = i32(params.width);
  let h = i32(params.height);
  let xx = clamp(x, 0, w - 1);
  let yy = clamp(y, 0, h - 1);
  return hx[at(u32(xx), u32(yy))];
}

fn sample_hy(x: i32, y: i32) -> f32 {
  let w = i32(params.width);
  let h = i32(params.height);
  let xx = clamp(x, 0, w - 1);
  let yy = clamp(y, 0, h - 1);
  return hy[at(u32(xx), u32(yy))];
}

/**
 * Wall-aware local spatial mean of linear |Ez|² over a disk of given radius.
 * Spokes stop at the first non-air cell so power never bleeds across walls.
 */
fn sample_energy_smooth(x: i32, y: i32, radius: f32) -> f32 {
  let center = sample_persist(x, y);
  if (radius < 0.75) {
    return center;
  }
  let dirs = array<vec2f, 12>(
    vec2f( 1.000000,  0.000000),
    vec2f( 0.866025,  0.500000),
    vec2f( 0.500000,  0.866025),
    vec2f( 0.000000,  1.000000),
    vec2f(-0.500000,  0.866025),
    vec2f(-0.866025,  0.500000),
    vec2f(-1.000000,  0.000000),
    vec2f(-0.866025, -0.500000),
    vec2f(-0.500000, -0.866025),
    vec2f( 0.000000, -1.000000),
    vec2f( 0.500000, -0.866025),
    vec2f( 0.866025, -0.500000),
  );
  let rings = 4;
  let dr = radius / f32(rings);
  let fx = f32(x);
  let fy = f32(y);
  var sum = center * 0.5;
  var wsum = 0.5;
  for (var d = 0; d < 12; d = d + 1) {
    let dir = dirs[d];
    for (var k = 1; k <= 4; k = k + 1) {
      let mid = f32(k) - 0.5;
      let r = mid * dr;
      let sx = i32(round(fx + dir.x * r));
      let sy = i32(round(fy + dir.y * r));
      if ((sample_mat(sx, sy) & 0xFFu) != 0u) {
        break;
      }
      sum = sum + sample_persist(sx, sy) * mid;
      wsum = wsum + mid;
    }
  }
  return sum / wsum;
}

${WGSL_CMAP}

fn wall_rgb(kind: u32) -> vec3f {
  if (kind == 1u) { return vec3f(0.62, 0.64, 0.66); }
  if (kind == 3u) { return vec3f(0.90, 0.88, 0.84); }
  if (kind == 4u) { return vec3f(0.42, 0.40, 0.38); }
  if (kind == 5u) { return vec3f(0.73, 0.79, 0.83); }
  if (kind == 6u) { return vec3f(0.67, 0.52, 0.38); }
  return vec3f(0.78, 0.82, 0.86);
}

fn is_edge(x: i32, y: i32, kind: u32) -> f32 {
  if ((sample_mat(x - 1, y) & 0xFFu) != kind) { return 1.0; }
  if ((sample_mat(x + 1, y) & 0xFFu) != kind) { return 1.0; }
  if ((sample_mat(x, y - 1) & 0xFFu) != kind) { return 1.0; }
  if ((sample_mat(x, y + 1) & 0xFFu) != kind) { return 1.0; }
  return 0.0;
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4f {
  let w = i32(params.width);
  let h = i32(params.height);
  let uv = clamp(in.uv, vec2f(0.0), vec2f(0.9999));
  let x = i32(uv.x * f32(w));
  let y = i32(uv.y * f32(h));
  let e = sample_ez(x, y);
  let word = sample_mat(x, y);
  let kind = word & 0xFFu;
  let trail = sample_persist(x, y);

  var color: vec3f;
  if (params.view_mode == 1u) {
    // Time-averaged |Ez|² (locally averaged in linear power when smooth_radius > 0) in dB.
    let avg = select(trail, sample_energy_smooth(x, y, params.smooth_radius), params.smooth_radius >= 0.75 && kind == 0u);
    let db = log(max(avg, 1e-20)) * 4.342944819;
    let span = max(params.hi - params.lo, 1e-3);
    let t = clamp((db - params.lo) / span, 0.0, 1.0);
    if (params.cmap == 1u) {
      color = cmap_turbo(t);
    } else {
      color = cmap_inferno(t);
    }
  } else if (params.view_mode == 2u) {
    // Instantaneous |H| = sqrt(Hx² + Hy²) centered on the Ez node.
    let hxc = 0.5 * (sample_hx(x, y) + sample_hx(x, y - 1));
    let hyc = 0.5 * (sample_hy(x, y) + sample_hy(x - 1, y));
    let hmag = sqrt(hxc * hxc + hyc * hyc);
    let t = pow(clamp(hmag / max(params.hi, 1e-4), 0.0, 1.0), 0.75);
    color = select(cmap_inferno(t), cmap_turbo(t), params.cmap == 1u);
  } else if (params.view_mode == 3u) {
    // Instantaneous Poynting flux magnitude |S| = |E × H| = |Ez|·|H|.
    let hxc = 0.5 * (sample_hx(x, y) + sample_hx(x, y - 1));
    let hyc = 0.5 * (sample_hy(x, y) + sample_hy(x - 1, y));
    let hmag = sqrt(hxc * hxc + hyc * hyc);
    let smag = abs(e) * hmag;
    let t = pow(clamp(sqrt(smag) / max(params.hi, 1e-4), 0.0, 1.0), 0.78);
    color = select(cmap_inferno(t), cmap_turbo(t), params.cmap == 1u);
  } else {
    let t = clamp(0.5 + 0.5 * e / max(params.hi, 1e-4), 0.0, 1.0);
    color = cmap_coolwarm(t);
  }

  if (params.show_mat != 0u && kind != 0u) {
    let base = wall_rgb(kind);
    let edge = is_edge(x, y, kind);
    color = mix(base, base * 0.42 + vec3f(0.07), edge);
  }
  return vec4f(color, 1.0);
}
`;

/** Exponential moving average of Ez². The heatmap and the phosphor trail both read this. */
export const persistShader = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  pml_y_offset: u32,
  n_sources: u32,
  dt: f32,
  db: f32,
  time: f32,
  gain: f32,
  view_mode: u32,
  show_mat: u32,
  persist_keep: f32,
  pad1: u32,
}
@group(0) @binding(0) var<storage, read> params: Params;
@group(0) @binding(1) var<storage, read> ez: array<f32>;
@group(0) @binding(2) var<storage, read_write> persist: array<f32>;

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn update_persist(@builtin(global_invocation_id) gid: vec3u) {
  let x = gid.x;
  let y = gid.y;
  if (x >= params.width || y >= params.height) { return; }
  let id = y * params.width + x;
  let e = ez[id];
  let keep = clamp(params.persist_keep, 0.0, 0.999);
  persist[id] = keep * persist[id] + (1.0 - keep) * e * e;
}
`;
