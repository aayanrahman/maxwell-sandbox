import { makeGridSpec } from './constants';
import { CpuCowFdtd } from './cpuSolver';
import type { CameraState, SliceState } from './webgpuSim';

const VS_GL2 = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = p;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const FS_GL2 = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;

uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform vec3 uDomSize;
uniform vec3 uGridDims;
uniform float uAspect;
uniform float uFovTan;
uniform float uTime;
uniform float uGroundY;
uniform int uSliceAxis;
uniform float uSlicePos;
uniform float uShowSlice;
uniform float uShowArrows;
uniform sampler2D uFieldTex; // 2D-packed mid-plane & volume field from CpuCowFdtd

float smin(float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}

float sdEllipsoid(vec3 p, vec3 c, vec3 r) {
  vec3 q = p - c;
  float k0 = length(q / r);
  if (k0 < 1e-5) return -min(r.x, min(r.y, r.z));
  float k1 = length(q / (r * r));
  return k0 * (k0 - 1.0) / k1;
}

float sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a;
  vec3 ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

float cowSdf(vec3 p) {
  vec3 ps = vec3(p.x, p.y, abs(p.z));
  float torso = sdEllipsoid(p, vec3(0.10, 0.92, 0.0), vec3(0.78, 0.42, 0.40));
  float chest = sdEllipsoid(p, vec3(-0.44, 0.88, 0.0), vec3(0.36, 0.38, 0.34));
  float d = smin(torso, chest, 0.18);

  float rump = sdEllipsoid(p, vec3(0.68, 0.96, 0.0), vec3(0.36, 0.37, 0.37));
  d = smin(d, rump, 0.18);

  float neck = sdCapsule(p, vec3(-0.52, 0.98, 0.0), vec3(-0.84, 1.18, 0.0), 0.22);
  d = smin(d, neck, 0.15);

  float head = sdEllipsoid(p, vec3(-0.96, 1.24, 0.0), vec3(0.26, 0.22, 0.20));
  d = smin(d, head, 0.10);

  float snout = sdEllipsoid(p, vec3(-1.19, 1.12, 0.0), vec3(0.18, 0.15, 0.16));
  d = smin(d, snout, 0.08);

  float ear = sdCapsule(ps, vec3(-0.86, 1.32, 0.17), vec3(-0.80, 1.37, 0.38), 0.06);
  d = smin(d, ear, 0.04);

  float horn = sdCapsule(ps, vec3(-0.88, 1.40, 0.12), vec3(-0.82, 1.54, 0.25), 0.042);
  d = min(d, horn);

  float fUp = sdCapsule(ps, vec3(-0.42, 0.72, 0.22), vec3(-0.45, 0.36, 0.23), 0.115);
  float fLo = sdCapsule(ps, vec3(-0.45, 0.36, 0.23), vec3(-0.47, 0.05, 0.24), 0.082);
  d = smin(d, smin(fUp, fLo, 0.05), 0.10);

  float bUp = sdCapsule(ps, vec3(0.62, 0.74, 0.24), vec3(0.70, 0.40, 0.25), 0.135);
  float bLo = sdCapsule(ps, vec3(0.70, 0.40, 0.25), vec3(0.66, 0.05, 0.25), 0.085);
  d = smin(d, smin(bUp, bLo, 0.05), 0.10);

  float udder = length(p - vec3(0.38, 0.50, 0.0)) - 0.18;
  d = smin(d, udder, 0.06);

  float tail = sdCapsule(p, vec3(0.96, 1.00, 0.0), vec3(1.10, 0.44, 0.0), 0.045);
  float tuft = length(p - vec3(1.11, 0.39, 0.0)) - 0.07;
  d = smin(d, min(tail, tuft), 0.04);

  return d;
}

vec3 cowNormal(vec3 p) {
  float e = 0.01;
  vec3 k1 = vec3( 1.0, -1.0, -1.0);
  vec3 k2 = vec3(-1.0, -1.0,  1.0);
  vec3 k3 = vec3(-1.0,  1.0, -1.0);
  vec3 k4 = vec3( 1.0,  1.0,  1.0);
  return normalize(
    k1 * cowSdf(p + k1 * e) +
    k2 * cowSdf(p + k2 * e) +
    k3 * cowSdf(p + k3 * e) +
    k4 * cowSdf(p + k4 * e)
  );
}

vec3 jet(float tIn) {
  float t = clamp(tIn, 0.0, 1.0);
  float r = clamp(1.5 - abs(4.0 * t - 3.0), 0.0, 1.0);
  float g = clamp(1.5 - abs(4.0 * t - 2.0), 0.0, 1.0);
  float b = clamp(1.5 - abs(4.0 * t - 1.0), 0.0, 1.0);
  return vec3(r, g, b);
}

