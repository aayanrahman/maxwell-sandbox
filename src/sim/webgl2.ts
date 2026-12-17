import { COURANT, DT, DX, MAX_SOURCES, MU } from './constants';
import { GL_FRAG_DRAW, GL_FRAG_E, GL_FRAG_H, GL_FRAG_PERSIST, GL_VERT_DRAW, GL_VERT_SIM } from './glshaders';
import { paintDisk, paintRect } from './paint';
import { buildPmlTables } from './pml';
import {
  WebGPUUnavailableError,
  type CellSample,
  type GridConfig,
  type MaxwellBackend,
  type RenderView,
  type SourceSpec,
} from './types';

const SOURCE_TEX_W = MAX_SOURCES;
const SOURCE_TEX_H = 3;

interface FloatFmt {
  internal: number;
  format: number;
  type: number;
  name: 'rgba32f' | 'rgba16f';
}

interface Mrt {
  tex: WebGLTexture[];
  fbo: WebGLFramebuffer;
  bufs: number[];
}

interface Ping {
  pair: [Mrt, Mrt];
  /** 0 or 1. The other slot is the one the next pass writes. */
  read: number;
}

/**
 * WebGL2 TMz backend. Fragment shaders cannot read and write the same
 * texture, so Ez, H, the CPML auxiliaries, and the phosphor trail are
 * ping-ponged. The stencil matches CpuSim / the WGSL kernels, including
 * the loss term in Ca/Cb.
 *
 * Render targets are RGBA32F when EXT_color_buffer_float can draw three
 * of them at once. Otherwise the same passes use RGBA16F. PML coefficients
 * and the source table stay 32-bit when the GPU can sample them; they are
 * not render targets. Grid size, not the float width, is what drops on phones.
 */
export class WebGL2Backend implements MaxwellBackend {
  readonly kind = 'webgl2' as const;
  readonly width: number;
  readonly height: number;
  readonly dx = DX;
  readonly dt = DT;
  readonly courant = COURANT;
  readonly floatFormat: 'rgba32f' | 'rgba16f';
  readonly deviceName: string;
  time = 0;

  private readonly gl: WebGL2RenderingContext;
  private readonly canvas: HTMLCanvasElement;
  private readonly material: Uint32Array;
  private readonly vao: WebGLVertexArrayObject;
  private readonly fmt: FloatFmt;
  private readonly sampleFmt: FloatFmt;
  private nSources = 0;
  private view: RenderView = { mode: 'ez', gain: 1, showMaterials: true, cmap: 2, lo: -32, hi: 0.25 };
  private disposed = false;

  private readonly hProg: WebGLProgram;
  private readonly eProg: WebGLProgram;
  private readonly pProg: WebGLProgram;
  private readonly dProg: WebGLProgram;
  private readonly hLoc: Record<string, WebGLUniformLocation | null>;
  private readonly eLoc: Record<string, WebGLUniformLocation | null>;
  private readonly pLoc: Record<string, WebGLUniformLocation | null>;
  private readonly dLoc: Record<string, WebGLUniformLocation | null>;

  private readonly hPing: Ping;
  private readonly ePing: Ping;
  private readonly pPing: Ping;
  private readonly matTex: WebGLTexture;
  private readonly pmlTex: WebGLTexture;
  private readonly srcTex: WebGLTexture;
  private readF32: Float32Array | null = null;
  private readU16: Uint16Array | null = null;
  private readonly onContextLost: (e: Event) => void;

