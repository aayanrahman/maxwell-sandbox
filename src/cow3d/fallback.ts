import { MAT_COW, MAT_PEC, makeGridSpec, type GridSpec } from './constants';
import { CpuCowFdtd } from './cpuSolver';
import { buildGenericStealthJetMesh, loadHolsteinCowMesh, type TriMesh } from './mesh';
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

// Classic ANSYS Fluent / CFD rainbow jet colormap (deep blue -> cyan -> green -> yellow -> orange -> red)
const JET_GLSL = `
vec3 jetColormap(float tIn) {
  float t = clamp(tIn, 0.0, 1.0);
  float r = clamp(1.5 - abs(4.0 * t - 3.0), 0.0, 1.0);
  float g = clamp(1.5 - abs(4.0 * t - 2.0), 0.0, 1.0);
  float b = clamp(1.5 - abs(4.0 * t - 1.0), 0.0, 1.0);
  return vec3(r, g, b);
}
`;

// ---- Mesh shader (Realistic CC0 Holstein Cow or Generic Stealth Jet with smooth live 3D FDTD |E| jet colormap) ----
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

  // Sample interpolated 3D FDTD |E| field smoothly just outside the anatomical surface
  vec3 sampleP = vMeshLocal + n * (uIsJet > 0.5 ? 0.85 : 0.11);
  vec3 uvw = vec3(
    (sampleP.x + uSimCenter.x) / uDomSize.x,
    (sampleP.y + uSimYOffset) / uDomSize.y,
    (sampleP.z + uSimCenter.z) / uDomSize.z
  );
  float emag = texture(uField3D, clamp(uvw, 0.02, 0.98)).r;

  // Smooth ANSYS rainbow jet colormap (deep blue in shadow/belly -> cyan/green flank -> yellow/red peaks)
  float t = clamp(pow(emag, 0.65) * 1.18, 0.04, 0.99);
  vec3 jet = jetColormap(t);

  // Clean ANSYS-style directional + hemisphere shading so ears, poll, ribs, udder, hooves stay crisp
  vec3 l1 = normalize(vec3(-0.45, 0.85, 0.55));
  vec3 l2 = normalize(vec3(0.55, 0.45, -0.60));
  float diff = 0.68 + 0.26 * max(dot(n, l1), 0.0) + 0.10 * max(dot(n, l2), 0.0);
  float spec = pow(max(dot(reflect(-l1, n), v), 0.0), uIsJet > 0.5 ? 32.0 : 18.0);
  float rim = pow(1.0 - max(dot(n, v), 0.0), 3.0);

  vec3 col = jet * diff + vec3(0.95) * spec * (uIsJet > 0.5 ? 0.25 : 0.10);
  col = mix(col, col * 0.72, rim * 0.35);
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

// ---- Slice & ANSYS-meme colored rectangular ground plane shader ----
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
  float t = clamp(pow(emag, 0.75) * 1.15, 0.0, 1.0);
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

const FS_GROUND_MEME = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vUv;
in vec3 vPos;
out vec4 outColor;

uniform vec3 uDomSize;
uniform vec3 uSimCenter;
uniform float uGroundSampleY;
uniform float uIsJet;
uniform sampler3D uField3D;

${JET_GLSL}

void main() {
  if (uIsJet > 0.5) {
    // Clean studio floor under the stealth jet
    float r = length(vPos.xz * vec2(0.75, 1.15));
    float shadow = exp(-r * r * 1.35) * 0.14;
    float gx = abs(fract(vPos.x * 2.0) - 0.5);
    float gz = abs(fract(vPos.z * 2.0) - 0.5);
    float grid = smoothstep(0.475, 0.495, max(gx, gz)) * 0.08;
    float fade = 1.0 - smoothstep(1.8, 3.2, length(vPos.xz));
    vec3 col = vec3(1.0) - vec3(shadow + grid) * fade;
    outColor = vec4(col, fade * (shadow + grid) * 2.2);
    return;
  }

  // Classic ANSYS CFD cow meme flat rectangular ground plane colored with live FDTD |E| jet map
  vec3 uvw = vec3(
    (vPos.x + uSimCenter.x) / uDomSize.x,
    uGroundSampleY / uDomSize.y,
    (vPos.z + uSimCenter.z) / uDomSize.z
  );
  float emag = texture(uField3D, clamp(uvw, 0.02, 0.98)).r;
  // Bias the ambient ground-plane level into warm amber/orange/yellow like the ANSYS meme,
  // with live scattered wake & hoof shadows dropping into green/cyan or peaking to deep red!
  float t = clamp(0.48 + (pow(emag, 0.70) - 0.42) * 0.85, 0.16, 0.99);
  vec3 col = jetColormap(t);
  // Subtle contact darkening directly beneath the cow's belly/hooves
  float shadow = exp(-((vPos.x * vPos.x) * 0.85 + (vPos.z * vPos.z) * 4.5)) * 0.14;
  col *= (1.0 - shadow);
  outColor = vec4(col, 1.0);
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
  /** Pre-selected well-spaced surface anchor indices for dense tangent CFD arrows */
  arrowVertIndices: Uint32Array;
}

