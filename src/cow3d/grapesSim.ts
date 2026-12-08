/**
 * Microwave-oven grapes scene (Khattak, Bianucci & Slepkov, PNAS 116 (10)
 * 4000-4005, 2019: "Linking plasma formation in grapes to microwave resonances
 * of aqueous dimers").
 *
 * Physics & dielectric constants at 2.45 GHz (lambda_0 = 122.36 mm):
 * - Aqueous grape interior (~80% water, ~20-25 C):
 *     eps_r = 78.0, sigma = 1.35 S/m (Kaatze 1989; Khattak et al. PNAS 2019:
 *     n ~ 8.8-9.0, tan(delta) ~ 0.12).
 * - Inside a 2.4 cm grape (R = 1.2 cm), lambda_grape = lambda_0 / sqrt(78)
 *   = 1.38 cm, placing the dimer right at its Mie morphological resonance and
 *   concentrating the electric field into a plasma-igniting hot spot at the
 *   contact point between the two grapes.
 * - Cavity: ~28.8 cm x 19.2 cm x 28.8 cm PEC metal walls with a 2.45 GHz
 *   WR-340 waveguide feed on the upper side wall and a Pyrex turntable plate
 *   (eps_r = 4.8, sigma = 0.005 S/m).
 */

import { C0, COURANT_3D, EPS0, MU0, type GridSpec } from './constants';
import type { CameraState } from './webgpuSim';

export const GRAPE_FREQ_HZ = 2.45e9;
export const GRAPE_OMEGA = 2 * Math.PI * GRAPE_FREQ_HZ;
export const GRAPE_RADIUS_M = 0.012; // 1.2 cm radius (2.4 cm diameter grape)
export const GRAPE_SEP_M = 0.0242; // center-to-center ~2.42 cm (touching / ~0.2 mm contact bridge)

export const GMAT_AIR = 0;
export const GMAT_GRAPE = 1;
export const GMAT_GLASS = 2;

export const GRAPE_MATERIALS: Record<number, { epsR: number; sigma: number }> = {
  [GMAT_AIR]: { epsR: 1.0, sigma: 0.002 },
  // Khattak et al., PNAS 2019 / Kaatze 1989 water/grape dielectric at 2.45 GHz
  [GMAT_GRAPE]: { epsR: 78.0, sigma: 1.35 },
  // Pyrex glass turntable plate
  [GMAT_GLASS]: { epsR: 4.8, sigma: 0.005 },
};

export function makeGrapeGridSpec(nx = 144, ny = 96, nz = 144, dx = 0.002): GridSpec {
  const dt = (COURANT_3D * dx) / C0;
  return { nx, ny, nz, dx, dt };
}

export interface GrapeVoxelScene {
  material: Uint8Array;
  grapeCellCount: number;
  contactIdx: number;
  leftCenter: [number, number, number];
  rightCenter: [number, number, number];
}

export function voxelizeGrapesScene(spec: GridSpec): GrapeVoxelScene {
  const { nx, ny, nz, dx } = spec;
  const material = new Uint8Array(nx * ny * nz);

  const domW = nx * dx;
  const domD = nz * dx;
  const cx = domW * 0.5;
  const cz = domD * 0.5;
  const plateBottom = 0.010;
  const plateTop = 0.016;
  const plateR = Math.min(domW, domD) * 0.36;

  // Two 2.4 cm grapes resting on the turntable, touching along x at the center
  const gy = plateTop + GRAPE_RADIUS_M;
  const halfSep = GRAPE_SEP_M * 0.5;
  const leftX = cx - halfSep;
  const rightX = cx + halfSep;

  let grapeCellCount = 0;
  for (let k = 1; k < nz - 1; k++) {
    const wz = (k + 0.5) * dx;
    const dz = wz - cz;
    for (let j = 1; j < ny - 1; j++) {
      const wy = (j + 0.5) * dx;
      const dy = wy - gy;
      for (let i = 1; i < nx - 1; i++) {
        const wx = (i + 0.5) * dx;
        const idx = i + nx * (j + ny * k);

        const dL = Math.hypot(wx - leftX, dy, dz);
        const dR = Math.hypot(wx - rightX, dy, dz);
        if (dL <= GRAPE_RADIUS_M || dR <= GRAPE_RADIUS_M) {
          material[idx] = GMAT_GRAPE;
          grapeCellCount++;
          continue;
        }
        if (wy >= plateBottom && wy <= plateTop && (wx - cx) * (wx - cx) + dz * dz <= plateR * plateR) {
          material[idx] = GMAT_GLASS;
          continue;
        }
        material[idx] = GMAT_AIR;
      }
    }
  }

  const ci = Math.min(nx - 2, Math.max(1, Math.floor(cx / dx)));
  const cj = Math.min(ny - 2, Math.max(1, Math.floor(gy / dx)));
  const ck = Math.min(nz - 2, Math.max(1, Math.floor(cz / dx)));
  const contactIdx = ci + nx * (cj + ny * ck);

  return {
    material,
    grapeCellCount,
    contactIdx,
    leftCenter: [leftX, gy, cz],
    rightCenter: [rightX, gy, cz],
  };
}