  private constructor(
    gl: WebGL2RenderingContext,
    canvas: HTMLCanvasElement,
    grid: GridConfig,
    fmt: FloatFmt,
    sampleFmt: FloatFmt,
    deviceName: string,
  ) {
    this.gl = gl;
    this.canvas = canvas;
    this.width = grid.width;
    this.height = grid.height;
    this.fmt = fmt;
    this.sampleFmt = sampleFmt;
    this.floatFormat = fmt.name;
    this.deviceName = deviceName;
    this.material = new Uint32Array(grid.width * grid.height);

    const vao = gl.createVertexArray();
    if (!vao) throw new Error('WebGL2 vertex array was not created.');
    this.vao = vao;

    this.hProg = link(gl, GL_VERT_SIM, GL_FRAG_H, 'update-h');
    this.eProg = link(gl, GL_VERT_SIM, GL_FRAG_E, 'update-e');
    this.pProg = link(gl, GL_VERT_SIM, GL_FRAG_PERSIST, 'persist');
    this.dProg = link(gl, GL_VERT_DRAW, GL_FRAG_DRAW, 'draw');
    this.hLoc = uniforms(gl, this.hProg, ['uEz', 'uHx', 'uHy', 'uPsi', 'uPml', 'uWidth', 'uHeight', 'uPmlY', 'uDb']);
    this.eLoc = uniforms(gl, this.eProg, [
      'uEz', 'uHx', 'uHy', 'uPsi', 'uPml', 'uSrc', 'uMat',
      'uWidth', 'uHeight', 'uPmlY', 'uNSources', 'uDt', 'uTime',
    ]);
    this.pLoc = uniforms(gl, this.pProg, ['uEz', 'uPersist', 'uKeep']);
    this.dLoc = uniforms(gl, this.dProg, [
      'uEz', 'uPersist', 'uHx', 'uHy', 'uMat', 'uWidth', 'uHeight', 'uView', 'uShowMat', 'uGain', 'uTime', 'uCmap', 'uLo', 'uHi', 'uSmoothRadius',
    ]);
    this.bindSamplerUnits();

    this.hPing = { pair: [this.makeMrt(3), this.makeMrt(3)], read: 0 };
    this.ePing = { pair: [this.makeMrt(2), this.makeMrt(2)], read: 0 };
    this.pPing = { pair: [this.makeMrt(1), this.makeMrt(1)], read: 0 };
    this.matTex = this.makeMaterial();
    this.pmlTex = this.makeSampleTex(this.width + this.height, 2);
    this.srcTex = this.makeSampleTex(SOURCE_TEX_W, SOURCE_TEX_H);
    this.uploadPml(grid.pml);
    this.uploadSources([]);
    this.bindStaticState();
    this.onContextLost = (e: Event) => {
      e.preventDefault();
      this.disposed = true;
    };
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    this.resize();
  }