/**
 * Spatial hash subsampling of mesh vertices so surface vector arrows are
 * densely and evenly distributed over head, ears, neck, flanks, udder, and legs.
 */
function selectSurfaceArrowAnchors(mesh: TriMesh, cellSizeM: number): Uint32Array {
  const seen = new Set<string>();
  const picked: number[] = [];
  const vCount = mesh.positions.length / 3;
  for (let v = 0; v < vCount; v++) {
    const x = mesh.positions[v * 3];
    const y = mesh.positions[v * 3 + 1];
    const z = mesh.positions[v * 3 + 2];
    const key = `${Math.floor(x / cellSizeM)},${Math.floor(y / cellSizeM)},${Math.floor(z / cellSizeM)}`;
    if (!seen.has(key)) {
      seen.add(key);
      picked.push(v);
    }
  }
  return new Uint32Array(picked);
}

export class WebGl2CowFallback {
  readonly spec: GridSpec;
  readonly highRes: boolean;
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

  constructor(canvas: HTMLCanvasElement, opts: { highRes?: boolean } = {}) {
    this.canvas = canvas;
    this.highRes = opts.highRes ?? false;
    // Use higher-resolution 112x68x68 (dx = 4.5 cm, ~518k cells) for offline hero capture,
    // and 64x42x42 (dx = 8.0 cm) for snappy real-time interactive CPU fallback.
    this.spec = this.highRes
      ? makeGridSpec(112, 68, 68, 0.045)
      : makeGridSpec(64, 42, 42, 0.08);

    const cowMesh = loadHolsteinCowMesh(2.6);
    this.fdtd = new CpuCowFdtd(this.spec, {
      mesh: cowMesh,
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
    this.groundProg = this.linkProgram(VS_QUAD, FS_GROUND_MEME);
    this.lineProg = this.linkProgram(VS_LINES, FS_LINES);

    this.cowBuf = this.uploadMesh(cowMesh, 0.078);
    this.jetBuf = this.uploadMesh(buildGenericStealthJetMesh(16.0), 0.75);

    this.quadVao = gl.createVertexArray()!;
    this.quadVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);

    this.lineVao = gl.createVertexArray()!;
    this.lineVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.lineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
    gl.bindVertexArray(null);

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

  private uploadMesh(mesh: TriMesh, arrowCellM: number): MeshBuffers {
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
    const arrowVertIndices = selectSurfaceArrowAnchors(mesh, arrowCellM);
    return { vao, vboPos, vboNorm, ibo, indexCount: mesh.indices.length, mesh, arrowVertIndices };
  }

  getTarget(): RadarTargetId {
    return this.target;
  }

  setTarget(target: RadarTargetId, yawDeg = this.yawDeg): void {
    this.target = target;
    this.yawDeg = yawDeg;
    const yawRad = (yawDeg * Math.PI) / 180;
    if (target === 'cow') {
      const spec = this.highRes
        ? makeGridSpec(112, 68, 68, 0.045)
        : makeGridSpec(64, 42, 42, 0.08);
      this.fdtd = new CpuCowFdtd(spec, {
        mesh: this.cowBuf.mesh,
        targetMatId: MAT_COW,
        yawRad,
        includeGround: true,
      });
    } else {
      const spec = this.highRes
        ? makeGridSpec(96, 44, 68, 0.28)
        : makeGridSpec(72, 34, 52, 0.34);
      this.fdtd = new CpuCowFdtd(spec, {
        mesh: this.jetBuf.mesh,
        targetMatId: MAT_PEC,
        yawRad,
        includeGround: false,
      });
    }
    const { nx, ny, nz } = this.fdtd.spec;
    this.fieldBytes = new Uint8Array(nx * ny * nz);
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
    const inv = 255 / (peak * 0.88);
    for (let i = 0; i < eMag.length; i++) {
      const v = eMag[i] * inv;
      this.fieldBytes[i] = v > 255 ? 255 : v < 0 ? 0 : v | 0;
    }
    gl.bindTexture(gl.TEXTURE_3D, this.fieldTex3D);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, nx, ny, nz, 0, gl.RED, gl.UNSIGNED_BYTE, this.fieldBytes);
  }

  private buildMemeVectorArrows(
    activeBuf: MeshBuffers,
    yawRad: number,
    displayScale: number,
    displayOffset: [number, number, number],
  ): Float32Array {
    const verts: number[] = [];
    const isJet = this.target === 'jet';
    const { nx, ny, nz, dx } = this.fdtd.spec;
    const domW = nx * dx;
    const domH = ny * dx;
    const domD = nz * dx;
    const sy = nx;
    const sz = nx * ny;
    const groundCells = isJet ? 0 : Math.max(2, Math.round((domH * 0.05) / dx));

    const pushArrow = (
      x: number, y: number, z: number,
      dxA: number, dyA: number, dzA: number,
      nxN: number, nyN: number, nzN: number,
    ) => {
      const x2 = x + dxA;
      const y2 = y + dyA;
      const z2 = z + dzA;
      verts.push(x, y, z, x2, y2, z2);
      const len = Math.hypot(dxA, dyA, dzA) || 1;
      const ux = dxA / len;
      const uy = dyA / len;
      const uz = dzA / len;
      // Tangent-plane perpendicular wing: side = cross(normal, dir)
      let sx = nyN * uz - nzN * uy;
      let syW = nzN * ux - nxN * uz;
      let szW = nxN * uy - nyN * ux;
      const sl = Math.hypot(sx, syW, szW) || 1;
      sx /= sl; syW /= sl; szW /= sl;
      const head = len * 0.34;
      const wing = len * 0.17;
      verts.push(x2, y2, z2, x2 - ux * head + sx * wing, y2 - uy * head + syW * wing, z2 - uz * head + szW * wing);
      verts.push(x2, y2, z2, x2 - ux * head - sx * wing, y2 - uy * head - syW * wing, z2 - uz * head - szW * wing);
    };

    const cosY = Math.cos(yawRad);
    const sinY = Math.sin(yawRad);

    // 1. Dense small black vector arrows hugging the cow's / jet's 3D surface (ANSYS CFD meme style)
    const anchors = activeBuf.arrowVertIndices;
    const pos = activeBuf.mesh.positions;
    const norm = activeBuf.mesh.normals;
    const surfaceLift = 0.012;
    const baseLen = isJet ? 0.14 : 0.085;

    for (let a = 0; a < anchors.length; a++) {
      const v = anchors[a] * 3;
      const lx = pos[v];
      const ly = pos[v + 1];
      const lz = pos[v + 2];
      const rx = lx * cosY + lz * sinY;
      const rz = -lx * sinY + lz * cosY;

      const n0x = norm[v];
      const n0y = norm[v + 1];
      const n0z = norm[v + 2];
      const nxW = n0x * cosY + n0z * sinY;
      const nyW = n0y;
      const nzW = -n0x * sinY + n0z * cosY;

      const wx = rx * displayScale + displayOffset[0] + nxW * surfaceLift;
      const wy = ly * displayScale + displayOffset[1] + nyW * surfaceLift;
      const wz = rz * displayScale + displayOffset[2] + nzW * surfaceLift;

      // Sample live FDTD field perturbation near this surface point
      const gi = Math.max(2, Math.min(nx - 3, Math.floor((rx + domW * 0.52) / dx)));
      const gj = Math.max(2, Math.min(ny - 3, Math.floor((ly + groundCells * dx) / dx)));
      const gk = Math.max(2, Math.min(nz - 3, Math.floor((rz + domD * 0.5) / dx)));
      const idx = gi + sy * gj + sz * gk;
      const ey = this.fdtd.ey[idx];
      const ez = this.fdtd.ez[idx];

      // Flow direction (+x with subtle FDTD deflection), projected tangent to surface normal
      let fx = 1.0;
      let fy = Math.max(-0.28, Math.min(0.28, ey * 0.18));
      let fz = Math.max(-0.25, Math.min(0.25, ez * 0.18));
      const dotN = fx * nxW + fy * nyW + fz * nzW;
      fx -= dotN * nxW;
      fy -= dotN * nyW;
      fz -= dotN * nzW;
      const fl = Math.hypot(fx, fy, fz);
      if (fl < 0.15) continue;
      fx /= fl; fy /= fl; fz /= fl;

      pushArrow(wx, wy, wz, fx * baseLen, fy * baseLen, fz * baseLen, nxW, nyW, nzW);
    }

    // 2. Dense rows of small black arrows across the flat rectangular ground plane (like the ANSYS meme!)
    if (!isJet) {
      const jGround = Math.min(ny - 3, groundCells + 2);
      const nRowsX = 24;
      const nRowsZ = 15;
      for (let iz = 0; iz < nRowsZ; iz++) {
        const wz = -1.08 + (iz / (nRowsZ - 1)) * 2.16;
        for (let ix = 0; ix < nRowsX; ix++) {
          const wx = -1.80 + (ix / (nRowsX - 1)) * 3.60;
          const gi = Math.max(2, Math.min(nx - 3, Math.floor((wx + domW * 0.52) / dx)));
          const gk = Math.max(2, Math.min(nz - 3, Math.floor((wz + domD * 0.5) / dx)));
          const idx = gi + sy * jGround + sz * gk;
          const ez = this.fdtd.ez[idx];
          const deflectZ = Math.max(-0.025, Math.min(0.025, ez * 0.025));
          pushArrow(wx, 0.012, wz, 0.105, 0.0, deflectZ, 0, 1, 0);
        }
      }
    } else {
      // Sparse ambient flow arrows around the stealth jet
      for (const wy of [0.35, 1.05]) {
        for (const wz of [-1.05, -0.45, 0.45, 1.05]) {
          for (const wx of [-1.65, -0.95, -0.25, 0.45, 1.15, 1.75]) {
            pushArrow(wx, wy, wz, 0.16, 0.0, 0.0, 0, 1, 0);
          }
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
    const proj = mat4Perspective((36 * Math.PI) / 180, w / Math.max(1, h), 0.1, 40.0);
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
    const groundCells = isJet ? 0 : Math.max(2, Math.round((domH * 0.05) / dx));

    // 1. Flat rectangular ANSYS-meme ground plane colored with live FDTD |E| jet colormap
    gl.useProgram(this.groundProg);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.groundProg, 'uViewProj'), false, viewProj);
    gl.uniform3f(gl.getUniformLocation(this.groundProg, 'uDomSize'), domW, domH, domD);
    gl.uniform3f(gl.getUniformLocation(this.groundProg, 'uSimCenter'), domW * 0.52, domH * 0.5, domD * 0.5);
    gl.uniform1f(gl.getUniformLocation(this.groundProg, 'uGroundSampleY'), (groundCells + 2.5) * dx);
    gl.uniform1f(gl.getUniformLocation(this.groundProg, 'uIsJet'), isJet ? 1.0 : 0.0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_3D, this.fieldTex3D);
    gl.uniform1i(gl.getUniformLocation(this.groundProg, 'uField3D'), 0);

    const gxHalf = isJet ? 3.2 : 1.95;
    const gzHalf = isJet ? 3.2 : 1.20;
    const gQuad = new Float32Array([
      -gxHalf, 0.0, -gzHalf, 0, 0,
       gxHalf, 0.0, -gzHalf, 1, 0,
       gxHalf, 0.0,  gzHalf, 1, 1,
      -gxHalf, 0.0, -gzHalf, 0, 0,
       gxHalf, 0.0,  gzHalf, 1, 1,
      -gxHalf, 0.0,  gzHalf, 0, 1,
    ]);
    if (isJet) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
    }
    gl.bindVertexArray(this.quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, gQuad, gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    if (isJet) {
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    // 2. Smooth triangle mesh (Realistic Holstein Cow OR Generic Faceted Stealth Jet)
    const activeBuf = isJet ? this.jetBuf : this.cowBuf;
    const meshMidY = 0.5 * (activeBuf.mesh.bounds.minY + activeBuf.mesh.bounds.maxY);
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

    // 3. Dense small black vector arrows hugging cow surface AND ground plane
    if (opts.showVectors) {
      const arrowVerts = this.buildMemeVectorArrows(activeBuf, yawRad, displayScale, displayOffset);
      gl.useProgram(this.lineProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.lineProg, 'uViewProj'), false, viewProj);
      gl.uniform4f(gl.getUniformLocation(this.lineProg, 'uColor'), 0.05, 0.06, 0.08, 0.90);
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

      const zPlane = (opts.slicePos * 2.0 - 1.0) * 1.18;
      const xHalf = 1.95;
      const yMax = 2.05;
      const sQuad = new Float32Array([
        -xHalf, 0.01, zPlane, 0, 0,
         xHalf, 0.01, zPlane, 1, 0,
         xHalf, yMax, zPlane, 1, 1,
        -xHalf, 0.01, zPlane, 0, 0,
         xHalf, yMax, zPlane, 1, 1,
        -xHalf, yMax, zPlane, 0, 1,
      ]);

      gl.useProgram(this.sliceProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.sliceProg, 'uViewProj'), false, viewProj);
      gl.uniform1f(gl.getUniformLocation(this.sliceProg, 'uSliceZNorm'), opts.slicePos);
      gl.uniform1f(gl.getUniformLocation(this.sliceProg, 'uOpacity'), 0.58);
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
      backend: this.highRes ? 'High-Res 3D FDTD (WebGL2)' : 'WebGL2 CPU-FDTD',
      gridLabel: `${nx}×${ny}×${nz} (${(dx * 100).toFixed(1)} cm)`,
      stepCount: this.fdtd.stepCount,
      simTimeNs: this.fdtd.stepCount * dt * 1e9,
      cowMeanEMag: m.cowMeanEMag,
      cowMaxEMag: m.cowMaxEMag,
    };
  }
}
