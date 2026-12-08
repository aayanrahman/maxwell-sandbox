import { MAT_COW, MAT_PEC, makeGridSpec, type GridSpec } from './constants';
import { CpuCowFdtd } from './cpuSolver';
import { buildGenericStealthJetMesh, loadSpotCowMesh, type TriMesh } from './mesh';
import type { CameraState, CowHudStats, RenderOptions } from './webgpuSim';

export type RadarTargetId = 'cow' | 'jet';

// ---- Matrix helpers (column-major 4x4 for WebGL2) ----
function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1.0 / Math.tan(fovRad * 0.5);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

function mat4LookAt(eye: [number, number, number], target: [number, number, number], up: [number, number, number]): Float32Array {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len; zy /= len; zz /= len;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  len = Math.hypot(xx, xy, xz) || 1;
  xx /= len; xy /= len; xz /= len;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const m = new Float32Array(16);
  m[0] = xx; m[1] = yx; m[2] = zx; m[3] = 0;
  m[4] = xy; m[5] = yy; m[6] = zy; m[7] = 0;
  m[8] = xz; m[9] = yz; m[10] = zz; m[11] = 0;
  m[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  m[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  m[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  m[15] = 1;
  return m;
}

function mat4Mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

const JET_GLSL = `
vec3 jetColormap(float tIn) {
  float t = clamp(tIn, 0.0, 1.0);
  float r = clamp(1.5 - abs(4.0 * t - 3.0), 0.0, 1.0);
  float g = clamp(1.5 - abs(4.0 * t - 2.0), 0.0, 1.0);
  float b = clamp(1.5 - abs(4.0 * t - 1.0), 0.0, 1.0);
  return vec3(r, g, b);
}
`;

// ---- Mesh shader (Spot cow or Generic Stealth Jet with live 3D FDTD |E| jet colormap) ----
const VS_MESH = `#version 300 es
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;

uniform mat4 uViewProj;
uniform float uYawRad;
uniform float uDisplayScale;
uniform vec3 uDisplayOffset;

out vec3 vWorldPos;
out vec3 vMeshLocal;
out vec3 vNormal;

void main() {
  float c = cos(uYawRad);
  float s = sin(uYawRad);
  vec3 rotP = vec3(aPos.x * c + aPos.z * s, aPos.y, -aPos.x * s + aPos.z * c);
  vec3 rotN = normalize(vec3(aNormal.x * c + aNormal.z * s, aNormal.y, -aNormal.x * s + aNormal.z * c));
  vMeshLocal = rotP;
  vec3 wp = rotP * uDisplayScale + uDisplayOffset;
  vWorldPos = wp;
  vNormal = rotN;
  gl_Position = uViewProj * vec4(wp, 1.0);
}
`;

const FS_MESH = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec3 vWorldPos;
in vec3 vMeshLocal;
in vec3 vNormal;
out vec4 outColor;

uniform vec3 uCamPos;
uniform vec3 uDomSize;
uniform vec3 uSimCenter;
uniform float uSimYOffset;
uniform float uIsJet;
uniform sampler3D uField3D;

${JET_GLSL}

void main() {
  vec3 n = normalize(vNormal);
  vec3 v = normalize(uCamPos - vWorldPos);

  // Map mesh-space coordinates directly into the 3D FDTD volume (sample exterior surface field)
  vec3 sampleP = vMeshLocal + n * (uIsJet > 0.5 ? 0.95 : 0.16);
  vec3 uvw = vec3(
    (sampleP.x + uSimCenter.x) / uDomSize.x,
    (sampleP.y + uSimYOffset) / uDomSize.y,
    (sampleP.z + uSimCenter.z) / uDomSize.z
  );
  float emag = texture(uField3D, clamp(uvw, 0.02, 0.98)).r;

  // Map live FDTD |E| across the full ANSYS rainbow jet spectrum (blue -> cyan -> green -> yellow -> red)
  float t = clamp(pow(emag, 0.62) * 1.25, 0.05, 0.98);
  vec3 jet = jetColormap(t);

  // Clean studio lighting (keeps ANSYS CFD meme brightness while revealing 3D sculpted form)
  vec3 l1 = normalize(vec3(-0.45, 0.85, 0.55));
  vec3 l2 = normalize(vec3(0.65, 0.45, -0.55));
  float diff = 0.60 + 0.34 * max(dot(n, l1), 0.0) + 0.14 * max(dot(n, l2), 0.0);
  float spec = pow(max(dot(reflect(-l1, n), v), 0.0), uIsJet > 0.5 ? 36.0 : 20.0);
  float rim = pow(1.0 - max(dot(n, v), 0.0), 2.5);

  vec3 col = jet * diff + vec3(0.95) * spec * (uIsJet > 0.5 ? 0.32 : 0.18);
  // Subtle dark contour rim so the silhouette pops sharply on the pure white ANSYS backdrop
  col = mix(col, col * 0.62, rim * 0.45);
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

// ---- Slice & ground quad shader ----
const VS_QUAD = `#version 300 es
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec2 aUv;
uniform mat4 uViewProj;
out vec2 vUv;
out vec3 vPos;
void main() {
  vUv = aUv;
  vPos = aPos;
  gl_Position = uViewProj * vec4(aPos, 1.0);
}
`;

const FS_SLICE = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vUv;
in vec3 vPos;
out vec4 outColor;

uniform float uSliceZNorm;
uniform sampler3D uField3D;
uniform float uOpacity;

${JET_GLSL}

void main() {
  float emag = texture(uField3D, vec3(vUv.x, vUv.y, clamp(uSliceZNorm, 0.02, 0.98))).r;
  float t = clamp(pow(emag, 0.78) * 1.15, 0.0, 1.0);
  vec3 col = jetColormap(t);
  float border = max(
    smoothstep(0.492, 0.5, abs(vUv.x - 0.5)),
    smoothstep(0.492, 0.5, abs(vUv.y - 0.5))
  );
  col = mix(col, vec3(0.12, 0.16, 0.24), border * 0.7);
  float alpha = clamp(uOpacity * (0.14 + 0.72 * t) + border * 0.4, 0.0, 0.85);
  outColor = vec4(col, alpha);
}
`;

const FS_GROUND = `#version 300 es
precision highp float;
in vec2 vUv;
in vec3 vPos;
out vec4 outColor;

void main() {
  // Subtle light gray grid + soft contact shadow under the target on pure white backdrop
  float r = length(vPos.xz * vec2(0.75, 1.15));
  float shadow = exp(-r * r * 1.35) * 0.14;
  float gx = abs(fract(vPos.x * 2.0) - 0.5);
  float gz = abs(fract(vPos.z * 2.0) - 0.5);
  float grid = smoothstep(0.475, 0.495, max(gx, gz)) * 0.08;
  float fade = 1.0 - smoothstep(1.8, 3.2, length(vPos.xz));
  vec3 col = vec3(1.0) - vec3(shadow + grid) * fade;
  outColor = vec4(col, fade * (shadow + grid) * 2.2);
}
`;

// ---- Crisp black 3D vector arrows shader (ANSYS CFD meme style) ----
const VS_LINES = `#version 300 es
layout(location = 0) in vec3 aPos;
uniform mat4 uViewProj;
void main() {
  gl_Position = uViewProj * vec4(aPos, 1.0);
}
`;

const FS_LINES = `#version 300 es
precision highp float;
uniform vec4 uColor;
out vec4 outColor;
void main() {
  outColor = uColor;
}
`;

interface MeshBuffers {
  vao: WebGLVertexArrayObject;
  vboPos: WebGLBuffer;
  vboNorm: WebGLBuffer;
  ibo: WebGLBuffer;
  indexCount: number;
  mesh: TriMesh;
}

export class WebGl2CowFallback {
  readonly spec: GridSpec;
  fdtd: CpuCowFdtd;
  private target: RadarTargetId = 'cow';
  private yawDeg = 0;

  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly meshProg: WebGLProgram;
  private readonly sliceProg: WebGLProgram;
  private readonly groundProg: WebGLProgram;
  private readonly lineProg: WebGLProgram;

  private readonly cowBuf: MeshBuffers;
  private readonly jetBuf: MeshBuffers;
  private readonly quadVao: WebGLVertexArrayObject;
  private readonly quadVbo: WebGLBuffer;
  private readonly lineVao: WebGLVertexArrayObject;
  private readonly lineVbo: WebGLBuffer;
  private readonly fieldTex3D: WebGLTexture;
  private fieldBytes: Uint8Array;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.spec = makeGridSpec(64, 42, 42, 0.08);
    this.fdtd = new CpuCowFdtd(this.spec, {
      mesh: loadSpotCowMesh(2.0),
      targetMatId: MAT_COW,
      yawRad: 0,
      includeGround: true,
    });

    const gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      depth: true,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error('WebGL2 unavailable');
    this.gl = gl;

    this.meshProg = this.linkProgram(VS_MESH, FS_MESH);
    this.sliceProg = this.linkProgram(VS_QUAD, FS_SLICE);
    this.groundProg = this.linkProgram(VS_QUAD, FS_GROUND);
    this.lineProg = this.linkProgram(VS_LINES, FS_LINES);

    this.cowBuf = this.uploadMesh(loadSpotCowMesh(2.0));
    this.jetBuf = this.uploadMesh(buildGenericStealthJetMesh(16.0));

    // Dynamic quad VAO (pos3 + uv2)
    this.quadVao = gl.createVertexArray()!;
    this.quadVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);

    // Dynamic line VAO for black CFD vector arrows
    this.lineVao = gl.createVertexArray()!;
    this.lineVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.lineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
    gl.bindVertexArray(null);

    // 3D texture for live FDTD |E| volume
    this.fieldTex3D = gl.createTexture()!;
    this.fieldBytes = new Uint8Array(this.spec.nx * this.spec.ny * this.spec.nz);
    gl.bindTexture(gl.TEXTURE_3D, this.fieldTex3D);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  }

  private compile(type: number, src: string): WebGLShader {
    const gl = this.gl;
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(sh) ?? 'shader compile failed');
    }
    return sh;
  }

  private linkProgram(vsSrc: string, fsSrc: string): WebGLProgram {
    const gl = this.gl;
    const prog = gl.createProgram()!;
    gl.attachShader(prog, this.compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, this.compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) ?? 'program link failed');
    }
    return prog;
  }

  private uploadMesh(mesh: TriMesh): MeshBuffers {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);

    const vboPos = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vboPos);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    const vboNorm = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vboNorm);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.normals, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

    const ibo = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);

    gl.bindVertexArray(null);
    return { vao, vboPos, vboNorm, ibo, indexCount: mesh.indices.length, mesh };
  }

  getTarget(): RadarTargetId {
    return this.target;
  }

  setTarget(target: RadarTargetId, yawDeg = this.yawDeg): void {
    this.target = target;
    this.yawDeg = yawDeg;
    const yawRad = (yawDeg * Math.PI) / 180;
    if (target === 'cow') {
      const spec = makeGridSpec(64, 42, 42, 0.08);
      this.fdtd = new CpuCowFdtd(spec, {
        mesh: this.cowBuf.mesh,
        targetMatId: MAT_COW,
        yawRad,
        includeGround: true,
      });
    } else {
      const spec = makeGridSpec(72, 34, 52, 0.34);
      this.fdtd = new CpuCowFdtd(spec, {
        mesh: this.jetBuf.mesh,
        targetMatId: MAT_PEC,
        yawRad,
        includeGround: false,
      });
    }
    const { nx, ny, nz } = this.fdtd.spec;
    this.fieldBytes = new Uint8Array(nx * ny * nz);
    // Warm up a few steps so the rainbow field is visible immediately on toggle
    this.fdtd.step(48);
  }

  setYawDeg(yawDeg: number): void {
    this.yawDeg = yawDeg;
  }

  step(count = 1): void {
    this.fdtd.step(count);
  }

  reset(): void {
    this.fdtd.reset();
  }

  private uploadFieldVolume(): void {
    const gl = this.gl;
    const { nx, ny, nz } = this.fdtd.spec;
    const eMag = this.fdtd.eMag;
    const sy = nx;
    const sz = nx * ny;
    // Normalize by the peak |E| in the target scattering region (excluding the source-plane strip)
    const iStart = Math.min(nx - 2, this.fdtd.wave.srcX + 5);
    let peak = 0.05;
    for (let k = 4; k < nz - 4; k += 2) {
      const kOff = k * sz;
      for (let j = 4; j < ny - 4; j += 2) {
        const jkOff = kOff + j * sy;
        for (let i = iStart; i < nx - 4; i += 2) {
          const v = eMag[jkOff + i];
          if (v > peak) peak = v;
        }
      }
    }
    const inv = 255 / (peak * 0.85);
    for (let i = 0; i < eMag.length; i++) {
      const v = eMag[i] * inv;
      this.fieldBytes[i] = v > 255 ? 255 : v < 0 ? 0 : v | 0;
    }
    gl.bindTexture(gl.TEXTURE_3D, this.fieldTex3D);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, nx, ny, nz, 0, gl.RED, gl.UNSIGNED_BYTE, this.fieldBytes);
  }

  private buildVectorArrows(yawRad: number): Float32Array {
    // Crisp black 3D vector arrows flowing past the cow / jet (ANSYS CFD meme look)
    const verts: number[] = [];
    const { nx, ny, nz, dx } = this.fdtd.spec;
    const domW = nx * dx;
    const domH = ny * dx;
    const domD = nz * dx;
    const isJet = this.target === 'jet';
    const scale = isJet ? 2.6 / 16.0 : 1.0;

    const pushArrow = (x: number, y: number, z: number, dxA: number, dyA: number, dzA: number) => {
      const x2 = x + dxA;
      const y2 = y + dyA;
      const z2 = z + dzA;
      verts.push(x, y, z, x2, y2, z2);
      const len = Math.hypot(dxA, dyA, dzA) || 1;
      const ux = dxA / len;
      const uy = dyA / len;
      const uz = dzA / len;
      // Perpendicular wing vectors for arrowhead
      const px = -uz;
      const pz = ux;
      const head = len * 0.30;
      const wing = len * 0.15;
      verts.push(x2, y2, z2, x2 - ux * head + px * wing, y2 - uy * head + wing * 0.5, z2 - uz * head + pz * wing);
      verts.push(x2, y2, z2, x2 - ux * head - px * wing, y2 - uy * head - wing * 0.5, z2 - uz * head - pz * wing);
    };

    const layersY = isJet ? [0.45, 0.95, 1.45] : [0.22, 0.72, 1.25, 1.72];
    const zVals = [-0.85, -0.35, 0.0, 0.35, 0.85];
    const xVals = [-1.55, -1.10, -0.65, -0.20, 0.25, 0.70, 1.15, 1.55];

    const sy = nx;
    const sz = nx * ny;
    for (const wy of layersY) {
      for (const wz of zVals) {
        for (const wx of xVals) {
          // Sample live FDTD E-field perturbation to deflect the incident wave arrows
          const simX = wx / scale + domW * 0.52;
          const simY = wy / scale + (isJet ? domH * 0.35 : 0.16);
          const simZ = wz / scale + domD * 0.5;
          const gi = Math.max(2, Math.min(nx - 3, Math.floor(simX / dx)));
          const gj = Math.max(2, Math.min(ny - 3, Math.floor(simY / dx)));
          const gk = Math.max(2, Math.min(nz - 3, Math.floor(simZ / dx)));
          const idx = gi + sy * gj + sz * gk;
          if (this.fdtd.scene.material[idx] === MAT_COW || this.fdtd.scene.material[idx] === MAT_PEC) {
            continue;
          }
          const ey = this.fdtd.ey[idx];
          const ez = this.fdtd.ez[idx];
          const mag = this.fdtd.eMag[idx];
          const deflectY = Math.max(-0.08, Math.min(0.08, ey * 0.08));
          const deflectZ = Math.max(-0.06, Math.min(0.06, ez * 0.06));
          const len = 0.14 + Math.min(0.10, mag * 0.06);
          // Slight deflection around yawed body
          const c = Math.cos(yawRad * 0.15);
          pushArrow(wx, wy, wz, len * c, deflectY, deflectZ);
        }
      }
    }
    return new Float32Array(verts);
  }

  render(camera: CameraState, opts: RenderOptions): void {
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.viewport(0, 0, w, h);

    // Pure white ANSYS CFD-meme backdrop
    gl.clearColor(1.0, 1.0, 1.0, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);

    this.uploadFieldVolume();

    const eye: [number, number, number] = [
      camera.target[0] + camera.distance * Math.cos(camera.pitch) * Math.sin(camera.yaw),
      camera.target[1] + camera.distance * Math.sin(camera.pitch),
      camera.target[2] + camera.distance * Math.cos(camera.pitch) * Math.cos(camera.yaw),
    ];
    const proj = mat4Perspective((38 * Math.PI) / 180, w / Math.max(1, h), 0.1, 40.0);
    const view = mat4LookAt(eye, camera.target, [0, 1, 0]);
    const viewProj = mat4Mul(proj, view);

    const { nx, ny, nz, dx } = this.fdtd.spec;
    const domW = nx * dx;
    const domH = ny * dx;
    const domD = nz * dx;
    const isJet = this.target === 'jet';
    const displayScale = isJet ? 2.8 / 16.0 : 1.0;
    const displayOffset: [number, number, number] = isJet ? [0, 0.55, 0] : [0, 0.0, 0];
    const yawRad = (this.yawDeg * Math.PI) / 180;

    // 1. Subtle studio ground plane with soft contact shadow
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.useProgram(this.groundProg);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.groundProg, 'uViewProj'), false, viewProj);
    const gQuad = new Float32Array([
      -3.4, 0.0, -3.4, 0, 0,
       3.4, 0.0, -3.4, 1, 0,
       3.4, 0.0,  3.4, 1, 1,
      -3.4, 0.0, -3.4, 0, 0,
       3.4, 0.0,  3.4, 1, 1,
      -3.4, 0.0,  3.4, 0, 1,
    ]);
    gl.bindVertexArray(this.quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, gQuad, gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.depthMask(true);
    gl.disable(gl.BLEND);

    // 2. Real smooth triangle mesh (Spot cow OR Generic Faceted Stealth Jet) with live 3D FDTD jet colormap
    const activeBuf = isJet ? this.jetBuf : this.cowBuf;
    const meshMidY = 0.5 * (activeBuf.mesh.bounds.minY + activeBuf.mesh.bounds.maxY);
    const groundCells = isJet ? 0 : Math.max(2, Math.round((domH * 0.05) / dx));
    const simYOffset = isJet ? domH * 0.5 - meshMidY : groundCells * dx;

    gl.useProgram(this.meshProg);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.meshProg, 'uViewProj'), false, viewProj);
    gl.uniform1f(gl.getUniformLocation(this.meshProg, 'uYawRad'), yawRad);
    gl.uniform1f(gl.getUniformLocation(this.meshProg, 'uDisplayScale'), displayScale);
    gl.uniform3f(gl.getUniformLocation(this.meshProg, 'uDisplayOffset'), displayOffset[0], displayOffset[1], displayOffset[2]);
    gl.uniform3f(gl.getUniformLocation(this.meshProg, 'uCamPos'), eye[0], eye[1], eye[2]);
    gl.uniform3f(gl.getUniformLocation(this.meshProg, 'uDomSize'), domW, domH, domD);
    gl.uniform3f(gl.getUniformLocation(this.meshProg, 'uSimCenter'), domW * (isJet ? 0.54 : 0.52), domH * 0.5, domD * 0.5);
    gl.uniform1f(gl.getUniformLocation(this.meshProg, 'uSimYOffset'), simYOffset);
    gl.uniform1f(gl.getUniformLocation(this.meshProg, 'uIsJet'), isJet ? 1.0 : 0.0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_3D, this.fieldTex3D);
    gl.uniform1i(gl.getUniformLocation(this.meshProg, 'uField3D'), 0);

    gl.bindVertexArray(activeBuf.vao);
    gl.drawElements(gl.TRIANGLES, activeBuf.indexCount, gl.UNSIGNED_INT, 0);

    // 3. Crisp black 3D vector arrows (ANSYS CFD meme style)
    if (opts.showVectors) {
      const arrowVerts = this.buildVectorArrows(yawRad);
      gl.useProgram(this.lineProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.lineProg, 'uViewProj'), false, viewProj);
      gl.uniform4f(gl.getUniformLocation(this.lineProg, 'uColor'), 0.06, 0.08, 0.12, 0.92);
      gl.bindVertexArray(this.lineVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVbo);
      gl.bufferData(gl.ARRAY_BUFFER, arrowVerts, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.LINES, 0, arrowVerts.length / 3);
    }

    // 4. Draggable semi-transparent Z-slice plane showing live 150 MHz |E| field
    if (opts.showSlice) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);

      const zPlane = (opts.slicePos * 2.0 - 1.0) * 1.45;
      const xHalf = 2.05;
      const yMax = 2.35;
      const sQuad = new Float32Array([
        -xHalf, 0.02, zPlane, 0, 0,
         xHalf, 0.02, zPlane, 1, 0,
         xHalf, yMax, zPlane, 1, 1,
        -xHalf, 0.02, zPlane, 0, 0,
         xHalf, yMax, zPlane, 1, 1,
        -xHalf, yMax, zPlane, 0, 1,
      ]);

      gl.useProgram(this.sliceProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.sliceProg, 'uViewProj'), false, viewProj);
      gl.uniform1f(gl.getUniformLocation(this.sliceProg, 'uSliceZNorm'), opts.slicePos);
      gl.uniform1f(gl.getUniformLocation(this.sliceProg, 'uOpacity'), 0.62);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_3D, this.fieldTex3D);
      gl.uniform1i(gl.getUniformLocation(this.sliceProg, 'uField3D'), 0);

      gl.bindVertexArray(this.quadVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
      gl.bufferData(gl.ARRAY_BUFFER, sQuad, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    gl.bindVertexArray(null);
  }

  stats(): CowHudStats {
    const m = this.fdtd.metrics();
    const { nx, ny, nz, dx, dt } = this.fdtd.spec;
    return {
      backend: 'WebGL2 CPU-FDTD',
      gridLabel: `${nx}×${ny}×${nz} (${(dx * 100).toFixed(1)} cm)`,
      stepCount: this.fdtd.stepCount,
      simTimeNs: this.fdtd.stepCount * dt * 1e9,
      cowMeanEMag: m.cowMeanEMag,
      cowMaxEMag: m.cowMaxEMag,
    };
  }
}