  static create(canvas: HTMLCanvasElement, grid: GridConfig): WebGL2Backend {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
      failIfMajorPerformanceCaveat: false,
    });
    if (!gl) throw new WebGPUUnavailableError('This browser has no WebGL2 context.');

    const floatExt = gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('EXT_color_buffer_half_float');
    const rgba32: FloatFmt = { internal: gl.RGBA32F, format: gl.RGBA, type: gl.FLOAT, name: 'rgba32f' };
    const rgba16: FloatFmt = { internal: gl.RGBA16F, format: gl.RGBA, type: gl.HALF_FLOAT, name: 'rgba16f' };

    let fmt: FloatFmt | null = null;
    if (floatExt && probeMrt(gl, rgba32, 3)) fmt = rgba32;
    if (!fmt && probeMrt(gl, rgba16, 3)) fmt = rgba16;
    if (!fmt) {
      throw new WebGPUUnavailableError('WebGL2 cannot render to a float buffer (need EXT_color_buffer_float or a half-float target).');
    }

    const sampleFmt = canSample(gl, rgba32) ? rgba32 : fmt;
    const deviceName = rendererName(gl);
    return new WebGL2Backend(gl, canvas, grid, fmt, sampleFmt, deviceName);
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.floor(this.canvas.clientWidth * dpr) || this.canvas.width || 2);
    const h = Math.max(2, Math.floor(this.canvas.clientHeight * dpr) || this.canvas.height || 2);
    if (this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.bindStaticState();
  }

  setMaterials(words: Uint32Array) {
    if (words.length !== this.material.length) {
      throw new Error(`material length ${words.length} != ${this.material.length}`);
    }
    this.material.set(words);
    this.uploadMaterial(this.material, 0, 0, this.width, this.height);
  }

  stampDisk(cx: number, cy: number, radius: number, word: number) {
    const dirty = paintDisk(this.material, this.width, this.height, cx, cy, radius, word);
    this.uploadDirty(dirty);
  }

  stampRect(x: number, y: number, w: number, h: number, word: number) {
    const dirty = paintRect(this.material, this.width, this.height, x, y, w, h, word);
    this.uploadDirty(dirty);
  }

  setSources(sources: readonly SourceSpec[]) {
    this.uploadSources(sources);
  }

  step(n: number) {
    if (this.disposed || n <= 0) return;
    const gl = this.gl;
    this.bindStaticState();
    for (let i = 0; i < n; i++) {
      this.time += this.dt;
      this.drawH();
      this.hPing.read ^= 1;
      this.drawE();
      this.ePing.read ^= 1;
      this.drawPersist();
      this.pPing.read ^= 1;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  resetFields() {
    const gl = this.gl;
    gl.clearColor(0, 0, 0, 0);
    for (const ping of [this.hPing, this.ePing, this.pPing]) {
      for (const mrt of ping.pair) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, mrt.fbo);
        gl.drawBuffers(mrt.bufs);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      ping.read = 0;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.time = 0;
  }

  render(view: RenderView) {
    if (this.disposed) return;
    this.view = view;
    this.resize();
    const gl = this.gl;
    this.bindStaticState();
    const ez = this.ePing.pair[this.ePing.read].tex[0];
    const persist = this.pPing.pair[this.pPing.read].tex[0];
    const h = this.hPing.pair[this.hPing.read];
    gl.useProgram(this.dProg);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.055, 0.05, 0.047, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.bindTex(0, ez);
    this.bindTex(1, persist);
    this.bindTex(2, h.tex[0]);
    this.bindTex(3, h.tex[1]);
    this.bindTex(5, this.matTex);
    gl.uniform1i(this.dLoc.uWidth, this.width);
    gl.uniform1i(this.dLoc.uHeight, this.height);
    gl.uniform1i(
      this.dLoc.uView,
      view.mode === 'energy' ? 1 : view.mode === 'h' ? 2 : view.mode === 'poynting' ? 3 : 0,
    );
    gl.uniform1i(this.dLoc.uShowMat, view.showMaterials ? 1 : 0);
    gl.uniform1f(this.dLoc.uGain, view.gain);
    gl.uniform1f(this.dLoc.uTime, this.time);
    gl.uniform1i(this.dLoc.uCmap, view.cmap ?? (view.mode === 'energy' ? 0 : 2));
    gl.uniform1f(this.dLoc.uLo, view.lo ?? -32);
    gl.uniform1f(this.dLoc.uHi, view.hi ?? (view.mode === 'energy' ? -6 : 0.25));
    gl.uniform1f(this.dLoc.uSmoothRadius, view.smoothRadius ?? 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  async readEz(): Promise<Float32Array> {
    if (this.disposed) throw new Error('context disposed');
    const mrt = this.ePing.pair[this.ePing.read];
    return this.readRed(mrt.fbo);
  }

  async readEnergy(): Promise<Float32Array> {
    if (this.disposed) throw new Error('context disposed');
    const mrt = this.pPing.pair[this.pPing.read];
    return this.readRed(mrt.fbo);
  }

  private readRed(fbo: WebGLFramebuffer): Float32Array {
    const n = this.width * this.height;
    if (!this.readF32 || this.readF32.length !== n * 4) this.readF32 = new Float32Array(n * 4);
    if (this.fmt.name === 'rgba16f' && (!this.readU16 || this.readU16.length !== n * 4)) {
      this.readU16 = new Uint16Array(n * 4);
    }
    return readRed(this.gl, fbo, this.fmt, this.width, this.height, this.readF32, this.readU16 ?? undefined);
  }

  async sampleCells(coords: ReadonlyArray<{ x: number; y: number }>): Promise<CellSample[]> {
    if (this.disposed || coords.length === 0) return [];
    const gl = this.gl;
    const eMrt = this.ePing.pair[this.ePing.read];
    const hMrt = this.hPing.pair[this.hPing.read];
    const out: CellSample[] = [];
    for (const c of coords) {
      const x = Math.max(0, Math.min(this.width - 1, Math.round(c.x)));
      const y = Math.max(0, Math.min(this.height - 1, Math.round(c.y)));
      const ez = readRedAt(gl, eMrt.fbo, gl.COLOR_ATTACHMENT0, this.fmt, x, y);
      const hx = readRedAt(gl, hMrt.fbo, gl.COLOR_ATTACHMENT0, this.fmt, x, y);
      const hxPrev = y > 0 ? readRedAt(gl, hMrt.fbo, gl.COLOR_ATTACHMENT0, this.fmt, x, y - 1) : hx;
      const hy = readRedAt(gl, hMrt.fbo, gl.COLOR_ATTACHMENT1, this.fmt, x, y);
      const hyPrev = x > 0 ? readRedAt(gl, hMrt.fbo, gl.COLOR_ATTACHMENT1, this.fmt, x - 1, y) : hy;
      out.push({
        ez,
        hx,
        hy,
        hxPrev,
        hyPrev,
        material: this.material[y * this.width + x],
      });
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return out;
  }

  /** Canvas RGBA, top row first. Used when a swapchain readback would be black. */
  async readFrame(): Promise<Uint8Array> {
    this.render(this.view);
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const buf = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    const out = new Uint8Array(w * h * 4);
    const row = w * 4;
    for (let y = 0; y < h; y++) out.set(buf.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    return out;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.readF32 = null;
    this.readU16 = null;
    const gl = this.gl;
    const textures = new Set<WebGLTexture>();
    const fbos = new Set<WebGLFramebuffer>();
    for (const ping of [this.hPing, this.ePing, this.pPing]) {
      for (const mrt of ping.pair) {
        fbos.add(mrt.fbo);
        for (const tex of mrt.tex) textures.add(tex);
      }
    }
    textures.add(this.matTex);
    textures.add(this.pmlTex);
    textures.add(this.srcTex);
    for (const fbo of fbos) gl.deleteFramebuffer(fbo);
    for (const tex of textures) gl.deleteTexture(tex);
    for (const prog of [this.hProg, this.eProg, this.pProg, this.dProg]) gl.deleteProgram(prog);
    gl.deleteVertexArray(this.vao);
  }

  private drawH() {
    const gl = this.gl;
    const read = this.hPing.pair[this.hPing.read];
    const write = this.hPing.pair[(this.hPing.read ^ 1) as 0 | 1];
    const ez = this.ePing.pair[this.ePing.read].tex[0];
    gl.useProgram(this.hProg);
    gl.bindFramebuffer(gl.FRAMEBUFFER, write.fbo);
    gl.drawBuffers(write.bufs);
    gl.viewport(0, 0, this.width, this.height);
    this.bindTex(0, ez);
    this.bindTex(2, read.tex[0]);
    this.bindTex(3, read.tex[1]);
    this.bindTex(4, read.tex[2]);
    this.bindTex(6, this.pmlTex);
    gl.uniform1i(this.hLoc.uWidth, this.width);
    gl.uniform1i(this.hLoc.uHeight, this.height);
    gl.uniform1i(this.hLoc.uPmlY, this.width);
    gl.uniform1f(this.hLoc.uDb, this.dt / MU);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawE() {
    const gl = this.gl;
    const h = this.hPing.pair[this.hPing.read];
    const read = this.ePing.pair[this.ePing.read];
    const write = this.ePing.pair[(this.ePing.read ^ 1) as 0 | 1];
    gl.useProgram(this.eProg);
    gl.bindFramebuffer(gl.FRAMEBUFFER, write.fbo);
    gl.drawBuffers(write.bufs);
    gl.viewport(0, 0, this.width, this.height);
    this.bindTex(0, read.tex[0]);
    this.bindTex(2, h.tex[0]);
    this.bindTex(3, h.tex[1]);
    this.bindTex(4, read.tex[1]);
    this.bindTex(5, this.matTex);
    this.bindTex(6, this.pmlTex);
    this.bindTex(7, this.srcTex);
    gl.uniform1i(this.eLoc.uWidth, this.width);
    gl.uniform1i(this.eLoc.uHeight, this.height);
    gl.uniform1i(this.eLoc.uPmlY, this.width);
    gl.uniform1i(this.eLoc.uNSources, this.nSources);
    gl.uniform1f(this.eLoc.uDt, this.dt);
    gl.uniform1f(this.eLoc.uTime, this.time);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawPersist() {
    const gl = this.gl;
    const read = this.pPing.pair[this.pPing.read];
    const write = this.pPing.pair[(this.pPing.read ^ 1) as 0 | 1];
    const ez = this.ePing.pair[this.ePing.read].tex[0];
    gl.useProgram(this.pProg);
    gl.bindFramebuffer(gl.FRAMEBUFFER, write.fbo);
    gl.drawBuffers(write.bufs);
    gl.viewport(0, 0, this.width, this.height);
    this.bindTex(0, ez);
    this.bindTex(1, read.tex[0]);
    const keep = this.view.mode === 'energy' ? 0.992 : 0.95;
    gl.uniform1f(this.pLoc.uKeep, keep);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private bindSamplerUnits() {
    const gl = this.gl;
    gl.useProgram(this.hProg);
    gl.uniform1i(this.hLoc.uEz, 0);
    gl.uniform1i(this.hLoc.uHx, 2);
    gl.uniform1i(this.hLoc.uHy, 3);
    gl.uniform1i(this.hLoc.uPsi, 4);
    gl.uniform1i(this.hLoc.uPml, 6);

    gl.useProgram(this.eProg);
    gl.uniform1i(this.eLoc.uEz, 0);
    gl.uniform1i(this.eLoc.uHx, 2);
    gl.uniform1i(this.eLoc.uHy, 3);
    gl.uniform1i(this.eLoc.uPsi, 4);
    gl.uniform1i(this.eLoc.uMat, 5);
    gl.uniform1i(this.eLoc.uPml, 6);
    gl.uniform1i(this.eLoc.uSrc, 7);

    gl.useProgram(this.pProg);
    gl.uniform1i(this.pLoc.uEz, 0);
    gl.uniform1i(this.pLoc.uPersist, 1);

    gl.useProgram(this.dProg);
    gl.uniform1i(this.dLoc.uEz, 0);
    gl.uniform1i(this.dLoc.uPersist, 1);
    gl.uniform1i(this.dLoc.uHx, 2);
    gl.uniform1i(this.dLoc.uHy, 3);
    gl.uniform1i(this.dLoc.uMat, 5);
  }

  private bindStaticState() {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DITHER);
    gl.colorMask(true, true, true, true);
  }

  private bindTex(unit: number, tex: WebGLTexture) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  private makeMrt(count: number): Mrt {
    const gl = this.gl;
    const tex: WebGLTexture[] = [];
    const fbo = gl.createFramebuffer();
    if (!fbo) throw new Error('WebGL2 framebuffer was not created.');
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const bufs: number[] = [];
    for (let i = 0; i < count; i++) {
      const t = allocFloat(gl, this.width, this.height, this.fmt, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
      tex.push(t);
      bufs.push(gl.COLOR_ATTACHMENT0 + i);
    }
    gl.drawBuffers(bufs);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`WebGL2 float target incomplete (${status.toString(16)}).`);
    }
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, bufs };
  }

  private makeSampleTex(w: number, h: number): WebGLTexture {
    const zeros = new Float32Array(w * h * 4);
    return allocFloat(this.gl, w, h, this.sampleFmt, zeros);
  }

  private makeMaterial(): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error('WebGL2 material texture was not created.');
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    resetUnpack(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, this.width, this.height, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, this.material);
    nearestInteger(gl);
    const err = gl.getError();
    if (err !== gl.NO_ERROR) throw new Error(`WebGL2 R32UI material texture failed (${err.toString(16)}).`);
    return tex;
  }

  private uploadPml(thickness: number) {
    const table = buildPmlTables(this.width, this.height, thickness, thickness);
    const cols = this.width + this.height;
    const data = new Float32Array(cols * 2 * 4);
    for (let i = 0; i < cols; i++) {
      const o = i * 6;
      const node = i * 4;
      const face = (cols + i) * 4;
      data[node] = table.data[o];
      data[node + 1] = table.data[o + 1];
      data[node + 2] = table.data[o + 2];
      data[face] = table.data[o + 3];
      data[face + 1] = table.data[o + 4];
      data[face + 2] = table.data[o + 5];
    }
    this.replaceSample(this.pmlTex, cols, 2, data);
  }

  private uploadSources(sources: readonly SourceSpec[]) {
    const count = Math.min(sources.length, MAX_SOURCES);
    const data = new Float32Array(SOURCE_TEX_W * SOURCE_TEX_H * 4);
    for (let i = 0; i < count; i++) {
      const s = sources[i];
      const row = (y: number) => (y * SOURCE_TEX_W + i) * 4;
      const a = row(0);
      const b = row(1);
      const c = row(2);
      data[a] = s.kind;
      data[a + 1] = s.amplitude;
      data[a + 2] = s.omega;
      data[a + 3] = s.phase;
      data[b] = s.x;
      data[b + 1] = s.y;
      data[b + 2] = s.x2;
      data[b + 3] = s.y2;
      data[c] = s.t0;
      data[c + 1] = Math.max(s.tau, 1e-3);
    }
    this.nSources = count;
    this.replaceSample(this.srcTex, SOURCE_TEX_W, SOURCE_TEX_H, data);
  }

  private replaceSample(tex: WebGLTexture, w: number, h: number, data: Float32Array) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    resetUnpack(gl);
    if (this.sampleFmt.name === 'rgba32f') {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, data);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, floatToHalf(data));
    }
    nearestFloat(gl);
  }

  private uploadMaterial(words: Uint32Array, x: number, y: number, w: number, h: number) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.matTex);
    resetUnpack(gl);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RED_INTEGER, gl.UNSIGNED_INT, words);
  }

  private uploadDirty(dirty: { x0: number; y0: number; x1: number; y1: number; touched: boolean }) {
    if (this.disposed || !dirty.touched) return;
    const rows = dirty.y1 - dirty.y0 + 1;
    const start = dirty.y0 * this.width;
    this.uploadMaterial(this.material.subarray(start, start + rows * this.width), 0, dirty.y0, this.width, rows);
  }
}

