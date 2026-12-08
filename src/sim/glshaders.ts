import { LINE_HIT, MAX_SOURCES } from './constants';

/**
 * GLSL ES 3.00 image of the WGSL leapfrog.
 * One fragment owns one cell. Ping-pong is the caller's job: every texture
 * sampled here is the read copy, and the attachments are the write copy.
 *
 * Texture y = 0 is cell y = 0 (the top of the screen). Uploads are not
 * flipped, so the first CPU row lands on texel y = 0. The sim passes draw
 * with a viewport equal to the grid, so gl_FragCoord.xy is the cell.
 */

const SIM_VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/** H update. Attachments: hx, hy, psiH (psi.x on ∂Ez/∂x, psi.y on ∂Ez/∂y). */
export const GL_VERT_SIM = SIM_VERT;

export const GL_FRAG_H = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uEz;
uniform sampler2D uHx;
uniform sampler2D uHy;
uniform sampler2D uPsi;
uniform sampler2D uPml;
uniform int uWidth;
uniform int uHeight;
uniform int uPmlY;
uniform float uDb;

layout(location = 0) out vec4 outHx;
layout(location = 1) out vec4 outHy;
layout(location = 2) out vec4 outPsi;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int x = p.x;
  int y = p.y;
  vec4 hx = texelFetch(uHx, p, 0);
  vec4 hy = texelFetch(uHy, p, 0);
  vec4 psi = texelFetch(uPsi, p, 0);
  float ez = texelFetch(uEz, p, 0).r;

  if (y + 1 < uHeight) {
    vec3 face = texelFetch(uPml, ivec2(uPmlY + y, 1), 0).xyz;
    float dEz = texelFetch(uEz, ivec2(x, y + 1), 0).r - ez;
    float next = face.y * psi.g + face.x * dEz;
    psi.g = next;
    hx.r = hx.r - uDb * (dEz * face.z + next);
  }

  if (x + 1 < uWidth) {
    vec3 face = texelFetch(uPml, ivec2(x, 1), 0).xyz;
    float dEz = texelFetch(uEz, ivec2(x + 1, y), 0).r - ez;
    float next = face.y * psi.r + face.x * dEz;
    psi.r = next;
    hy.r = hy.r + uDb * (dEz * face.z + next);
  }

  outHx = hx;
  outHy = hy;
  outPsi = psi;
}
`;

/** E update, source injection, outer PEC frame. Attachments: ez, psiE. */
export const GL_FRAG_E = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;

uniform sampler2D uEz;
uniform sampler2D uHx;
uniform sampler2D uHy;
uniform sampler2D uPsi;
uniform sampler2D uPml;
uniform sampler2D uSrc;
uniform usampler2D uMat;
uniform int uWidth;
uniform int uHeight;
uniform int uPmlY;
uniform int uNSources;
uniform float uDt;
uniform float uTime;

layout(location = 0) out vec4 outEz;
layout(location = 1) out vec4 outPsi;

vec2 caCb(uint word) {
  uint kind = word & 0xFFu;
  if (kind == 1u) return vec2(0.0);
  float eps = 1.0;
  if (kind == 2u) {
    float milli = float((word >> 8u) & 0xFFFFu);
    eps = max(milli / 1000.0, 1.0);
  }
  float sig = float((word >> 24u) & 0xFFu) / 200.0;
  float s = sig * uDt / (2.0 * eps);
  float den = 1.0 + s;
  return vec2((1.0 - s) / den, (uDt / eps) / den);
}

float waveform(float kind, float omega, float phase, float t0, float tau) {
  if (kind > 0.5 && kind < 1.5) {
    float x = (uTime - t0) / max(tau, 1e-4);
    float g = exp(-x * x);
    if (omega == 0.0) return g;
    return g * sin(omega * (uTime - t0));
  }
  return sin(omega * uTime + phase);
}

float distToSeg(vec2 p, vec2 a, vec2 b) {
  vec2 ab = b - a;
  vec2 ap = p - a;
  float ab2 = dot(ab, ab);
  float t = ab2 > 1e-6 ? clamp(dot(ap, ab) / ab2, 0.0, 1.0) : 0.0;
  vec2 d = ap - ab * t;
  return length(d);
}

int nearestCell(float v) {
  return int(floor(v + 0.5));
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int x = p.x;
  int y = p.y;
  bool border = x == 0 || y == 0 || x + 1 == uWidth || y + 1 == uHeight;
  vec4 psi = texelFetch(uPsi, p, 0);
  float value = 0.0;
  if (!border) {
    uint word = texelFetch(uMat, p, 0).r;
    vec2 coeff = caCb(word);
    vec3 nodeX = texelFetch(uPml, ivec2(x, 0), 0).xyz;
    vec3 nodeY = texelFetch(uPml, ivec2(uPmlY + y, 0), 0).xyz;
    float dHy = texelFetch(uHy, p, 0).r - texelFetch(uHy, ivec2(x - 1, y), 0).r;
    float dHx = texelFetch(uHx, p, 0).r - texelFetch(uHx, ivec2(x, y - 1), 0).r;
    float psiX = nodeX.y * psi.r + nodeX.x * dHy;
    float psiY = nodeY.y * psi.g + nodeY.x * dHx;
    psi.r = psiX;
    psi.g = psiY;
    float curl = (dHy * nodeX.z + psiX) - (dHx * nodeY.z + psiY);
    value = coeff.x * texelFetch(uEz, p, 0).r + coeff.y * curl;
    uint kind = word & 0xFFu;
    if (kind != 1u && uNSources > 0) {
      vec2 cell = vec2(float(x), float(y));
      for (int s = 0; s < ${MAX_SOURCES}; s++) {
        if (s < uNSources) {
          vec4 a = texelFetch(uSrc, ivec2(s, 0), 0);
          vec4 b = texelFetch(uSrc, ivec2(s, 1), 0);
          vec4 c = texelFetch(uSrc, ivec2(s, 2), 0);
          float wave = waveform(a.r, a.b, a.a, c.r, c.g);
          if (a.r > 1.5) {
            if (distToSeg(cell, b.xy, b.zw) <= ${LINE_HIT}) value += a.g * wave;
          } else if (x == nearestCell(b.x) && y == nearestCell(b.y)) {
            value += a.g * wave;
          }
        }
      }
    } else if (kind == 1u) {
      value = 0.0;
    }
  }
  outEz = vec4(value, 0.0, 0.0, 1.0);
  outPsi = psi;
}
`;