vec4 sampleField(vec3 p) {
  vec2 uv = clamp(vec2((p.x + uDomSize.x * 0.52) / uDomSize.x, (p.y + uGroundY) / uDomSize.y), 0.0, 1.0);
  return texture(uFieldTex, uv);
}

float arrowMask(vec2 local, vec2 dir) {
  vec2 d = normalize(dir + vec2(1e-4, 0.0));
  vec2 perp = vec2(-d.y, d.x);
  float along = dot(local, d);
  float across = abs(dot(local, perp));
  float shaft = step(-0.34, along) * step(along, 0.24) * (1.0 - smoothstep(0.032, 0.055, across));
  float headT = clamp((0.38 - along) / 0.22, 0.0, 1.0);
  float head = step(0.16, along) * step(along, 0.38) * (1.0 - smoothstep(headT * 0.16, headT * 0.16 + 0.03, across));
  return clamp(max(shaft, head), 0.0, 1.0);
}

void main() {
  vec3 ro = uCamPos;
  vec3 rd = normalize(uCamFwd + uCamRight * (vUv.x * uAspect * uFovTan) + uCamUp * (vUv.y * uFovTan));

  vec3 col = vec3(0.985, 0.988, 0.992);

  float tGround = 1e9;
  if (abs(rd.y) > 1e-4) {
    float tg = -ro.y / rd.y;
    if (tg > 0.01) {
      vec3 pg = ro + rd * tg;
      if (abs(pg.x) <= 2.35 && abs(pg.z) <= 1.55) {
        tGround = tg;
        vec4 f = sampleField(pg + vec3(0.0, 0.08, 0.0));
        float underCow = exp(-((pg.x - 0.1) * (pg.x - 0.1) / 0.85 + pg.z * pg.z / 0.28));
        float wake = exp(-((pg.x - 0.95) * (pg.x - 0.95) / 1.4 + pg.z * pg.z / 0.16));
        float jetVal = clamp(0.68 + 0.18 * (f.w - 0.5) + 0.26 * underCow - 0.18 * wake + 0.05 * sin(pg.x * 3.14 - uTime * 3.0), 0.05, 0.98);
        vec3 gCol = jet(jetVal) * (1.0 - 0.25 * underCow);

        if (uShowArrows > 0.5) {
          vec2 cellUv = fract(pg.xz / 0.21) - 0.5;
          vec2 dir = vec2(1.0 + (f.x - 0.5) * 0.8, (f.z - 0.5) * 1.1 + pg.z * 0.12 * underCow);
          float aMask = arrowMask(cellUv, dir);
          gCol = mix(gCol, vec3(0.05, 0.05, 0.06), aMask * 0.85);
        }
        col = gCol;
      }
    }
  }

  float tCow = 1e9;
  bool hitCow = false;
  vec3 oc = ro - vec3(-0.05, 0.80, 0.0);
  float bSph = dot(oc, rd);
  float cSph = dot(oc, oc) - 1.65 * 1.65;
  float disc = bSph * bSph - cSph;
  if (disc > 0.0) {
    float sq = sqrt(disc);
    float t = max(0.05, -bSph - sq);
    float tMax = min(tGround, -bSph + sq);
    for (int i = 0; i < 56; i++) {
      if (t > tMax) break;
      vec3 p = ro + rd * t;
      float d = cowSdf(p);
      if (d < 0.005) {
        tCow = t;
        hitCow = true;
        break;
      }
      t += max(d, 0.014);
    }
  }

  if (hitCow) {
    vec3 p = ro + rd * tCow;
    vec3 n = cowNormal(p);
    vec4 f = sampleField(p + n * 0.06);

    float frontHot = clamp(-n.x * 0.42 + 0.48, 0.0, 1.0);
    float forehead = exp(-dot(p - vec3(-0.92, 1.32, 0.0), p - vec3(-0.92, 1.32, 0.0)) * 9.0);
    float shoulder = exp(-dot(p - vec3(-0.36, 0.82, 0.28), p - vec3(-0.36, 0.82, 0.28)) * 6.0);
    float flankCool = exp(-dot(p - vec3(0.18, 0.62, 0.36), p - vec3(0.18, 0.62, 0.36)) * 4.0);
    float jetT = clamp(0.32 + 0.38 * f.w + 0.22 * frontHot + 0.45 * forehead + 0.32 * shoulder - 0.38 * flankCool + 0.06 * sin(p.x * 3.14 - uTime * 3.0), 0.04, 0.99);

    vec3 baseJet = jet(jetT);
    vec3 lDir = normalize(vec3(-0.5, 0.85, 0.6));
    float diff = max(dot(n, lDir), 0.0);
    float rim = pow(1.0 - max(dot(n, -rd), 0.0), 3.0);
    vec3 cowCol = baseJet * (0.64 + 0.40 * diff) + vec3(0.08) * rim;

    if (uShowArrows > 0.5) {
      vec2 uvBody = fract(vec2(p.x, p.y + p.z * 0.35) / 0.14) - 0.5;
      vec2 dirBody = vec2(1.0 + (f.x - 0.5) * 0.6, (f.y - 0.5) * 0.8 - n.x * 0.35);
      float aMask = arrowMask(uvBody, dirBody);
      cowCol = mix(cowCol, vec3(0.04, 0.04, 0.05), aMask * 0.78);
    }
    col = cowCol;
  }

  if (uShowSlice > 0.5) {
    vec3 nPl = vec3(0.0, 0.0, 1.0);
    vec3 p0 = vec3(0.0, 0.0, (uSlicePos * 2.0 - 1.0) * 1.45);
    if (uSliceAxis == 0) {
      nPl = vec3(1.0, 0.0, 0.0);
      p0 = vec3((uSlicePos * 2.0 - 1.0) * 2.2, 0.0, 0.0);
    } else if (uSliceAxis == 1) {
      nPl = vec3(0.0, 1.0, 0.0);
      p0 = vec3(0.0, uSlicePos * 2.4, 0.0);
    }
    float denom = dot(rd, nPl);
    if (abs(denom) > 1e-4) {
      float tS = dot(p0 - ro, nPl) / denom;
      if (tS > 0.05 && tS < min(tCow, tGround)) {
        vec3 pS = ro + rd * tS;
        if (abs(pS.x) <= 2.35 && pS.y >= 0.0 && pS.y <= 2.45 && abs(pS.z) <= 1.55) {
          vec4 fS = sampleField(pS);
          float val = clamp(0.5 + (fS.y - 0.5) * 1.8, 0.0, 1.0);
          vec3 sCol = jet(val);
          float alpha = clamp(abs(val - 0.5) * 1.15 + 0.16, 0.16, 0.70);
          col = mix(col, sCol, alpha);
        }
      }
    }
  }

  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

export class CpuFallbackRenderer {
  readonly sim: CpuCowFdtd;
  private readonly gl: WebGL2RenderingContext | null;
  private readonly prog: WebGLProgram | null = null;
  private readonly tex: WebGLTexture | null = null;
  private readonly texData: Uint8Array;

  constructor(canvas: HTMLCanvasElement) {
    const spec = makeGridSpec(44, 28, 28, 0.116);
    this.sim = new CpuCowFdtd(spec);
    this.texData = new Uint8Array(spec.nx * spec.ny * 4);

    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true });
    this.gl = gl;
    if (gl) {
      const vs = gl.createShader(gl.VERTEX_SHADER)!;
      gl.shaderSource(vs, VS_GL2);
      gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
      gl.shaderSource(fs, FS_GL2);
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

  render(canvas: HTMLCanvasElement, cam: CameraState, slice: SliceState, timeSec: number): void {
    const gl = this.gl;
    if (!gl || !this.prog || !this.tex) return;

    const { nx, ny, nz, dx } = this.sim.spec;
    const kMid = Math.floor(nz * 0.5);
    const strideZ = nx * ny;
    const offZ = kMid * strideZ;
    const { ex, ey, ez, eMag } = this.sim;

    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const idx = offZ + j * nx + i;
        const o = (j * nx + i) * 4;
        this.texData[o] = Math.max(0, Math.min(255, Math.round((0.5 + 0.5 * Math.tanh(ex[idx] * 0.6)) * 255)));
        this.texData[o + 1] = Math.max(0, Math.min(255, Math.round((0.5 + 0.5 * Math.tanh(ey[idx] * 0.6)) * 255)));
        this.texData[o + 2] = Math.max(0, Math.min(255, Math.round((0.5 + 0.5 * Math.tanh(ez[idx] * 0.6)) * 255)));
        this.texData[o + 3] = Math.max(0, Math.min(255, Math.round(Math.min(1, eMag[idx] * 0.7) * 255)));
      }
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, nx, ny, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.texData);

    const target = [0.0, 0.78, 0.0];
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
    gl.uniform3f(u('uDomSize'), nx * dx, ny * dx, nz * dx);
    gl.uniform3f(u('uGridDims'), nx, ny, nz);
    gl.uniform1f(u('uAspect'), canvas.width / Math.max(1, canvas.height));
    gl.uniform1f(u('uFovTan'), Math.tan((34 * Math.PI) / 180 / 2));
    gl.uniform1f(u('uTime'), timeSec);
    gl.uniform1f(u('uGroundY'), Math.max(2, Math.round(0.16 / dx)) * dx);
    gl.uniform1i(u('uSliceAxis'), slice.axis);
    gl.uniform1f(u('uSlicePos'), slice.pos);
    gl.uniform1f(u('uShowSlice'), slice.showSlice ? 1 : 0);
    gl.uniform1f(u('uShowArrows'), slice.showArrows ? 1 : 0);
    gl.uniform1i(u('uFieldTex'), 0);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