function link(gl: WebGL2RenderingContext, vs: string, fs: string, label: string): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error(`${label}: no program`);
  const v = compile(gl, gl.VERTEX_SHADER, vs, label);
  const f = compile(gl, gl.FRAGMENT_SHADER, fs, label);
  gl.attachShader(program, v);
  gl.attachShader(program, f);
  gl.linkProgram(program);
  gl.deleteShader(v);
  gl.deleteShader(f);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`${label} link: ${gl.getProgramInfoLog(program) ?? ''}`);
  }
  return program;
}

function compile(gl: WebGL2RenderingContext, type: number, source: string, label: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error(`${label}: no shader`);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? '';
    gl.deleteShader(shader);
    throw new Error(`${label} compile: ${log}`);
  }
  return shader;
}

function uniforms(gl: WebGL2RenderingContext, program: WebGLProgram, names: string[]) {
  const out: Record<string, WebGLUniformLocation | null> = {};
  for (const name of names) out[name] = gl.getUniformLocation(program, name);
  return out;
}

function allocFloat(
  gl: WebGL2RenderingContext,
  w: number,
  h: number,
  fmt: FloatFmt,
  data: Float32Array | null,
): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('WebGL2 texture was not created.');
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  resetUnpack(gl);
  const pixels = fmt.type === gl.HALF_FLOAT && data ? floatToHalf(data) : data;
  gl.texImage2D(gl.TEXTURE_2D, 0, fmt.internal, w, h, 0, fmt.format, fmt.type, pixels);
  nearestFloat(gl);
  return tex;
}