export class CpuGrapesFdtd {
  readonly spec: GridSpec;
  readonly scene: GrapeVoxelScene;
  readonly ex: Float32Array;
  readonly ey: Float32Array;
  readonly ez: Float32Array;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly hz: Float32Array;
  readonly eMag: Float32Array;

  private readonly ca: Float32Array;
  private readonly cb: Float32Array;
  private readonly db: number;
  stepCount = 0;

  constructor(spec: GridSpec) {
    this.spec = spec;
    this.scene = voxelizeGrapesScene(spec);
    const n = spec.nx * spec.ny * spec.nz;
    this.ex = new Float32Array(n);
    this.ey = new Float32Array(n);
    this.ez = new Float32Array(n);
    this.hx = new Float32Array(n);
    this.hy = new Float32Array(n);
    this.hz = new Float32Array(n);
    this.eMag = new Float32Array(n);

    this.ca = new Float32Array(4);
    this.cb = new Float32Array(4);
    for (let m = 0; m < 3; m++) {
      const props = GRAPE_MATERIALS[m];
      const eps = EPS0 * props.epsR;
      const half = (0.5 * props.sigma * spec.dt) / eps;
      this.ca[m] = (1 - half) / (1 + half);
      this.cb[m] = (spec.dt / (eps * spec.dx)) / (1 + half);
    }
    this.db = spec.dt / (MU0 * spec.dx);
  }

  reset(): void {
    this.ex.fill(0);
    this.ey.fill(0);
    this.ez.fill(0);
    this.hx.fill(0);
    this.hy.fill(0);
    this.hz.fill(0);
    this.eMag.fill(0);
    this.stepCount = 0;
  }

