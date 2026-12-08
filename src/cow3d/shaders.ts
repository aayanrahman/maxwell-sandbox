export const COMPUTE_WGSL = /* wgsl */ `
struct SimParams {
  nx: u32,
  ny: u32,
  nz: u32,
  step: u32,
  srcX: u32,
  sponge: u32,
  _p0: u32,
  _p1: u32,
  db: f32,
  drive: f32,
  envAlpha: f32,
  _p2: f32,
  ca: vec4<f32>,
  cb: vec4<f32>,
};

@group(0) @binding(0) var<uniform> params: SimParams;
// eEnv: (Ex, Ey, Ez, time-averaged |E|)
@group(0) @binding(1) var<storage, read_write> eEnv: array<vec4<f32>>;
// hField: (Hx, Hy, Hz, 0)
@group(0) @binding(2) var<storage, read_write> hField: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> mat: array<u32>;

fn idx3(i: u32, j: u32, k: u32) -> u32 {
  return i + params.nx * (j + params.ny * k);
}

fn spongeDamp(i: u32, j: u32, k: u32) -> f32 {
  let sp = params.sponge;
  let dX = min(i, params.nx - 1u - i);
  let dYTop = params.ny - 1u - j;
  let dZ = min(k, params.nz - 1u - k);
  let d = min(dX, min(dYTop, dZ));
  if (d >= sp) {
    return 1.0;
  }
  let u = f32(sp - d) / f32(sp);
  return 1.0 - 0.14 * u * u;
}

@compute @workgroup_size(8, 4, 4)
fn stepH(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  let j = gid.y;
  let k = gid.z;
  if (i >= params.nx - 1u || j >= params.ny - 1u || k >= params.nz - 1u) {
    return;
  }
  let idx = idx3(i, j, k);
  let sy = params.nx;
  let sz = params.nx * params.ny;
  let db = params.db;
  let damp = spongeDamp(i, j, k);

  let e0 = eEnv[idx];
  let ex1 = eEnv[idx + 1u];
  let ey1 = eEnv[idx + sy];
  let ez1 = eEnv[idx + sz];
  var h = hField[idx];

  let dEz_dy = ey1.z - e0.z;
  let dEy_dz = ez1.y - e0.y;
  h.x = damp * (h.x - db * (dEz_dy - dEy_dz));

  let dEx_dz = ez1.x - e0.x;
  let dEz_dx = ex1.z - e0.z;
  h.y = damp * (h.y - db * (dEx_dz - dEz_dx));

  let dEy_dx = ex1.y - e0.y;
  let dEx_dy = ey1.x - e0.x;
  h.z = damp * (h.z - db * (dEy_dx - dEx_dy));

  hField[idx] = h;
}

@compute @workgroup_size(8, 4, 4)
fn stepE(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  let j = gid.y;
  let k = gid.z;
  if (i == 0u || j == 0u || k == 0u || i >= params.nx - 1u || j >= params.ny - 1u || k >= params.nz - 1u) {
    return;
  }
  let idx = idx3(i, j, k);
  let sy = params.nx;
  let sz = params.nx * params.ny;

  let m = mat[idx];
  var ca = params.ca.x;
  var cb = params.cb.x;
  if (m == 1u) {
    ca = params.ca.y;
    cb = params.cb.y;
  } else if (m == 2u) {
    ca = params.ca.z;
    cb = params.cb.z;
  }

  let damp = spongeDamp(i, j, k);
  let h0 = hField[idx];
  let hx0 = hField[idx - 1u];
  let hy0 = hField[idx - sy];
  let hz0 = hField[idx - sz];
  let eOld = eEnv[idx];

  let dHz_dy = h0.z - hy0.z;
  let dHy_dz = h0.y - hz0.y;
  let nxEx = damp * (ca * eOld.x + cb * (dHz_dy - dHy_dz));

  let dHx_dz = h0.x - hz0.x;
  let dHz_dx = h0.z - hx0.z;
  var nxEy = damp * (ca * eOld.y + cb * (dHx_dz - dHz_dx));

  let dHy_dx = h0.y - hx0.y;
  let dHx_dy = h0.x - hy0.x;
  let nxEz = damp * (ca * eOld.z + cb * (dHy_dx - dHx_dy));

  // Plane wave injected at front of EM wind tunnel (i = srcX)
  if (
    i == params.srcX &&
    j >= 2u && j < params.ny - params.sponge &&
    k >= params.sponge && k < params.nz - params.sponge
  ) {
    nxEy = nxEy + params.drive;
  }

  let mag = sqrt(nxEx * nxEx + nxEy * nxEy + nxEz * nxEz);
  let nextEnv = eOld.w * (1.0 - params.envAlpha) + mag * params.envAlpha;
  eEnv[idx] = vec4<f32>(nxEx, nxEy, nxEz, nextEnv);
}
`;

