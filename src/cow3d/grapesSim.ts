/**
 * Microwave-oven grapes scene (Khattak, Bianucci & Slepkov, PNAS 116 (10)
 * 4000-4005, 2019: "Linking plasma formation in grapes to microwave resonances
 * of aqueous dimers").
 *
 * Properly resolved <= 1 mm local 3D FDTD domain:
 * - Cell size: dx = 1.0 mm (84 x 56 x 56 = 263,424 cells; 8.4 x 5.6 x 5.6 cm).
 * - Two 2.4 cm diameter aqueous grapes (R = 12 mm -> 24 cells per grape diameter)
 *   touching along the x-axis with a 1-cell (1 mm) air gap at the contact bridge.
 * - Aqueous grape dielectric at 2.45 GHz (lambda_0 = 122.36 mm):
 *     eps_r = 78.0, sigma = 1.35 S/m (Kaatze 1989; Khattak et al. PNAS 2019).
 * - Wavelength inside grape: lambda_grape = lambda_0 / sqrt(78) = 13.85 mm
 *   -> ~13.9 cells per internal wavelength, properly resolving the Mie dimer resonance.
 * - Driven by a 2.45 GHz plane wave polarized along the dimer axis (E_x, propagating
 *   along +z) with absorbing sponge boundaries, matching Khattak et al. Fig. 2.
 */

import { C0, COURANT_3D, EPS0, MU0, type GridSpec } from './constants';
import type { CameraState } from './webgpuSim';

export const GRAPE_FREQ_HZ = 2.45e9;
export const GRAPE_OMEGA = 2 * Math.PI * GRAPE_FREQ_HZ;
export const GRAPE_RADIUS_M = 0.012; // 1.2 cm radius (2.4 cm diameter grape)
// 1 mm air gap between the two touching grape surfaces (center-to-center = 25 mm)
// so the contact-bridge cell is air where the dimer gap-mode electric field concentrates.
export const GRAPE_SEP_M = 0.025;

export const GMAT_AIR = 0;
export const GMAT_GRAPE = 1;
export const GMAT_GLASS = 2;

export const GRAPE_MATERIALS: Record<number, { epsR: number; sigma: number }> = {
  [GMAT_AIR]: { epsR: 1.0, sigma: 0.0 },
  [GMAT_GRAPE]: { epsR: 78.0, sigma: 1.35 },
  [GMAT_GLASS]: { epsR: 4.8, sigma: 0.005 },
};

export function makeGrapeGridSpec(nx = 84, ny = 56, nz = 56, dx = 0.001): GridSpec {
  const dt = (COURANT_3D * dx) / C0;
  return { nx, ny, nz, dx, dt };
}

export interface GrapeVoxelScene {
  material: Uint8Array;
  grapeCellCount: number;
  contactIdx: number;
  contactI: number;
  contactJ: number;
  contactK: number;
  leftCenter: [number, number, number];
  rightCenter: [number, number, number];
}