/** Exponential moving average of Ez². One attachment. */
export const GL_FRAG_PERSIST = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uEz;
uniform sampler2D uPersist;
uniform float uKeep;

layout(location = 0) out vec4 outPersist;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float e = texelFetch(uEz, p, 0).r;
  float prev = texelFetch(uPersist, p, 0).r;
  float keep = clamp(uKeep, 0.0, 0.999);
  outPersist = vec4(keep * prev + (1.0 - keep) * e * e, 0.0, 0.0, 1.0);
}
`;

/**
 * Phosphor blit. uv.y = 0 at the top of the screen, matching the WGSL draw.
 * Same trail, heatmap, metal edge, and lossy-wall ink as renderShader.
 */
export const GL_VERT_DRAW = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  vUv = vec2(p.x, 1.0 - p.y);
}
`;

export const GL_FRAG_DRAW = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;

uniform sampler2D uEz;
uniform sampler2D uPersist;
uniform usampler2D uMat;
uniform int uWidth;
uniform int uHeight;
uniform int uView;
uniform int uShowMat;
uniform float uGain;
uniform float uTime;

in vec2 vUv;
out vec4 outColor;

float sampleEz(int x, int y) {
  int xx = clamp(x, 0, uWidth - 1);
  int yy = clamp(y, 0, uHeight - 1);
  return texelFetch(uEz, ivec2(xx, yy), 0).r;
}

uint sampleMat(int x, int y) {
  int xx = clamp(x, 0, uWidth - 1);
  int yy = clamp(y, 0, uHeight - 1);
  return texelFetch(uMat, ivec2(xx, yy), 0).r;
}

float samplePersist(int x, int y) {
  int xx = clamp(x, 0, uWidth - 1);
  int yy = clamp(y, 0, uHeight - 1);
  return texelFetch(uPersist, ivec2(xx, yy), 0).r;
}

vec3 phosphor(float hot) {
  float core = hot * hot;
  return vec3(0.04 * hot + 0.25 * core, 0.62 * hot + 0.9 * core, 0.1 * hot + 0.28 * core);
}

float isEdge(int x, int y, uint kind) {
  if ((sampleMat(x - 1, y) & 0xFFu) != kind) return 1.0;
  if ((sampleMat(x + 1, y) & 0xFFu) != kind) return 1.0;
  if ((sampleMat(x, y - 1) & 0xFFu) != kind) return 1.0;
  if ((sampleMat(x, y + 1) & 0xFFu) != kind) return 1.0;
  return 0.0;
}

void main() {
  vec2 uv = clamp(vUv, vec2(0.0), vec2(0.9999));
  int x = int(uv.x * float(uWidth));
  int y = int(uv.y * float(uHeight));
  float e = sampleEz(x, y);
  uint word = sampleMat(x, y);
  uint kind = word & 0xFFu;
  float trail = samplePersist(x, y);
  float amp = abs(e) * uGain;

  float hot;
  if (uView == 1) {
    hot = 1.0 - exp(-trail * uGain * 18.0);
  } else {
    hot = 1.0 - exp(-(amp + trail * uGain * 4.0));
  }

  vec3 color = phosphor(hot);
  if (uShowMat != 0 && kind == 1u) {
    float edge = isEdge(x, y, 1u);
    color = vec3(0.02, 0.16, 0.05) + vec3(0.25, 0.85, 0.35) * edge;
  } else if (uShowMat != 0 && kind == 2u) {
    float sig = float((word >> 24u) & 0xFFu) / 200.0;
    if (sig > 0.0) {
      float edge = isEdge(x, y, 2u);
      vec3 ink = vec3(0.015, 0.09 + sig * 0.25, 0.03) + vec3(0.12, 0.45, 0.16) * edge;
      color = mix(color, ink, 0.72);
    }
  }

  float scan = ((y & 1) == 1) ? 1.0 : 0.86;
  float grain = fract(sin(float(x) * 12.9898 + float(y) * 78.233 + uTime * 0.15) * 43758.5453);
  color = color * scan + vec3(0.0, (grain - 0.5) * 0.035, 0.0);
  outColor = vec4(color, 1.0);
}
`;