  step(count = 1): void {
    const { nx, ny, nz, dt } = this.spec;
    const sy = nx;
    const sz = nx * ny;
    const { ex, ey, ez, hx, hy, hz, eMag, ca, cb, db } = this;
    const mat = this.scene.material;
    const tau = 1.5 / GRAPE_FREQ_HZ;
    const alpha = 0.025;

    // Upper side-wall WR-340 waveguide feed (i = 2, safely inside PEC)
    const feedIx = 2;
    const y0 = Math.max(2, Math.floor(ny * 0.55));
    const y1 = Math.min(ny - 3, Math.floor(ny * 0.78));
    const z0 = Math.max(2, Math.floor(nz * 0.30));
    const z1 = Math.min(nz - 3, Math.floor(nz * 0.70));

    for (let s = 0; s < count; s++) {
      for (let k = 0; k < nz - 1; k++) {
        const kOff = k * sz;
        for (let j = 0; j < ny - 1; j++) {
          const jkOff = kOff + j * sy;
          for (let i = 0; i < nx - 1; i++) {
            const idx = jkOff + i;
            hx[idx] -= db * ((ez[idx + sy] - ez[idx]) - (ey[idx + sz] - ey[idx]));
            hy[idx] -= db * ((ex[idx + sz] - ex[idx]) - (ez[idx + 1] - ez[idx]));
            hz[idx] -= db * ((ey[idx + 1] - ey[idx]) - (ex[idx + sy] - ex[idx]));
          }
        }
      }

      for (let k = 1; k < nz - 1; k++) {
        const kOff = k * sz;
        for (let j = 1; j < ny - 1; j++) {
          const jkOff = kOff + j * sy;
          for (let i = 1; i < nx - 1; i++) {
            const idx = jkOff + i;
            const m = mat[idx];
            const cA = ca[m];
            const cB = cb[m];
            const nxEx = cA * ex[idx] + cB * ((hz[idx] - hz[idx - sy]) - (hy[idx] - hy[idx - sz]));
            const nxEy = cA * ey[idx] + cB * ((hx[idx] - hx[idx - sz]) - (hz[idx] - hz[idx - 1]));
            const nxEz = cA * ez[idx] + cB * ((hy[idx] - hy[idx - 1]) - (hx[idx] - hx[idx - sy]));
            ex[idx] = nxEx;
            ey[idx] = nxEy;
            ez[idx] = nxEz;
            const mag = Math.sqrt(nxEx * nxEx + nxEy * nxEy + nxEz * nxEz);
            eMag[idx] = eMag[idx] * (1 - alpha) + mag * alpha;
          }
        }
      }

      // Excite x-polarized + y-polarized cavity modes so dimer axis is strongly driven
      const t = (this.stepCount + 0.5) * dt;
      const ramp = 1 - Math.exp(-((t / tau) * (t / tau)));
      const drive = 3.5 * ramp * Math.sin(GRAPE_OMEGA * t);
      const zSpan = z1 - z0 + 1;
      for (let k = z0; k <= z1; k++) {
        const prof = Math.sin((Math.PI * (k - z0 + 0.5)) / zSpan);
        const add = drive * prof;
        const kOff = k * sz;
        for (let j = y0; j <= y1; j++) {
          ey[kOff + j * sy + feedIx] += add;
          ez[kOff + j * sy + feedIx] += add * 0.45;
        }
      }

      this.stepCount++;
    }
  }

  metrics(): { totalE2: number; maxE: number; contactEMag: number; airMeanEMag: number; finite: boolean } {
    const { ex, ey, ez, eMag } = this;
    const mat = this.scene.material;
    let totalE2 = 0;
    let maxE2 = 0;
    let airSum = 0;
    let airCount = 0;
    let finite = true;
    for (let i = 0; i < ex.length; i++) {
      const e2 = ex[i] * ex[i] + ey[i] * ey[i] + ez[i] * ez[i];
      if (!Number.isFinite(e2)) {
        finite = false;
        break;
      }
      totalE2 += e2;
      if (e2 > maxE2) maxE2 = e2;
      if (mat[i] === GMAT_AIR) {
        airSum += eMag[i];
        airCount++;
      }
    }
    return {
      totalE2,
      maxE: Math.sqrt(maxE2),
      contactEMag: eMag[this.scene.contactIdx],
      airMeanEMag: airCount > 0 ? airSum / airCount : 0,
      finite,
    };
  }
}

const VS_GL2 = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = p;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const FS_GRAPES_GL2 = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;

uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform float uAspect;
uniform float uFovTan;
uniform float uTime;
uniform float uRunning;
uniform float uHeat;
uniform float uSlicePos;
uniform float uShowSlice;
uniform sampler2D uFieldTex;

vec3 inferno(float tIn) {
  float t = clamp(tIn, 0.0, 1.0);
  vec3 c0 = vec3(0.05, 0.02, 0.14);
  vec3 c1 = vec3(0.45, 0.06, 0.42);
  vec3 c2 = vec3(0.88, 0.28, 0.14);
  vec3 c3 = vec3(0.99, 0.74, 0.22);
  vec3 c4 = vec3(0.96, 0.98, 1.00);
  if (t < 0.25) return mix(c0, c1, t * 4.0);
  if (t < 0.50) return mix(c1, c2, (t - 0.25) * 4.0);
  if (t < 0.75) return mix(c2, c3, (t - 0.50) * 4.0);
  return mix(c3, c4, (t - 0.75) * 4.0);
}