function nearestFloat(gl: WebGL2RenderingContext) {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

function nearestInteger(gl: WebGL2RenderingContext) {
  nearestFloat(gl);
}

function resetUnpack(gl: WebGL2RenderingContext) {
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
  gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
}

function probeMrt(gl: WebGL2RenderingContext, fmt: FloatFmt, count: number): boolean {
  const tex: WebGLTexture[] = [];
  const fbo = gl.createFramebuffer();
  if (!fbo) return false;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  const bufs: number[] = [];
  let ok = true;
  for (let i = 0; i < count; i++) {
    const t = gl.createTexture();
    if (!t) {
      ok = false;
      break;
    }
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, fmt.internal, 8, 8, 0, fmt.format, fmt.type, null);
    nearestFloat(gl);
    if (gl.getError() !== gl.NO_ERROR) ok = false;
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
    tex.push(t);
    bufs.push(gl.COLOR_ATTACHMENT0 + i);
  }
  if (ok) {
    gl.drawBuffers(bufs);
    ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(fbo);
  for (const t of tex) gl.deleteTexture(t);
  while (gl.getError() !== gl.NO_ERROR) {
    /* drop probe errors */
  }
  return ok;
}

function canSample(gl: WebGL2RenderingContext, fmt: FloatFmt): boolean {
  const tex = gl.createTexture();
  if (!tex) return false;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, fmt.internal, 4, 4, 0, fmt.format, fmt.type, null);
  nearestFloat(gl);
  const ok = gl.getError() === gl.NO_ERROR;
  gl.deleteTexture(tex);
  while (gl.getError() !== gl.NO_ERROR) {
    /* drop */
  }
  return ok;
}