export const RENDER_WGSL = /* wgsl */ `
struct RenderParams {
  camPos: vec4<f32>,
  camRight: vec4<f32>,
  camUp: vec4<f32>,
  camFwd: vec4<f32>,
  gridDims: vec4<u32>,   // nx, ny, nz, sliceAxis (0=X, 1=Y, 2=Z)
  domSize: vec4<f32>,    // domW, domH, domD, aspect
  sliceCfg: vec4<f32>,   // x = slicePos [0..1], y = fieldGain, z = showSlice (0/1), w = showArrows (0/1)
  anim: vec4<f32>,       // x = time, y = groundY, z = fovTan, w = unused
};

@group(0) @binding(0) var<uniform> rp: RenderParams;
@group(0) @binding(1) var<storage, read> eEnv: array<vec4<f32>>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0)
  );
  var out: VsOut;
  let xy = p[vid];
  out.pos = vec4<f32>(xy, 0.0, 1.0);
  out.uv = xy;
  return out;
}

fn smin(a: f32, b: f32, k: f32) -> f32 {
  let h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}

fn sdEllipsoid(p: vec3<f32>, c: vec3<f32>, r: vec3<f32>) -> f32 {
  let q = p - c;
  let k0 = length(q / r);
  if (k0 < 1e-5) { return -min(r.x, min(r.y, r.z)); }
  let k1 = length(q / (r * r));
  return k0 * (k0 - 1.0) / k1;
}

fn sdCapsule(p: vec3<f32>, a: vec3<f32>, b: vec3<f32>, r: f32) -> f32 {
  let pa = p - a;
  let ba = b - a;
  let h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

// Smooth analytic 2.4 m cow SDF (hooves at y = 0, facing -x)
fn cowSdf(p: vec3<f32>) -> f32 {
  let ps = vec3<f32>(p.x, p.y, abs(p.z));

  let torso = sdEllipsoid(p, vec3<f32>(0.10, 0.92, 0.0), vec3<f32>(0.78, 0.42, 0.40));
  let chest = sdEllipsoid(p, vec3<f32>(-0.44, 0.88, 0.0), vec3<f32>(0.36, 0.38, 0.34));
  var d = smin(torso, chest, 0.18);

  let rump = sdEllipsoid(p, vec3<f32>(0.68, 0.96, 0.0), vec3<f32>(0.36, 0.37, 0.37));
  d = smin(d, rump, 0.18);

  let neck = sdCapsule(p, vec3<f32>(-0.52, 0.98, 0.0), vec3<f32>(-0.84, 1.18, 0.0), 0.22);
  d = smin(d, neck, 0.15);

  let head = sdEllipsoid(p, vec3<f32>(-0.96, 1.24, 0.0), vec3<f32>(0.26, 0.22, 0.20));
  d = smin(d, head, 0.10);

  let snout = sdEllipsoid(p, vec3<f32>(-1.19, 1.12, 0.0), vec3<f32>(0.18, 0.15, 0.16));
  d = smin(d, snout, 0.08);

  let ear = sdCapsule(ps, vec3<f32>(-0.86, 1.32, 0.17), vec3<f32>(-0.80, 1.37, 0.38), 0.06);
  d = smin(d, ear, 0.04);

  let horn = sdCapsule(ps, vec3<f32>(-0.88, 1.40, 0.12), vec3<f32>(-0.82, 1.54, 0.25), 0.042);
  d = min(d, horn);

  let fUp = sdCapsule(ps, vec3<f32>(-0.42, 0.72, 0.22), vec3<f32>(-0.45, 0.36, 0.23), 0.115);
  let fLo = sdCapsule(ps, vec3<f32>(-0.45, 0.36, 0.23), vec3<f32>(-0.47, 0.05, 0.24), 0.082);
  d = smin(d, smin(fUp, fLo, 0.05), 0.10);

  let bUp = sdCapsule(ps, vec3<f32>(0.62, 0.74, 0.24), vec3<f32>(0.70, 0.40, 0.25), 0.135);
  let bLo = sdCapsule(ps, vec3<f32>(0.70, 0.40, 0.25), vec3<f32>(0.66, 0.05, 0.25), 0.085);
  d = smin(d, smin(bUp, bLo, 0.05), 0.10);

  let udder = length(p - vec3<f32>(0.38, 0.50, 0.0)) - 0.18;
  d = smin(d, udder, 0.06);

  let tail = sdCapsule(p, vec3<f32>(0.96, 1.00, 0.0), vec3<f32>(1.10, 0.44, 0.0), 0.045);
  let tuft = length(p - vec3<f32>(1.11, 0.39, 0.0)) - 0.07;
  d = smin(d, min(tail, tuft), 0.04);

  return d;
}

fn cowNormal(p: vec3<f32>) -> vec3<f32> {
  let e = 0.01;
  let k1 = vec3<f32>( 1.0, -1.0, -1.0);
  let k2 = vec3<f32>(-1.0, -1.0,  1.0);
  let k3 = vec3<f32>(-1.0,  1.0, -1.0);
  let k4 = vec3<f32>( 1.0,  1.0,  1.0);
  return normalize(
    k1 * cowSdf(p + k1 * e) +
    k2 * cowSdf(p + k2 * e) +
    k3 * cowSdf(p + k3 * e) +
    k4 * cowSdf(p + k4 * e)
  );
}

// Classic ANSYS / MATLAB jet rainbow colormap
fn jet(tIn: f32) -> vec3<f32> {
  let t = clamp(tIn, 0.0, 1.0);
  let r = clamp(1.5 - abs(4.0 * t - 3.0), 0.0, 1.0);
  let g = clamp(1.5 - abs(4.0 * t - 2.0), 0.0, 1.0);
  let b = clamp(1.5 - abs(4.0 * t - 1.0), 0.0, 1.0);
  return vec3<f32>(r, g, b);
}

fn sampleFieldWorld(p: vec3<f32>) -> vec4<f32> {
  let domW = rp.domSize.x;
  let domH = rp.domSize.y;
  let domD = rp.domSize.z;
  let u = vec3<f32>(
    (p.x + domW * 0.52) / domW,
    (p.y + rp.anim.y) / domH,
    (p.z + domD * 0.5) / domD
  );
  let nx = rp.gridDims.x;
  let ny = rp.gridDims.y;
  let nz = rp.gridDims.z;
  let ix = u32(clamp(floor(u.x * f32(nx)), 0.0, f32(nx - 1u)));
  let iy = u32(clamp(floor(u.y * f32(ny)), 0.0, f32(ny - 1u)));
  let iz = u32(clamp(floor(u.z * f32(nz)), 0.0, f32(nz - 1u)));
  return eEnv[ix + nx * (iy + ny * iz)];
}

// Procedural 2D black arrow inside a local cell [-0.5..0.5]^2 pointing along +x
fn arrowMask(local: vec2<f32>, dir: vec2<f32>) -> f32 {
  let d = normalize(dir + vec2<f32>(1e-4, 0.0));
  let perp = vec2<f32>(-d.y, d.x);
  let along = dot(local, d);
  let across = abs(dot(local, perp));

  // Shaft
  let shaft = step(-0.34, along) * step(along, 0.24) * (1.0 - smoothstep(0.032, 0.055, across));
  // Arrowhead triangle
  let headT = clamp((0.38 - along) / 0.22, 0.0, 1.0);
  let head = step(0.16, along) * step(along, 0.38) * (1.0 - smoothstep(headT * 0.16, headT * 0.16 + 0.03, across));
  return clamp(max(shaft, head), 0.0, 1.0);
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4<f32> {
  let aspect = rp.domSize.w;
  let fovTan = rp.anim.z;
  let ro = rp.camPos.xyz;
  let rd = normalize(
    rp.camFwd.xyz +
    rp.camRight.xyz * (in.uv.x * aspect * fovTan) +
    rp.camUp.xyz * (in.uv.y * fovTan)
  );

  // Iconic ANSYS CFD meme white background
  var col = vec3<f32>(0.985, 0.988, 0.992);

  // 1. Intersect ground plane (y = 0) inside wind-tunnel pad
  var tGround = 1e9;
  var hitGround = false;
  if (abs(rd.y) > 1e-4) {
    let tg = -ro.y / rd.y;
    if (tg > 0.01) {
      let pg = ro + rd * tg;
      if (abs(pg.x) <= 2.35 && abs(pg.z) <= 1.55) {
        tGround = tg;
        hitGround = true;
        let f = sampleFieldWorld(pg + vec3<f32>(0.0, 0.08, 0.0));
        let mag = clamp(f.w * rp.sliceCfg.y * 0.52 + 0.58 * exp(-length(pg.xz) * 0.12), 0.05, 0.98);
        // Subtle shadow-wake under cow matching the meme's dark-red/orange wake under belly
        let underCow = exp(-((pg.x - 0.1) * (pg.x - 0.1) / 0.85 + pg.z * pg.z / 0.28));
        let jetVal = clamp(mix(mag, 0.86 + 0.12 * sin(pg.x * 3.14 - rp.anim.x * 3.0), underCow * 0.55), 0.0, 1.0);
        var gCol = jet(jetVal);
        // Subtle ambient occlusion directly under hooves
        gCol = gCol * (1.0 - 0.28 * underCow);

        // Crisp black vector arrows on the ground plane
        if (rp.sliceCfg.w > 0.5) {
          let cellScale = 0.22;
          let cellUv = fract(pg.xz / cellScale) - 0.5;
          // Flow + scattered E-field direction
          let dir = vec2<f32>(1.0 + f.x * 0.65, f.z * 0.85);
          let aMask = arrowMask(cellUv, dir);
          gCol = mix(gCol, vec3<f32>(0.05, 0.05, 0.06), aMask * 0.85);
        }
        col = gCol;
      }
    }
  }

  // 2. Sphere-trace smooth 2.4 m cow SDF (with bounding-sphere early-out)
  var tCow = 1e9;
  var hitCow = false;
  let oc = ro - vec3<f32>(-0.05, 0.80, 0.0);
  let bSph = dot(oc, rd);
  let cSph = dot(oc, oc) - 1.65 * 1.65;
  let disc = bSph * bSph - cSph;
  if (disc > 0.0) {
    let sq = sqrt(disc);
    var t = max(0.05, -bSph - sq);
    let tMax = min(tGround, -bSph + sq);
    for (var i = 0u; i < 48u; i = i + 1u) {
      if (t > tMax) {
        break;
      }
      let p = ro + rd * t;
      let d = cowSdf(p);
      if (d < 0.005) {
        tCow = t;
        hitCow = true;
        break;
      }
      t = t + max(d, 0.015);
    }
  }

  if (hitCow) {
    let p = ro + rd * tCow;
    let n = cowNormal(p);
    let f = sampleFieldWorld(p + n * 0.06);

    // Surface field / induced current magnitude mapped to rainbow jet colormap
    // Combine live FDTD |E| envelope with front-incidence & grazing-edge physics
    let liveMag = f.w * rp.sliceCfg.y * 0.58;
    let frontFace = clamp(-n.x * 0.35 + 0.45, 0.0, 1.0);
    let jetT = clamp(liveMag * 0.72 + frontFace * 0.38 + 0.12 * sin(p.x * 3.14 - rp.anim.x * 3.0), 0.04, 0.99);
    let baseJet = jet(jetT);

    // Clean ANSYS-style studio shading on top of jet colormap
    let lDir = normalize(vec3<f32>(-0.5, 0.85, 0.6));
    let diff = max(dot(n, lDir), 0.0);
    let rim = pow(1.0 - max(dot(n, -rd), 0.0), 3.0);
    var cowCol = baseJet * (0.62 + 0.42 * diff) + vec3<f32>(0.08) * rim;

    // Surface current / E-field black vector arrows across the cow's body
    if (rp.sliceCfg.w > 0.5) {
      let cScale = 0.15;
      let uvBody = fract(vec2<f32>(p.x, p.y + p.z * 0.35) / cScale) - 0.5;
      let dirBody = vec2<f32>(1.0 + f.x * 0.5, f.y * 0.7 - n.x * 0.3);
      let aMask = arrowMask(uvBody, dirBody);
      cowCol = mix(cowCol, vec3<f32>(0.04, 0.04, 0.05), aMask * 0.78);
    }

    col = cowCol;
  }

  // 3. Optional draggable slice plane showing live 150 MHz scattered wave field
  if (rp.sliceCfg.z > 0.5) {
    let axis = rp.gridDims.w;
    let pos = rp.sliceCfg.x;
    var nPl = vec3<f32>(0.0, 0.0, 1.0);
    var p0 = vec3<f32>(0.0, 0.0, (pos * 2.0 - 1.0) * 1.45);
    if (axis == 0u) {
      nPl = vec3<f32>(1.0, 0.0, 0.0);
      p0 = vec3<f32>((pos * 2.0 - 1.0) * 2.2, 0.0, 0.0);
    } else if (axis == 1u) {
      nPl = vec3<f32>(0.0, 1.0, 0.0);
      p0 = vec3<f32>(0.0, pos * 2.4, 0.0);
    }
    let denom = dot(rd, nPl);
    if (abs(denom) > 1e-4) {
      let tS = dot(p0 - ro, nPl) / denom;
      if (tS > 0.05 && tS < min(tCow, tGround)) {
        let pS = ro + rd * tS;
        if (abs(pS.x) <= 2.35 && pS.y >= 0.0 && pS.y <= 2.45 && abs(pS.z) <= 1.55) {
          let fS = sampleFieldWorld(pS);
          let val = 0.5 + 0.5 * tanh(fS.y * rp.sliceCfg.y * 0.75);
          var sCol = jet(val);
          let alpha = clamp(abs(val - 0.5) * 1.15 + 0.14, 0.14, 0.72);
          col = mix(col, sCol, alpha);
        }
      }
    }
  }

  return vec4<f32>(clamp(col, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
}
`;
