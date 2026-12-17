import { COURANT, DT, DX, MAX_SOURCES, MU } from './constants';
import { paintDisk, paintRect } from './paint';
import { buildPmlTables } from './pml';
import { persistShader, renderShader, shaderSource } from './shaders';
import { WebGPUUnavailableError, type CellSample, type GridConfig, type MaxwellBackend, type RenderView, type SourceSpec } from './types';

const PARAM_BYTES = 64;
const SOURCE_STRIDE = 48;

/**
 * WebGPU TMz backend. One device, persistent field buffers, 16×16 workgroups.
 * H and E are separate dispatches so the whole grid sees a consistent leapfrog step.
 */
export class WebGPUBackend implements MaxwellBackend {
  readonly kind = 'webgpu' as const;
  readonly width: number;
  readonly height: number;
  readonly dx = DX;
  readonly dt = DT;
  readonly courant = COURANT;
  /** Adapter string, filled in after create. Empty if the browser hid it. */
  deviceName = '';
  time = 0;

  private readonly device: GPUDevice;
  private readonly context: GPUCanvasContext;
  private readonly format: GPUTextureFormat;
  private readonly canvas: HTMLCanvasElement;
  private readonly material: Uint32Array;
  private nSources = 0;
  private view: RenderView = { mode: 'ez', gain: 1, showMaterials: true, cmap: 2, lo: -32, hi: 0.25 };
  private configured = false;
  private disposed = false;

  private readonly paramBuf: GPUBuffer;
  private readonly paramData = new ArrayBuffer(PARAM_BYTES);
  private readonly paramU: Uint32Array;
  private readonly paramF: Float32Array;
  private readonly pmlBuf: GPUBuffer;
  private readonly ezBuf: GPUBuffer;
  private readonly hxBuf: GPUBuffer;
  private readonly hyBuf: GPUBuffer;
  private readonly psiHBuf: GPUBuffer;
  private readonly psiEBuf: GPUBuffer;
  private readonly matBuf: GPUBuffer;
  private readonly srcBuf: GPUBuffer;
  private readonly persistBuf: GPUBuffer;