vec2 intersectSphere(vec3 ro, vec3 rd, vec3 c, float r) {
  vec3 oc = ro - c;
  float b = dot(oc, rd);
  float h = b * b - (dot(oc, oc) - r * r);
  if (h < 0.0) return vec2(1e9, -1.0);
  h = sqrt(h);
  return vec2(-b - h, -b + h);
}

vec2 intersectBox(vec3 ro, vec3 rd, vec3 bMin, vec3 bMax) {
  vec3 inv = 1.0 / rd;
  vec3 t0 = (bMin - ro) * inv;
  vec3 t1 = (bMax - ro) * inv;
  vec3 tmin = min(t0, t1);
  vec3 tmax = max(t0, t1);
  return vec2(max(max(tmin.x, tmin.y), tmin.z), min(min(tmax.x, tmax.y), tmax.z));
}

void main() {
  vec3 ro = uCamPos;
  vec3 rd = normalize(uCamFwd + uCamRight * (vUv.x * uAspect * uFovTan) + uCamUp * (vUv.y * uFovTan));

  // Dark microwave interior backdrop
  vec3 col = vec3(0.06, 0.07, 0.09);

  // Cavity box: 30 x 20 x 30 cm centered at (0, 0.08, 0)
  vec3 bMin = vec3(-0.15, -0.02, -0.15);
  vec3 bMax = vec3( 0.15,  0.18,  0.15);
  vec2 boxHit = intersectBox(ro, rd, bMin, bMax);
  if (boxHit.x < boxHit.y && boxHit.y > 0.0) {
    vec3 pFar = ro + rd * boxHit.y;
    vec3 u = (pFar - bMin) / (bMax - bMin);
    vec3 wall = vec3(0.11, 0.12, 0.15);
    float gx = abs(fract(u.x * 12.0) - 0.5);
    float gy = abs(fract(u.y * 8.0) - 0.5);
    float gz = abs(fract(u.z * 12.0) - 0.5);
    float grid = smoothstep(0.46, 0.49, max(max(gx, gy), gz));
    wall = mix(wall, vec3(0.17, 0.19, 0.23), grid * 0.4);
    // Glowing amber waveguide port on upper-left wall (x = 0)
    if (u.x < 0.015 && u.y > 0.54 && u.y < 0.78 && u.z > 0.30 && u.z < 0.70) {
      float pulse = 0.65 + 0.35 * sin(uTime * 10.0);
      wall = mix(vec3(0.32, 0.18, 0.08), vec3(1.0, 0.62, 0.18), uRunning > 0.5 ? pulse : 0.25);
    }
    col = wall;
  }

  // Glass turntable plate at y = 0
  float tPlate = 1e9;
  if (abs(rd.y) > 1e-4) {
    float tp = -ro.y / rd.y;
    if (tp > 0.01) {
      vec3 pp = ro + rd * tp;
      float r = length(pp.xz);
      if (r <= 0.105) {
        tPlate = tp;
        float rim = smoothstep(0.092, 0.105, r);
        vec3 glass = mix(vec3(0.15, 0.21, 0.25), vec3(0.35, 0.48, 0.56), rim);
        // Subtle glow reflected on glass under the contact plasma
        float glow = exp(-dot(pp.xz, pp.xz) * 900.0) * uHeat;
        glass += vec3(0.55, 0.75, 1.0) * glow * 0.75;
        col = mix(col, glass, 0.65);
      }
    }
  }

  // Two touching 2.4 cm grape spheres (radius 1.2 cm, centers at +/-1.21 cm along x)
  vec3 cL = vec3(-0.0122, 0.012, 0.0);
  vec3 cR = vec3( 0.0122, 0.012, 0.0);
  vec2 hL = intersectSphere(ro, rd, cL, 0.012);
  vec2 hR = intersectSphere(ro, rd, cR, 0.012);

  float tGrape = 1e9;
  vec3 gCenter = cL;
  if (hL.x > 0.0 && hL.x < tGrape) { tGrape = hL.x; gCenter = cL; }
  if (hR.x > 0.0 && hR.x < tGrape) { tGrape = hR.x; gCenter = cR; }

  if (tGrape < tPlate) {
    vec3 p = ro + rd * tGrape;
    vec3 n = normalize(p - gCenter);
    vec3 lDir = normalize(vec3(0.45, 0.85, 0.55));
    float diff = max(dot(n, lDir), 0.0);
    float spec = pow(max(dot(reflect(-lDir, n), -rd), 0.0), 32.0);
    float fres = pow(1.0 - max(dot(n, -rd), 0.0), 3.0);

    // Glossy green-translucent grape skin
    vec3 grapeBase = vec3(0.28, 0.52, 0.16) * (0.35 + 0.65 * diff) + vec3(0.12, 0.24, 0.06) * fres + vec3(0.75) * spec * 0.55;

    // Intense hot spot blooming right at the contact point (0, 0.012, 0)
    float dContact = length(p - vec3(0.0, 0.012, 0.0));
    float spot = exp(-dContact * dContact * 22000.0) * uHeat;
    float halo = exp(-dContact * dContact * 4500.0) * uHeat;
    vec3 hotCol = mix(inferno(clamp(halo * 1.15, 0.0, 1.0)), vec3(0.82, 0.92, 1.0), clamp(spot * 1.4, 0.0, 1.0));
    col = mix(grapeBase, hotCol * 1.35, clamp(halo * 0.92, 0.0, 1.0));
  }

  // Draggable slice plane (Z-plane) showing live 2.45 GHz FDTD standing waves + contact hotspot
  if (uShowSlice > 0.5 && abs(rd.z) > 1e-4) {
    float zPlane = (uSlicePos * 2.0 - 1.0) * 0.14;
    float tS = (zPlane - ro.z) / rd.z;
    if (tS > 0.01 && tS < tGrape) {
      vec3 pS = ro + rd * tS;
      if (pS.x >= bMin.x && pS.x <= bMax.x && pS.y >= bMin.y && pS.y <= bMax.y) {
        vec2 uv = (pS.xy - bMin.xy) / (bMax.xy - bMin.xy);
        vec4 f = texture(uFieldTex, uv);
        float ey = (f.g - 0.5) * 2.0;
        float emag = f.a;
        vec3 waveCol = ey >= 0.0
          ? mix(vec3(0.06, 0.28, 0.72), vec3(0.45, 0.95, 1.0), abs(ey))
          : mix(vec3(0.58, 0.10, 0.35), vec3(1.0, 0.58, 0.24), abs(ey));
        float dC = length(pS - vec3(0.0, 0.012, 0.0));
        float focus = exp(-dC * dC * 12000.0) * uHeat;
        vec3 sCol = mix(waveCol, inferno(clamp(emag * 1.3 + focus, 0.0, 1.0)), clamp(emag * 0.7 + focus, 0.0, 1.0));
        float alpha = clamp(abs(ey) * 0.55 + focus * 0.8 + 0.06, 0.06, 0.78);
        col = mix(col, sCol, alpha);
      }
    }
  }

  // Volumetric plasma arc / bloom tightly focused at the contact point (0, 0.012, 0)
  vec3 pc = vec3(0.0, 0.012, 0.0);
  float tClosest = max(0.0, dot(pc - ro, rd));
  if (tClosest < tGrape + 0.015) {
    float distRay = length(ro + rd * tClosest - pc);
    float flicker = 0.85 + 0.15 * sin(uTime * 42.0) * cos(uTime * 27.0);
    float core = exp(-distRay * distRay * 85000.0) * uHeat * flicker;
    float corona = exp(-distRay * distRay * 16000.0) * uHeat * flicker;
    col += vec3(0.45, 0.62, 1.0) * corona * 0.95 + vec3(1.0, 0.95, 0.82) * core * 1.9;
  }

  col = pow(clamp(col, 0.0, 1.0), vec3(1.0 / 2.2));
  outColor = vec4(col, 1.0);
}
`;

export class GrapesRenderer {
  readonly sim: CpuGrapesFdtd;
  private readonly gl: WebGL2RenderingContext | null;
  private readonly prog: WebGLProgram | null = null;
  private readonly tex: WebGLTexture | null = null;
  private readonly texData: Uint8Array;

  constructor(canvas: HTMLCanvasElement) {
    // Compact 48 x 32 x 48 cavity grid (~6 mm/cell, fast real-time 3D FDTD)
    const spec = makeGrapeGridSpec(48, 32, 48, 0.00625);
    this.sim = new CpuGrapesFdtd(spec);
    this.texData = new Uint8Array(spec.nx * spec.ny * 4);

    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true });
    this.gl = gl;
    if (gl) {
      const vs = gl.createShader(gl.VERTEX_SHADER)!;
      gl.shaderSource(vs, VS_GL2);
      gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
      gl.shaderSource(fs, FS_GRAPES_GL2);
      gl.compileShader(fs);
      const prog = gl.createProgram()!;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      this.prog = prog;

      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.tex = tex;
    }
  }

  step(count = 2): void {
    this.sim.step(count);
  }

  reset(): void {
    this.sim.reset();
  }

  render(
    canvas: HTMLCanvasElement,
    cam: CameraState,
    timeSec: number,
    running: boolean,
    heat: number,
    slicePos: number,
    showSlice: boolean,
  ): void {
    const gl = this.gl;
    if (!gl || !this.prog || !this.tex) return;

    const { nx, ny, nz } = this.sim.spec;
    const kMid = Math.max(1, Math.min(nz - 2, Math.round(slicePos * (nz - 1))));
    const offZ = kMid * nx * ny;
    const { ex, ey, ez, eMag } = this.sim;

    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const idx = offZ + j * nx + i;
        const o = (j * nx + i) * 4;
        this.texData[o] = Math.max(0, Math.min(255, Math.round((0.5 + 0.5 * Math.tanh(ex[idx] * 0.6)) * 255)));
        this.texData[o + 1] = Math.max(0, Math.min(255, Math.round((0.5 + 0.5 * Math.tanh(ey[idx] * 0.6)) * 255)));
        this.texData[o + 2] = Math.max(0, Math.min(255, Math.round((0.5 + 0.5 * Math.tanh(ez[idx] * 0.6)) * 255)));
        this.texData[o + 3] = Math.max(0, Math.min(255, Math.round(Math.min(1, eMag[idx] * 0.8) * 255)));
      }
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, nx, ny, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.texData);

    const target = [0.0, 0.015, 0.0];
    const cp = Math.cos(cam.pitch);
    const sp = Math.sin(cam.pitch);
    const cy = Math.cos(cam.yaw);
    const sy = Math.sin(cam.yaw);
    const camPos = [
      target[0] + cam.dist * cp * sy,
      target[1] + cam.dist * sp,
      target[2] + cam.dist * cp * cy,
    ];
    const dfx = target[0] - camPos[0];
    const dfy = target[1] - camPos[1];
    const dfz = target[2] - camPos[2];
    const fwdLen = Math.hypot(dfx, dfy, dfz) || 1;
    const fwd = [dfx / fwdLen, dfy / fwdLen, dfz / fwdLen];
    let rx = -fwd[2];
    let ry = 0;
    let rz = fwd[0];
    const rLen = Math.hypot(rx, ry, rz) || 1;
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;
    const ux = ry * fwd[2] - rz * fwd[1];
    const uy = rz * fwd[0] - rx * fwd[2];
    const uz = rx * fwd[1] - ry * fwd[0];

    const u = (name: string) => gl.getUniformLocation(this.prog!, name);
    gl.uniform3f(u('uCamPos'), camPos[0], camPos[1], camPos[2]);
    gl.uniform3f(u('uCamRight'), rx, ry, rz);
    gl.uniform3f(u('uCamUp'), ux, uy, uz);
    gl.uniform3f(u('uCamFwd'), fwd[0], fwd[1], fwd[2]);
    gl.uniform1f(u('uAspect'), canvas.width / Math.max(1, canvas.height));
    gl.uniform1f(u('uFovTan'), Math.tan((30 * Math.PI) / 180 / 2));
    gl.uniform1f(u('uTime'), timeSec);
    gl.uniform1f(u('uRunning'), running ? 1 : 0);
    gl.uniform1f(u('uHeat'), heat);
    gl.uniform1f(u('uSlicePos'), slicePos);
    gl.uniform1f(u('uShowSlice'), showSlice ? 1 : 0);
    gl.uniform1i(u('uFieldTex'), 0);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