export function voxelizeGrapesScene(spec: GridSpec, empty = false): GrapeVoxelScene {
  const { nx, ny, nz, dx } = spec;
  const material = new Uint8Array(nx * ny * nz);

  const domW = nx * dx;
  const domH = ny * dx;
  const domD = nz * dx;
  const cx = domW * 0.5;
  const cy = domH * 0.5;
  const cz = domD * 0.5;

  const halfSep = GRAPE_SEP_M * 0.5;
  const leftX = cx - halfSep;
  const rightX = cx + halfSep;

  let grapeCellCount = 0;
  if (!empty) {
    for (let k = 1; k < nz - 1; k++) {
      const wz = (k + 0.5) * dx;
      const dz = wz - cz;
      for (let j = 1; j < ny - 1; j++) {
        const wy = (j + 0.5) * dx;
        const dy = wy - cy;
        for (let i = 1; i < nx - 1; i++) {
          const wx = (i + 0.5) * dx;
          const idx = i + nx * (j + ny * k);
          const dL = Math.hypot(wx - leftX, dy, dz);
          const dR = Math.hypot(wx - rightX, dy, dz);
          if (dL <= GRAPE_RADIUS_M || dR <= GRAPE_RADIUS_M) {
            material[idx] = GMAT_GRAPE;
            grapeCellCount++;
          }
        }
      }
    }
  }

  const contactI = Math.floor(nx * 0.5);
  const contactJ = Math.floor(ny * 0.5);
  const contactK = Math.floor(nz * 0.5);
  const contactIdx = contactI + nx * (contactJ + ny * contactK);
  // Ensure the exact contact bridge cell is air so the gap field is measured cleanly
  material[contactIdx] = GMAT_AIR;

  return {
    material,
    grapeCellCount,
    contactIdx,
    contactI,
    contactJ,
    contactK,
    leftCenter: [leftX, cy, cz],
    rightCenter: [rightX, cy, cz],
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
  private readonly spongeCells = 7;
  private readonly srcK = 8;
  stepCount = 0;

  constructor(spec: GridSpec, opts: { empty?: boolean } = {}) {
    this.spec = spec;
    this.scene = voxelizeGrapesScene(spec, opts.empty ?? false);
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

  private spongeDamping(i: number, j: number, k: number): number {
    const { nx, ny, nz } = this.spec;
    const sp = this.spongeCells;
    const d = Math.min(
      Math.min(i, nx - 1 - i),
      Math.min(Math.min(j, ny - 1 - j), Math.min(k, nz - 1 - k))
    );
    if (d >= sp) return 1.0;
    const u = (sp - d) / sp;
    return 1.0 - 0.14 * u * u;
  }

  step(count = 1): void {
    const { nx, ny, nz, dt } = this.spec;
    const sy = nx;
    const sz = nx * ny;
    const { ex, ey, ez, hx, hy, hz, eMag, ca, cb, db } = this;
    const mat = this.scene.material;
    const tau = 0.8 / GRAPE_FREQ_HZ;
    const alpha = 0.015;
    const sp = this.spongeCells;
    const srcK = this.srcK;

    for (let s = 0; s < count; s++) {
      for (let k = 0; k < nz - 1; k++) {
        const kOff = k * sz;
        for (let j = 0; j < ny - 1; j++) {
          const jkOff = kOff + j * sy;
          for (let i = 0; i < nx - 1; i++) {
            const idx = jkOff + i;
            const damp = this.spongeDamping(i, j, k);
            hx[idx] = damp * (hx[idx] - db * ((ez[idx + sy] - ez[idx]) - (ey[idx + sz] - ey[idx])));
            hy[idx] = damp * (hy[idx] - db * ((ex[idx + sz] - ex[idx]) - (ez[idx + 1] - ez[idx])));
            hz[idx] = damp * (hz[idx] - db * ((ey[idx + 1] - ey[idx]) - (ex[idx + sy] - ex[idx])));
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
            const damp = this.spongeDamping(i, j, k);
            const nxEx = damp * (cA * ex[idx] + cB * ((hz[idx] - hz[idx - sy]) - (hy[idx] - hy[idx - sz])));
            const nxEy = damp * (cA * ey[idx] + cB * ((hx[idx] - hx[idx - sz]) - (hz[idx] - hz[idx - 1])));
            const nxEz = damp * (cA * ez[idx] + cB * ((hy[idx] - hy[idx - 1]) - (hx[idx] - hx[idx - sy])));
            ex[idx] = nxEx;
            ey[idx] = nxEy;
            ez[idx] = nxEz;
            const mag = Math.sqrt(nxEx * nxEx + nxEy * nxEy + nxEz * nxEz);
            eMag[idx] = eMag[idx] * (1 - alpha) + mag * alpha;
          }
        }
      }

      // Soft plane-wave source at k = srcK polarized along dimer axis (E_x)
      const t = (this.stepCount + 0.5) * dt;
      const ramp = 1 - Math.exp(-((t / tau) * (t / tau)));
      const drive = 1.0 * ramp * Math.sin(GRAPE_OMEGA * t);
      const kOff = srcK * sz;
      for (let j = sp; j < ny - sp; j++) {
        const jkOff = kOff + j * sy;
        for (let i = sp; i < nx - sp; i++) {
          ex[jkOff + i] += drive;
        }
      }

      this.stepCount++;
    }
  }

  /**
   * Peak |E| inside the 3x3x3 neighborhood around the grape contact point
   * (captures the gap-mode maximum right between the two grape skins).
   */
  contactPeakEMag(): number {
    const { nx, ny } = this.spec;
    const { contactI, contactJ, contactK } = this.scene;
    let peak = 0;
    for (let dk = -1; dk <= 1; dk++) {
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          const idx = (contactI + di) + nx * ((contactJ + dj) + ny * (contactK + dk));
          if (this.eMag[idx] > peak) peak = this.eMag[idx];
        }
      }
    }
    return peak;
  }

  /**
   * Mean |E| in the surrounding air (outside the sponge and away from the grapes).
   */
  metrics(): {
    totalE2: number;
    maxE: number;
    contactEMag: number;
    contactPeakEMag: number;
    airMeanEMag: number;
    enhancementRatio: number;
    finite: boolean;
  } {
    const { nx, ny, nz } = this.spec;
    const { ex, ey, ez, eMag } = this;
    const mat = this.scene.material;
    const sp = this.spongeCells + 2;
    let totalE2 = 0;
    let maxE2 = 0;
    let airSum = 0;
    let airCount = 0;
    let finite = true;

    for (let k = sp; k < nz - sp; k++) {
      for (let j = sp; j < ny - sp; j++) {
        for (let i = sp; i < nx - sp; i++) {
          const idx = i + nx * (j + ny * k);
          const e2 = ex[idx] * ex[idx] + ey[idx] * ey[idx] + ez[idx] * ez[idx];
          if (!Number.isFinite(e2)) {
            finite = false;
            break;
          }
          totalE2 += e2;
          if (e2 > maxE2) maxE2 = e2;
          if (mat[idx] === GMAT_AIR) {
            airSum += eMag[idx];
            airCount++;
          }
        }
        if (!finite) break;
      }
      if (!finite) break;
    }

    const contactPeak = this.contactPeakEMag();
    const airMean = airCount > 0 ? airSum / airCount : 0;
    return {
      totalE2,
      maxE: Math.sqrt(maxE2),
      contactEMag: eMag[this.scene.contactIdx],
      contactPeakEMag: contactPeak,
      airMeanEMag: airMean,
      enhancementRatio: airMean > 1e-9 ? contactPeak / airMean : 1,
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
uniform float uSlicePos;
uniform float uShowSlice;
uniform vec3 uDomSize;
uniform sampler2D uSliceTex;
uniform sampler2D uMidTex;

vec3 inferno(float tIn) {
  float t = clamp(tIn, 0.0, 1.0);
  vec3 c0 = vec3(0.05, 0.02, 0.14);
  vec3 c1 = vec3(0.45, 0.06, 0.42);
  vec3 c2 = vec3(0.88, 0.28, 0.14);
  vec3 c3 = vec3(0.99, 0.74, 0.22);
  vec3 c4 = vec3(0.99, 0.99, 0.92);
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

  vec3 col = vec3(0.055, 0.065, 0.085);

  // Local 1 mm FDTD simulation box centered at (0, 0.012, 0)
  vec3 halfDom = uDomSize * 0.5;
  vec3 domCenter = vec3(0.0, 0.012, 0.0);
  vec3 bMin = domCenter - halfDom;
  vec3 bMax = domCenter + halfDom;

  // Microwave cavity backdrop box
  vec3 cavMin = vec3(-0.09, -0.008, -0.09);
  vec3 cavMax = vec3( 0.09,  0.085,  0.09);
  vec2 boxHit = intersectBox(ro, rd, cavMin, cavMax);
  if (boxHit.x < boxHit.y && boxHit.y > 0.0) {
    vec3 pFar = ro + rd * boxHit.y;
    vec3 u = (pFar - cavMin) / (cavMax - cavMin);
    vec3 wall = vec3(0.10, 0.115, 0.145);
    float gx = abs(fract(u.x * 10.0) - 0.5);
    float gy = abs(fract(u.y * 6.0) - 0.5);
    float gz = abs(fract(u.z * 10.0) - 0.5);
    float grid = smoothstep(0.46, 0.49, max(max(gx, gy), gz));
    wall = mix(wall, vec3(0.16, 0.18, 0.22), grid * 0.4);
    col = wall;
  }

  // Pyrex turntable glass surface at y = 0
  float tPlate = 1e9;
  if (abs(rd.y) > 1e-4) {
    float tp = -ro.y / rd.y;
    if (tp > 0.005) {
      vec3 pp = ro + rd * tp;
      float r = length(pp.xz);
      if (r <= 0.068) {
        tPlate = tp;
        float rim = smoothstep(0.060, 0.068, r);
        vec3 glass = mix(vec3(0.13, 0.19, 0.23), vec3(0.32, 0.44, 0.52), rim);
        // Reflect real computed midplane |E| onto the glass under the contact bridge
        vec2 gUv = (vec2(pp.x, 0.012) - bMin.xy) / (bMax.xy - bMin.xy);
        if (gUv.x > 0.0 && gUv.x < 1.0 && abs(pp.z) < 0.018) {
          float gEmag = texture(uMidTex, gUv).r;
          glass += inferno(gEmag) * gEmag * 0.35 * exp(-pp.z * pp.z * 5000.0);
        }
        col = mix(col, glass, 0.72);
      }
    }
  }

  // Two touching 2.4 cm grape spheres (radius 1.2 cm, centers at +/-1.25 cm along x)
  vec3 cL = vec3(-0.0125, 0.012, 0.0);
  vec3 cR = vec3( 0.0125, 0.012, 0.0);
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

    // Translucent green grape skin
    vec3 grapeBase = vec3(0.24, 0.48, 0.14) * (0.36 + 0.64 * diff) + vec3(0.10, 0.22, 0.05) * fres + vec3(0.75) * spec * 0.45;

    // Glow driven purely by the computed 3D FDTD |E| field at (p.x, p.y)
    vec2 mUv = clamp((p.xy - bMin.xy) / (bMax.xy - bMin.xy), 0.0, 1.0);
    float emag = texture(uMidTex, mUv).r;
    float eVis = clamp(pow(emag, 0.58) * 1.15, 0.0, 1.0);
    float glowAmt = smoothstep(0.18, 0.92, eVis);
    vec3 fieldCol = inferno(eVis);
    col = mix(grapeBase, fieldCol * 1.35, glowAmt * 0.88);
  }

  // Draggable slice plane (Z-plane) showing the actual computed 1 mm FDTD |E| field
  if (uShowSlice > 0.5 && abs(rd.z) > 1e-4) {
    float zPlane = mix(bMin.z, bMax.z, uSlicePos);
    float tS = (zPlane - ro.z) / rd.z;
    if (tS > 0.005) {
      vec3 pS = ro + rd * tS;
      if (pS.x >= bMin.x && pS.x <= bMax.x && pS.y >= bMin.y && pS.y <= bMax.y) {
        vec2 uv = (pS.xy - bMin.xy) / (bMax.xy - bMin.xy);
        vec4 f = texture(uSliceTex, uv);
        float emag = f.r; // normalized computed |E|
        float eVis = clamp(pow(emag, 0.52) * 1.18, 0.0, 1.0);
        // Primary display: actual computed |E| magnitude in high-contrast inferno colormap
        vec3 sCol = inferno(eVis);
        // Crisp border on the 1 mm FDTD local domain slice
        float border = max(
          smoothstep(0.49, 0.5, abs(uv.x - 0.5)),
          smoothstep(0.49, 0.5, abs(uv.y - 0.5))
        );
        sCol = mix(sCol, vec3(0.45, 0.65, 0.90), border * 0.55);

        // Transparent where |E| is weak so the dark cavity & grapes stay ultra-crisp,
        // vivid & opaque where the real Mie resonance and contact hot spot peak!
        if (tS < tGrape) {
          float alpha = clamp(smoothstep(0.10, 0.88, eVis) * 0.88 + border * 0.35, 0.0, 0.92);
          col = mix(col, sCol, alpha);
        } else if (tGrape > 1e8) {
          float alpha = clamp(0.12 + smoothstep(0.08, 0.85, eVis) * 0.84 + border * 0.4, 0.12, 0.94);
          col = mix(col, sCol, alpha);
        }
      }
    }
  }

  col = col / (col + vec3(0.85));
  col = pow(max(col, vec3(0.0)), vec3(1.0 / 2.2));
  outColor = vec4(col, 1.0);
}
`;

export interface GrapesHudStats {
  backend: 'FDTD 1 mm (WebGL2)';
  gridLabel: string;
  stepCount: number;
  simTimeNs: number;
  contactEnhancement: number;
  contactPeakEMag: number;
  airMeanEMag: number;
}

export class GrapesRenderer {
  readonly spec: GridSpec;
  readonly fdtd: CpuGrapesFdtd;
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly prog: WebGLProgram;
  private readonly sliceTex: WebGLTexture;
  private readonly midTex: WebGLTexture;
  private readonly sliceRgba: Uint8Array;
  private readonly midRgba: Uint8Array;
  private readonly uniforms: Record<string, WebGLUniformLocation | null> = {};
  private startTime = performance.now();

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    // Properly resolved 1.0 mm grid: 84 x 56 x 56 (24 cells/grape, ~13.9 cells/lambda_grape)
    this.spec = makeGrapeGridSpec(84, 56, 56, 0.001);
    this.fdtd = new CpuGrapesFdtd(this.spec);

    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL2 unavailable for grapes scene');
    this.gl = gl;

    const vs = this.compile(gl.VERTEX_SHADER, VS_GL2);
    const fs = this.compile(gl.FRAGMENT_SHADER, FS_GRAPES_GL2);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) ?? 'link error');
    }
    this.prog = prog;

    for (const name of [
      'uCamPos', 'uCamRight', 'uCamUp', 'uCamFwd', 'uAspect', 'uFovTan',
      'uTime', 'uRunning', 'uSlicePos', 'uShowSlice', 'uDomSize', 'uSliceTex', 'uMidTex',
    ]) {
      this.uniforms[name] = gl.getUniformLocation(prog, name);
    }

    const { nx, ny } = this.spec;
    this.sliceRgba = new Uint8Array(nx * ny * 4);
    this.midRgba = new Uint8Array(nx * ny * 4);
    this.sliceTex = this.makeFieldTex();
    this.midTex = this.makeFieldTex();
  }

  private makeFieldTex(): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private compile(type: number, src: string): WebGLShader {
    const gl = this.gl;
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(sh) ?? 'shader compile error');
    }
    return sh;
  }

  step(count = 1): void {
    this.fdtd.step(count);
  }

  reset(): void {
    this.fdtd.reset();
  }

  private uploadSlice(kIndex: number, tex: WebGLTexture, buf: Uint8Array, peakScale: number): void {
    const gl = this.gl;
    const { nx, ny, nz } = this.spec;
    const k = Math.max(1, Math.min(nz - 2, kIndex));
    const sy = nx;
    const sz = nx * ny;
    const kOff = k * sz;
    const invPeak = 1 / Math.max(0.05, peakScale);

    for (let j = 0; j < ny; j++) {
      const jkOff = kOff + j * sy;
      for (let i = 0; i < nx; i++) {
        const idx = jkOff + i;
        const p = (j * nx + i) * 4;
        const emag = Math.min(1, this.fdtd.eMag[idx] * invPeak);
        const exVal = Math.max(-1, Math.min(1, this.fdtd.ex[idx] * invPeak));
        buf[p] = Math.round(emag * 255);
        buf[p + 1] = Math.round((exVal * 0.5 + 0.5) * 255);
        buf[p + 2] = this.fdtd.scene.material[idx] === GMAT_GRAPE ? 255 : 0;
        buf[p + 3] = 255;
      }
    }

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, nx, ny, 0, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  }

  render(camera: CameraState, slicePos: number, showSlice: boolean, running: boolean): void {
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.viewport(0, 0, w, h);

    const { nx, ny, nz, dx } = this.spec;
    const peak = Math.max(0.25, this.fdtd.contactPeakEMag());
    const kSlice = Math.round(slicePos * (nz - 1));
    const kMid = Math.floor(nz * 0.5);

    this.uploadSlice(kSlice, this.sliceTex, this.sliceRgba, peak);
    this.uploadSlice(kMid, this.midTex, this.midRgba, peak);

    const cx = camera.target[0] + camera.distance * Math.cos(camera.pitch) * Math.sin(camera.yaw);
    const cy = camera.target[1] + camera.distance * Math.sin(camera.pitch);
    const cz = camera.target[2] + camera.distance * Math.cos(camera.pitch) * Math.cos(camera.yaw);

    const fx = camera.target[0] - cx;
    const fy = camera.target[1] - cy;
    const fz = camera.target[2] - cz;
    const fl = Math.hypot(fx, fy, fz) || 1;
    const fwd: [number, number, number] = [fx / fl, fy / fl, fz / fl];
    const rx = -fwd[2];
    const rz = fwd[0];
    const rl = Math.hypot(rx, rz) || 1;
    const right: [number, number, number] = [rx / rl, 0, rz / rl];
    const up: [number, number, number] = [
      right[1] * fwd[2] - right[2] * fwd[1],
      right[2] * fwd[0] - right[0] * fwd[2],
      right[0] * fwd[1] - right[1] * fwd[0],
    ];

    gl.useProgram(this.prog);
    gl.uniform3f(this.uniforms.uCamPos, cx, cy, cz);
    gl.uniform3f(this.uniforms.uCamRight, right[0], right[1], right[2]);
    gl.uniform3f(this.uniforms.uCamUp, up[0], up[1], up[2]);
    gl.uniform3f(this.uniforms.uCamFwd, fwd[0], fwd[1], fwd[2]);
    gl.uniform1f(this.uniforms.uAspect, w / Math.max(1, h));
    gl.uniform1f(this.uniforms.uFovTan, Math.tan((40 * Math.PI) / 360));
    gl.uniform1f(this.uniforms.uTime, (performance.now() - this.startTime) * 0.001);
    gl.uniform1f(this.uniforms.uRunning, running ? 1 : 0);
    gl.uniform1f(this.uniforms.uSlicePos, slicePos);
    gl.uniform1f(this.uniforms.uShowSlice, showSlice ? 1 : 0);
    gl.uniform3f(this.uniforms.uDomSize, nx * dx, ny * dx, nz * dx);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sliceTex);
    gl.uniform1i(this.uniforms.uSliceTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.midTex);
    gl.uniform1i(this.uniforms.uMidTex, 1);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  stats(): GrapesHudStats {
    const m = this.fdtd.metrics();
    const { nx, ny, nz, dx, dt } = this.spec;
    return {
      backend: 'FDTD 1 mm (WebGL2)',
      gridLabel: `${nx}×${ny}×${nz} (${(dx * 1000).toFixed(1)} mm)`,
      stepCount: this.fdtd.stepCount,
      simTimeNs: this.fdtd.stepCount * dt * 1e9,
      contactEnhancement: m.enhancementRatio,
      contactPeakEMag: m.contactPeakEMag,
      airMeanEMag: m.airMeanEMag,
    };
  }
}