function rendererName(gl: WebGL2RenderingContext): string {
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  if (ext) {
    const renderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
    if (typeof renderer === 'string' && renderer) return renderer;
  }
  const fallback = gl.getParameter(gl.RENDERER);
  return typeof fallback === 'string' ? fallback : 'webgl2';
}

function readRed(
  gl: WebGL2RenderingContext,
  fbo: WebGLFramebuffer,
  fmt: FloatFmt,
  width: number,
  height: number,
  scratchF32?: Float32Array,
  scratchU16?: Uint16Array,
): Float32Array {
  while (gl.getError() !== gl.NO_ERROR) {
    /* clear */
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.readBuffer(gl.COLOR_ATTACHMENT0);
  const n = width * height;
  const out = new Float32Array(n);
  if (fmt.name === 'rgba32f') {
    const buf = scratchF32 && scratchF32.length === n * 4 ? scratchF32 : new Float32Array(n * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, buf);
    const err = gl.getError();
    if (err !== gl.NO_ERROR) throw new Error(`readPixels rgba32f failed (${err.toString(16)}).`);
    for (let i = 0; i < n; i++) out[i] = buf[i * 4];
    return out;
  }
  const asFloat = scratchF32 && scratchF32.length === n * 4 ? scratchF32 : new Float32Array(n * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, asFloat);
  if (gl.getError() === gl.NO_ERROR) {
    for (let i = 0; i < n; i++) out[i] = asFloat[i * 4];
    return out;
  }
  const half = scratchU16 && scratchU16.length === n * 4 ? scratchU16 : new Uint16Array(n * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.HALF_FLOAT, half);
  const err = gl.getError();
  if (err !== gl.NO_ERROR) throw new Error(`readPixels rgba16f failed (${err.toString(16)}).`);
  for (let i = 0; i < n; i++) out[i] = halfToFloat(half[i * 4]);
  return out;
}

function readRedAt(
  gl: WebGL2RenderingContext,
  fbo: WebGLFramebuffer,
  attachment: number,
  fmt: FloatFmt,
  x: number,
  y: number,
): number {
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.readBuffer(attachment);
  const f = new Float32Array(4);
  gl.readPixels(x, y, 1, 1, gl.RGBA, gl.FLOAT, f);
  if (gl.getError() === gl.NO_ERROR) return f[0];
  if (fmt.name === 'rgba16f') {
    const h = new Uint16Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.HALF_FLOAT, h);
    if (gl.getError() === gl.NO_ERROR) return halfToFloat(h[0]);
  }
  return 0;
}