  private readonly hPipeline: GPUComputePipeline;
  private readonly ePipeline: GPUComputePipeline;
  private readonly revHPipeline: GPUComputePipeline;
  private readonly revEPipeline: GPUComputePipeline;
  private readonly pPipeline: GPUComputePipeline;
  private readonly renderPipeline: GPURenderPipeline;
  private readonly bg0: GPUBindGroup;
  private readonly bgH: GPUBindGroup;
  private readonly bgEmpty: GPUBindGroup;
  private readonly bgE: GPUBindGroup;
  private readonly bgP: GPUBindGroup;
  private readonly bgRender: GPUBindGroup;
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
    grid: GridConfig,
    pipelines: {
      h: GPUComputePipeline;
      e: GPUComputePipeline;
      revH: GPUComputePipeline;
      revE: GPUComputePipeline;
      p: GPUComputePipeline;
      render: GPURenderPipeline;
      bg0: GPUBindGroup;
      bgH: GPUBindGroup;
      bgEmpty: GPUBindGroup;
      bgE: GPUBindGroup;
      bgP: GPUBindGroup;
      bgRender: GPUBindGroup;
    },
    buffers: {
      param: GPUBuffer;
      pml: GPUBuffer;
      ez: GPUBuffer;
      hx: GPUBuffer;
      hy: GPUBuffer;
      psiH: GPUBuffer;
      psiE: GPUBuffer;
      mat: GPUBuffer;
      src: GPUBuffer;
      persist: GPUBuffer;
    },
  ) {
    this.device = device;
    this.context = context;
    this.format = format;
    this.canvas = canvas;
    this.width = grid.width;
    this.height = grid.height;
    this.material = new Uint32Array(grid.width * grid.height);
    this.paramBuf = buffers.param;
    this.pmlBuf = buffers.pml;
    this.ezBuf = buffers.ez;
    this.hxBuf = buffers.hx;
    this.hyBuf = buffers.hy;
    this.psiHBuf = buffers.psiH;
    this.psiEBuf = buffers.psiE;
    this.matBuf = buffers.mat;
    this.srcBuf = buffers.src;
    this.persistBuf = buffers.persist;
    this.hPipeline = pipelines.h;
    this.ePipeline = pipelines.e;
    this.revHPipeline = pipelines.revH;
    this.revEPipeline = pipelines.revE;
    this.pPipeline = pipelines.p;
    this.renderPipeline = pipelines.render;
    this.bg0 = pipelines.bg0;
    this.bgH = pipelines.bgH;
    this.bgEmpty = pipelines.bgEmpty;
    this.bgE = pipelines.bgE;
    this.bgP = pipelines.bgP;
    this.bgRender = pipelines.bgRender;
    this.paramU = new Uint32Array(this.paramData);
    this.paramF = new Float32Array(this.paramData);
    this.wgx = Math.ceil(grid.width / 16);
    this.wgy = Math.ceil(grid.height / 16);
    this.resize();
  }

  static async create(canvas: HTMLCanvasElement, grid: GridConfig): Promise<WebGPUBackend> {
    if (!navigator.gpu) throw new WebGPUUnavailableError('This browser has no WebGPU API.');
    // A cold GPU process can answer the first requestAdapter with null.
    let adapter: GPUAdapter | null = null;
    for (let attempt = 0; attempt < 8 && !adapter; attempt++) {
      adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter && attempt < 7) await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
    }
    if (!adapter) throw new WebGPUUnavailableError('No WebGPU adapter is available.');
    const device = await adapter.requestDevice();
    const context = canvas.getContext('webgpu');
    if (!context) throw new WebGPUUnavailableError('The canvas refused a WebGPU context.');
    const format = navigator.gpu.getPreferredCanvasFormat();

    const module = device.createShaderModule({ label: 'fdtd', code: shaderSource });
    const drawModule = device.createShaderModule({ label: 'draw', code: renderShader });
    const persistModule = device.createShaderModule({ label: 'persist', code: persistShader });
    const compiled = await Promise.all([
      module.getCompilationInfo(),
      drawModule.getCompilationInfo(),
      persistModule.getCompilationInfo(),
    ]);
    const names = ['fdtd', 'draw', 'persist'];
    const messages = compiled.flatMap((info, i) =>
      info.messages
        .filter((m) => m.type === 'error')
        .map((m) => `${names[i]}:${m.lineNum}:${m.linePos} ${m.message}`),
    );
    if (messages.length) throw new Error(messages.join('\n'));

    const n = grid.width * grid.height;
    const field = (label: string, bytes: number, extra: GPUBufferUsageFlags = 0) =>
      device.createBuffer({
        label,
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | extra,
      });

    const paramBuf = field('params', PARAM_BYTES);
    const pml = buildPmlTables(grid.width, grid.height, grid.pml, grid.pml);
    const pmlBuf = field('pml', pml.data.byteLength);
    device.queue.writeBuffer(pmlBuf, 0, pml.data as unknown as BufferSource);
    const ezBuf = field('ez', n * 4);
    const hxBuf = field('hx', n * 4);
    const hyBuf = field('hy', n * 4);
    const psiHBuf = field('psiH', n * 8);
    const psiEBuf = field('psiE', n * 8);
    const matBuf = field('material', n * 4);
    const srcBuf = field('sources', MAX_SOURCES * SOURCE_STRIDE);
    const persistBuf = field('persist', n * 4);

    const ro = (binding: number, visibility: GPUShaderStageFlags) => ({
      binding,
      visibility,
      buffer: { type: 'read-only-storage' as const },
    });
    const rw = (binding: number) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'storage' as const },
    });

    const group0 = device.createBindGroupLayout({
      label: 'params',
      entries: [ro(0, GPUShaderStage.COMPUTE), ro(1, GPUShaderStage.COMPUTE)],
    });
    const groupH = device.createBindGroupLayout({
      label: 'h-fields',
      entries: [ro(0, GPUShaderStage.COMPUTE), rw(1), rw(2), rw(3)],
    });
    const groupEmpty = device.createBindGroupLayout({ label: 'gap', entries: [] });
    const groupE = device.createBindGroupLayout({
      label: 'e-fields',
      entries: [rw(0), ro(1, GPUShaderStage.COMPUTE), ro(2, GPUShaderStage.COMPUTE), rw(3), ro(4, GPUShaderStage.COMPUTE), ro(5, GPUShaderStage.COMPUTE)],
    });
    const groupDraw = device.createBindGroupLayout({
      label: 'draw',
      entries: [
        ro(0, GPUShaderStage.FRAGMENT),
        ro(1, GPUShaderStage.FRAGMENT),
        ro(2, GPUShaderStage.FRAGMENT),
        ro(3, GPUShaderStage.FRAGMENT),
        ro(4, GPUShaderStage.FRAGMENT),
        ro(5, GPUShaderStage.FRAGMENT),
      ],
    });
    const groupP = device.createBindGroupLayout({
      label: 'persist',
      entries: [ro(0, GPUShaderStage.COMPUTE), ro(1, GPUShaderStage.COMPUTE), rw(2)],
    });

    const bg0 = device.createBindGroup({
      layout: group0,
      entries: [
        { binding: 0, resource: { buffer: paramBuf } },
        { binding: 1, resource: { buffer: pmlBuf } },
      ],
    });
    const bgH = device.createBindGroup({
      layout: groupH,
      entries: [
        { binding: 0, resource: { buffer: ezBuf } },
        { binding: 1, resource: { buffer: hxBuf } },
        { binding: 2, resource: { buffer: hyBuf } },
        { binding: 3, resource: { buffer: psiHBuf } },
      ],
    });
    const bgEmpty = device.createBindGroup({ layout: groupEmpty, entries: [] });
    const bgE = device.createBindGroup({
      layout: groupE,
      entries: [
        { binding: 0, resource: { buffer: ezBuf } },
        { binding: 1, resource: { buffer: hxBuf } },
        { binding: 2, resource: { buffer: hyBuf } },
        { binding: 3, resource: { buffer: psiEBuf } },
        { binding: 4, resource: { buffer: matBuf } },
        { binding: 5, resource: { buffer: srcBuf } },
      ],
    });
    const bgRender = device.createBindGroup({
      layout: groupDraw,
      entries: [
        { binding: 0, resource: { buffer: paramBuf } },
        { binding: 1, resource: { buffer: ezBuf } },
        { binding: 2, resource: { buffer: matBuf } },
        { binding: 3, resource: { buffer: persistBuf } },
        { binding: 4, resource: { buffer: hxBuf } },
        { binding: 5, resource: { buffer: hyBuf } },
      ],
    });
    const bgP = device.createBindGroup({
      layout: groupP,
      entries: [
        { binding: 0, resource: { buffer: paramBuf } },
        { binding: 1, resource: { buffer: ezBuf } },
        { binding: 2, resource: { buffer: persistBuf } },
      ],
    });

    const hPipeline = await device.createComputePipelineAsync({
      label: 'update-h',
      layout: device.createPipelineLayout({ bindGroupLayouts: [group0, groupH] }),
      compute: { module, entryPoint: 'update_h' },
    });
    const ePipeline = await device.createComputePipelineAsync({
      label: 'update-e',
      layout: device.createPipelineLayout({ bindGroupLayouts: [group0, groupEmpty, groupE] }),
      compute: { module, entryPoint: 'update_e' },
    });
    const revHPipeline = await device.createComputePipelineAsync({
      label: 'reverse-h',
      layout: device.createPipelineLayout({ bindGroupLayouts: [group0, groupH] }),
      compute: { module, entryPoint: 'reverse_h' },
    });
    const revEPipeline = await device.createComputePipelineAsync({
      label: 'reverse-e',
      layout: device.createPipelineLayout({ bindGroupLayouts: [group0, groupEmpty, groupE] }),
      compute: { module, entryPoint: 'reverse_e' },
    });
    const pPipeline = await device.createComputePipelineAsync({
      label: 'persist',
      layout: device.createPipelineLayout({ bindGroupLayouts: [groupP] }),
      compute: { module: persistModule, entryPoint: 'update_persist' },
    });
    const renderPipeline = await device.createRenderPipelineAsync({
      label: 'draw',
      layout: device.createPipelineLayout({ bindGroupLayouts: [groupDraw] }),
      vertex: { module: drawModule, entryPoint: 'vs' },
      fragment: { module: drawModule, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });

    const backend = new WebGPUBackend(
      device,
      context,
      format,
      canvas,
      grid,
      {
        h: hPipeline,
        e: ePipeline,
        revH: revHPipeline,
        revE: revEPipeline,
        p: pPipeline,
        render: renderPipeline,
        bg0,
        bgH,
        bgEmpty,
        bgE,
        bgP,
        bgRender,
      },
      { param: paramBuf, pml: pmlBuf, ez: ezBuf, hx: hxBuf, hy: hyBuf, psiH: psiHBuf, psiE: psiEBuf, mat: matBuf, src: srcBuf, persist: persistBuf },
    );
    const info = adapter.info;
    backend.deviceName = [info?.vendor, info?.architecture, info?.device].filter(Boolean).join(' ');
    return backend;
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

  setMaterials(words: Uint32Array) {
    if (words.length !== this.material.length) {
      throw new Error(`material length ${words.length} != ${this.material.length}`);
    }
    this.material.set(words);
    this.device.queue.writeBuffer(this.matBuf, 0, this.material as unknown as BufferSource);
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
    const count = Math.min(sources.length, MAX_SOURCES);
    const buf = new ArrayBuffer(MAX_SOURCES * SOURCE_STRIDE);
    const view = new DataView(buf);
    for (let i = 0; i < count; i++) {
      const s = sources[i];
      const o = i * SOURCE_STRIDE;
      view.setUint32(o, s.kind, true);
      view.setFloat32(o + 4, s.amplitude, true);
      view.setFloat32(o + 8, s.omega, true);
      view.setFloat32(o + 12, s.phase, true);
      view.setFloat32(o + 16, s.x, true);
      view.setFloat32(o + 20, s.y, true);
      view.setFloat32(o + 24, s.x2, true);
      view.setFloat32(o + 28, s.y2, true);
      view.setFloat32(o + 32, s.t0, true);
      view.setFloat32(o + 36, Math.max(s.tau, 1e-3), true);
    }
    this.device.queue.writeBuffer(this.srcBuf, 0, buf);
    this.nSources = count;
  }

  step(n: number) {
    if (this.disposed || n <= 0) return;
    for (let i = 0; i < n; i++) {
      this.time += this.dt;
      this.writeParams();
      const enc = this.device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(this.hPipeline);
      pass.setBindGroup(0, this.bg0);
      pass.setBindGroup(1, this.bgH);
      pass.dispatchWorkgroups(this.wgx, this.wgy);
      pass.setPipeline(this.ePipeline);
      pass.setBindGroup(0, this.bg0);
      pass.setBindGroup(1, this.bgEmpty);
      pass.setBindGroup(2, this.bgE);
      pass.dispatchWorkgroups(this.wgx, this.wgy);
      pass.setPipeline(this.pPipeline);
      pass.setBindGroup(0, this.bgP);
      pass.dispatchWorkgroups(this.wgx, this.wgy);
      pass.end();
      this.device.queue.submit([enc.finish()]);
    }
  }

  /**
   * Backward leapfrog. Subtract the source at the current time, invert E, invert H.
   * Exact while the wave is in lossless air, glass, or metal. The CPML is not undone.
   */
  stepBackward(n: number) {
    if (this.disposed || n <= 0) return;
    for (let i = 0; i < n; i++) {
      if (this.time < this.dt * 0.5) {
        this.time = 0;
        return;
      }
      this.writeParams();
      const enc = this.device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(this.revEPipeline);
      pass.setBindGroup(0, this.bg0);
      pass.setBindGroup(1, this.bgEmpty);
      pass.setBindGroup(2, this.bgE);
      pass.dispatchWorkgroups(this.wgx, this.wgy);
      pass.setPipeline(this.revHPipeline);
      pass.setBindGroup(0, this.bg0);
      pass.setBindGroup(1, this.bgH);
      pass.dispatchWorkgroups(this.wgx, this.wgy);
      pass.setPipeline(this.pPipeline);
      pass.setBindGroup(0, this.bgP);
      pass.dispatchWorkgroups(this.wgx, this.wgy);
      pass.end();
      this.device.queue.submit([enc.finish()]);
      this.time -= this.dt;
      if (this.time < this.dt * 0.5) this.time = 0;
    }
  }

  resetFields() {
    const enc = this.device.createCommandEncoder();
    enc.clearBuffer(this.ezBuf);
    enc.clearBuffer(this.hxBuf);
    enc.clearBuffer(this.hyBuf);
    enc.clearBuffer(this.psiHBuf);
    enc.clearBuffer(this.psiEBuf);
    enc.clearBuffer(this.persistBuf);
    this.device.queue.submit([enc.finish()]);
    this.time = 0;
  }

  render(view: RenderView) {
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
          clearValue: { r: 0.055, g: 0.05, b: 0.047, a: 1 },
        },
      ],
    });
    pass.setPipeline(this.renderPipeline);
    pass.setBindGroup(0, this.bgRender);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([enc.finish()]);
  }

  /**
   * Draw the same colormap into an offscreen texture and read RGBA bytes.
   * Used by `?capture=1`. A SwiftShader swapchain can destroy the device on
   * submit, so the recorder never presents; this path only uses a texture.
   */
  async readFrame(): Promise<Uint8Array> {
    if (this.disposed) throw new Error('device disposed');
    // CSS pixels, matching a HUD screenshot taken at deviceScaleFactor 1.
    const w = Math.max(2, Math.floor(this.canvas.clientWidth) || this.canvas.width || 2);
    const h = Math.max(2, Math.floor(this.canvas.clientHeight) || this.canvas.height || 2);
    if (!this.shotTex || this.shotW !== w || this.shotH !== h) {
      this.shotTex?.destroy();
      this.shotTex = this.device.createTexture({
        label: 'capture',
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
          clearValue: { r: 0.055, g: 0.05, b: 0.047, a: 1 },
        },
      ],
    });
    pass.setPipeline(this.renderPipeline);
    pass.setBindGroup(0, this.bgRender);
    pass.draw(3);
    pass.end();
    const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
    const staging = this.device.createBuffer({
      size: bytesPerRow * h,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    enc.copyTextureToBuffer({ texture: this.shotTex }, { buffer: staging, bytesPerRow }, { width: w, height: h });
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(staging.getMappedRange());
    document.body.dataset.shot = `${w}x${h}`;
    const out = new Uint8Array(w * h * 4);
    const bgra = this.format.startsWith('bgra');
    for (let y = 0; y < h; y++) {
      const row = src.subarray(y * bytesPerRow, y * bytesPerRow + w * 4);
      out.set(row, y * w * 4);
    }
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

  async readEnergy(): Promise<Float32Array> {
    if (this.disposed) throw new Error('device disposed');
    const size = this.persistBuf.size;
    const staging = this.device.createBuffer({
      size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.persistBuf, 0, staging, 0, size);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(size / 4);
    out.set(new Float32Array(staging.getMappedRange()));
    staging.unmap();
    staging.destroy();
    return out;
  }

  async sampleCells(coords: ReadonlyArray<{ x: number; y: number }>): Promise<CellSample[]> {
    if (this.disposed || coords.length === 0) return [];
    const floatsPerCell = 5;
    const byteSize = coords.length * floatsPerCell * 4;
    const staging = this.device.createBuffer({
      size: byteSize,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    const clamped = coords.map(({ x, y }) => ({
      x: Math.max(0, Math.min(this.width - 1, Math.round(x))),
      y: Math.max(0, Math.min(this.height - 1, Math.round(y))),
    }));
    for (let i = 0; i < clamped.length; i++) {
      const { x, y } = clamped[i];
      const id = y * this.width + x;
      const idUp = Math.max(0, y - 1) * this.width + x;
      const idLeft = y * this.width + Math.max(0, x - 1);
      const dstBase = i * floatsPerCell * 4;
      enc.copyBufferToBuffer(this.ezBuf, id * 4, staging, dstBase, 4);
      enc.copyBufferToBuffer(this.hxBuf, id * 4, staging, dstBase + 4, 4);
      enc.copyBufferToBuffer(this.hyBuf, id * 4, staging, dstBase + 8, 4);
      enc.copyBufferToBuffer(this.hxBuf, idUp * 4, staging, dstBase + 12, 4);
      enc.copyBufferToBuffer(this.hyBuf, idLeft * 4, staging, dstBase + 16, 4);
    }
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(staging.getMappedRange());
    const out: CellSample[] = [];
    for (let i = 0; i < clamped.length; i++) {
      const { x, y } = clamped[i];
      const o = i * floatsPerCell;
      out.push({
        ez: data[o],
        hx: data[o + 1],
        hy: data[o + 2],
        hxPrev: data[o + 3],
        hyPrev: data[o + 4],
        material: this.material[y * this.width + x],
      });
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
      this.hxBuf,
      this.hyBuf,
      this.psiHBuf,
      this.psiEBuf,
      this.matBuf,
      this.srcBuf,
      this.persistBuf,
    ]) {
      buf.destroy();
    }
    this.device.destroy();
  }

  private uploadDirty(dirty: { x0: number; y0: number; x1: number; y1: number; touched: boolean }) {
    if (!dirty.touched) return;
    for (let y = dirty.y0; y <= dirty.y1; y++) {
      const start = y * this.width + dirty.x0;
      const count = dirty.x1 - dirty.x0 + 1;
      const copy = new Uint32Array(this.material.subarray(start, start + count));
      this.device.queue.writeBuffer(this.matBuf, start * 4, copy as unknown as BufferSource);
    }
  }

  /** `time` is the timestamp of the Ez field just produced (the value sources were evaluated at). */
  private writeParams() {
    this.paramU[0] = this.width;
    this.paramU[1] = this.height;
    this.paramU[2] = this.width;
    this.paramU[3] = this.nSources;
    this.paramF[4] = this.dt;
    this.paramF[5] = this.dt / MU;
    this.paramF[6] = this.time;
    this.paramF[7] = this.view.gain;
    this.paramU[8] =
      this.view.mode === 'energy' ? 1 : this.view.mode === 'h' ? 2 : this.view.mode === 'poynting' ? 3 : 0;
    this.paramU[9] = this.view.showMaterials ? 1 : 0;
    // Heatmap keeps a long average. The trace view decays faster so the wave leaves a short trail.
    this.paramF[10] = this.view.mode === 'energy' ? 0.992 : 0.95;
    this.paramU[11] = this.view.cmap ?? (this.view.mode === 'energy' ? 0 : 2);
    this.paramF[12] = this.view.lo ?? -32;
    this.paramF[13] = this.view.hi ?? (this.view.mode === 'energy' ? -6 : 0.25);
    this.device.queue.writeBuffer(this.paramBuf, 0, this.paramData);
  }
}