/** IEEE half → float. Zeros in a Uint16Array are already +0. */
export function halfToFloat(h: number): number {
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h >> 10) & 0x1f;
  const frac = h & 0x3ff;
  if (exp === 0) {
    if (frac === 0) return sign * 0;
    return sign * 2 ** -14 * (frac / 1024);
  }
  if (exp === 31) return frac === 0 ? sign * Infinity : NaN;
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

function floatToHalf(data: Float32Array): Uint16Array {
  const out = new Uint16Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = floatToHalfOne(data[i]);
  return out;
}

function floatToHalfOne(v: number): number {
  if (Number.isNaN(v)) return 0x7e00;
  const sign = v < 0 || Object.is(v, -0) ? 0x8000 : 0;
  const a = Math.abs(v);
  if (a === Infinity) return sign | 0x7c00;
  if (a === 0) return sign;
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = a;
  const bits = u32[0];
  let exp = ((bits >> 23) & 0xff) - 127 + 15;
  let mant = bits & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant |= 0x800000;
    const shift = 1 - exp;
    const halfMant = mant >> (shift + 13);
    const roundBit = (mant >> (shift + 12)) & 1;
    return sign | (halfMant + roundBit);
  }
  if (exp >= 31) return sign | 0x7c00;
  const halfMant = mant >> 13;
  const roundBit = (mant >> 12) & 1;
  return sign | (exp << 10) | (halfMant + roundBit);
}
