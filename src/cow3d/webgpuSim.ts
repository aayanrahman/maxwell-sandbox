import {
  FREQ_HZ,
  MAT_COW,
  MAT_PEC,
  OMEGA,
  hUpdateCoeff,
  makePlaneWaveSpec,
  materialUpdateCoeffs,
  type GridSpec,
  type PlaneWaveSpec,
} from './constants';
import { buildGenericStealthJetMesh, loadHolsteinCowMesh, voxelizeTriMesh, type VoxelizedMeshScene } from './mesh';
import { COMPUTE_WGSL, RENDER_WGSL } from './shaders';

export interface CameraState {
  yaw: number;
  pitch: number;
  distance: number;
  target: [number, number, number];
}

export interface RenderOptions {
  slicePos: number;
  showSlice: boolean;
  showVectors: boolean;
}

export interface CowHudStats {
  backend: string;
  gridLabel: string;
  stepCount: number;
  simTimeNs: number;
  cowMeanEMag: number;
  cowMaxEMag: number;
}

export interface SliceState {
  axis: 0 | 1 | 2;
  pos: number;
  showSlice: boolean;
  showArrows: boolean;
}

export class WebGpuCowSim {
  readonly spec: GridSpec;
  readonly wave: PlaneWaveSpec;
  scene: VoxelizedMeshScene;
  private targetId: 'cow' | 'jet' = 'cow';
  private yawDeg = 0;

  private readonly device: GPUDevice;
  private readonly context: GPUCanvasContext;
  private readonly format: GPUTextureFormat;

  private readonly simParamsBuf: GPUBuffer;
  private readonly renderParamsBuf: GPUBuffer;
  private readonly eEnvBuf: GPUBuffer;
  private readonly hBuf: GPUBuffer;
  private readonly matBuf: GPUBuffer;

  private readonly stepHPipeline: GPUComputePipeline;
  private readonly stepEPipeline: GPUComputePipeline;
  private readonly computeBindGroup: GPUBindGroup;

  private readonly renderPipeline: GPURenderPipeline;
  private readonly renderBindGroup: GPUBindGroup;

  private readonly ca: [number, number, number, number];
  private readonly cb: [number, number, number, number];
  private readonly db: number;

  stepCount = 0;

  private constructor(
    device: GPUDevice,
    context: GPUCanvasContext,
    format: GPUTextureFormat,
    spec: GridSpec,
    scene: VoxelizedMeshScene,
  ) {
    this.device = device;
    this.context = context;
    this.format = format;
    this.spec = spec;
    this.wave = makePlaneWaveSpec(spec);
    this.scene = scene;

    const c0 = materialUpdateCoeffs(0, spec.dx, spec.dt);
    const c1 = materialUpdateCoeffs(1, spec.dx, spec.dt);
    const c2 = materialUpdateCoeffs(2, spec.dx, spec.dt);
    const c3 = materialUpdateCoeffs(3, spec.dx, spec.dt);
    this.ca = [c0.ca, c1.ca, c2.ca, c3.ca];
    this.cb = [c0.cb, c1.cb, c2.cb, c3.cb];
    this.db = hUpdateCoeff(spec.dx, spec.dt);

    const n = spec.nx * spec.ny * spec.nz;
    const vec4Bytes = n * 16;
    const storageUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;

    this.eEnvBuf = device.createBuffer({ size: vec4Bytes, usage: storageUsage });
    this.hBuf = device.createBuffer({ size: vec4Bytes, usage: storageUsage });

    const matU32 = new Uint32Array(n);
    for (let i = 0; i < n; i++) matU32[i] = scene.material[i];
    this.matBuf = device.createBuffer({ size: n * 4, usage: storageUsage });
    device.queue.writeBuffer(this.matBuf, 0, matU32);

    this.simParamsBuf = device.createBuffer({
      size: 80, // 5 vec4s = 80 bytes
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.renderParamsBuf = device.createBuffer({
      size: 128, // 8 vec4s = 128 bytes
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const computeModule = device.createShaderModule({ code: COMPUTE_WGSL });
    const computeLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      ],
    });
    const computePipeLayout = device.createPipelineLayout({ bindGroupLayouts: [computeLayout] });

    this.stepHPipeline = device.createComputePipeline({
      layout: computePipeLayout,
      compute: { module: computeModule, entryPoint: 'stepH' },
    });
    this.stepEPipeline = device.createComputePipeline({
      layout: computePipeLayout,
      compute: { module: computeModule, entryPoint: 'stepE' },
    });

    this.computeBindGroup = device.createBindGroup({
      layout: computeLayout,
      entries: [
        { binding: 0, resource: { buffer: this.simParamsBuf } },
        { binding: 1, resource: { buffer: this.eEnvBuf } },
        { binding: 2, resource: { buffer: this.hBuf } },
        { binding: 3, resource: { buffer: this.matBuf } },
      ],
    });

    const renderModule = device.createShaderModule({ code: RENDER_WGSL });
    const renderLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      ],
    });

    this.renderPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [renderLayout] }),
      vertex: { module: renderModule, entryPoint: 'vs' },
      fragment: {
        module: renderModule,
        entryPoint: 'fs',
        targets: [{ format: this.format }],
      },
      primitive: { topology: 'triangle-list' },
    });

    this.renderBindGroup = device.createBindGroup({
      layout: renderLayout,
      entries: [
        { binding: 0, resource: { buffer: this.renderParamsBuf } },
        { binding: 1, resource: { buffer: this.eEnvBuf } },
      ],
    });
  }

  static async create(canvas: HTMLCanvasElement, spec: GridSpec): Promise<WebGpuCowSim> {
    if (!navigator.gpu) {
      throw new Error('WebGPU is not available in this browser');
    }
    let adapter: GPUAdapter | null = null;
    for (let attempt = 0; attempt < 10 && !adapter; attempt++) {
      adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) await new Promise((r) => setTimeout(r, 200));
    }
    if (!adapter) {
      throw new Error('No WebGPU adapter available');
    }
    const maxBuf = adapter.limits.maxStorageBufferBindingSize;
    const needed = spec.nx * spec.ny * spec.nz * 16;
    if (needed > maxBuf) {
      throw new Error(`Grid buffer (${needed} B) exceeds adapter limit (${maxBuf} B)`);
    }
    const device = await adapter.requestDevice();
    device.addEventListener('uncapturederror', (e) => {
      console.error('WebGPU uncaptured error:', e.error.message);
    });
    device.lost.then((info) => {
      console.error('WebGPU device lost:', info.reason, info.message);
    });
    const context = canvas.getContext('webgpu');
    if (!context) {
      throw new Error('Failed to acquire WebGPU canvas context');
    }
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: 'opaque' });

    const scene = voxelizeTriMesh(loadHolsteinCowMesh(2.6), spec, MAT_COW, 0, true);
    return new WebGpuCowSim(device, context, format, spec, scene);
  }

  getTarget(): 'cow' | 'jet' {
    return this.targetId;
  }

  setTarget(target: 'cow' | 'jet', yawDeg = this.yawDeg): void {
    this.targetId = target;
    this.yawDeg = yawDeg;
    const yawRad = (yawDeg * Math.PI) / 180;
    const mesh = target === 'cow' ? loadHolsteinCowMesh(2.6) : buildGenericStealthJetMesh(2.6);
    this.scene = voxelizeTriMesh(mesh, this.spec, target === 'cow' ? MAT_COW : MAT_PEC, yawRad, target === 'cow');
    const n = this.spec.nx * this.spec.ny * this.spec.nz;
    const matU32 = new Uint32Array(n);
    for (let i = 0; i < n; i++) matU32[i] = this.scene.material[i];
    this.device.queue.writeBuffer(this.matBuf, 0, matU32);
    this.reset();
    this.step(60);
  }

  setYawDeg(yawDeg: number): void {
    this.yawDeg = yawDeg;
  }

  stats(): CowHudStats {
    const { nx, ny, nz, dx, dt } = this.spec;
    return {
      backend: 'WebGPU 3D FDTD',
      gridLabel: `${nx}×${ny}×${nz} (${(dx * 100).toFixed(1)} cm)`,
      stepCount: this.stepCount,
      simTimeNs: this.stepCount * dt * 1e9,
      cowMeanEMag: 0,
      cowMaxEMag: 0,
    };
  }

  reset(): void {
    const encoder = this.device.createCommandEncoder();
    encoder.clearBuffer(this.eEnvBuf);
    encoder.clearBuffer(this.hBuf);
    this.device.queue.submit([encoder.finish()]);
    this.stepCount = 0;
  }

  step(count = 1): void {
    const { nx, ny, nz, dt } = this.spec;
    const wgX = Math.ceil(nx / 8);
    const wgY = Math.ceil(ny / 4);
    const wgZ = Math.ceil(nz / 4);
    const tau = 1.2 / FREQ_HZ;

    const u32 = new Uint32Array(20);
    const f32 = new Float32Array(u32.buffer);

    for (let s = 0; s < count; s++) {
      const t = (this.stepCount + 0.5) * dt;
      const ramp = 1 - Math.exp(-((t / tau) * (t / tau)));
      const drive = this.wave.amp * ramp * Math.sin(OMEGA * t);

      u32[0] = nx;
      u32[1] = ny;
      u32[2] = nz;
      u32[3] = this.stepCount;
      u32[4] = this.wave.srcX;
      u32[5] = this.wave.spongeCells;
      f32[8] = this.db;
      f32[9] = drive;
      f32[10] = 0.03;
      f32[12] = this.ca[0];
      f32[13] = this.ca[1];
      f32[14] = this.ca[2];
      f32[15] = this.ca[3];
      f32[16] = this.cb[0];
      f32[17] = this.cb[1];
      f32[18] = this.cb[2];
      f32[19] = this.cb[3];

      this.device.queue.writeBuffer(this.simParamsBuf, 0, u32);

      const encoder = this.device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setBindGroup(0, this.computeBindGroup);
      pass.setPipeline(this.stepHPipeline);
      pass.dispatchWorkgroups(wgX, wgY, wgZ);
      pass.setPipeline(this.stepEPipeline);
      pass.dispatchWorkgroups(wgX, wgY, wgZ);
      pass.end();
      this.device.queue.submit([encoder.finish()]);

      this.stepCount++;
    }
  }

  render(canvas: HTMLCanvasElement, cam: CameraState, slice: SliceState, timeSec: number): void {
    const { nx, ny, nz, dx } = this.spec;
    const target = cam.target;

    const cp = Math.cos(cam.pitch);
    const sp = Math.sin(cam.pitch);
    const cy = Math.cos(cam.yaw);
    const sy = Math.sin(cam.yaw);

    const camPos = [
      target[0] + cam.distance * cp * sy,
      target[1] + cam.distance * sp,
      target[2] + cam.distance * cp * cy,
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

    const aspect = canvas.width / Math.max(1, canvas.height);
    const groundY = Math.max(2, Math.round(0.16 / dx)) * dx;

    const buf = new ArrayBuffer(128);
    const f32 = new Float32Array(buf);
    const u32 = new Uint32Array(buf);

    f32[0] = camPos[0];
    f32[1] = camPos[1];
    f32[2] = camPos[2];
    f32[3] = 0;

    f32[4] = rx;
    f32[5] = ry;
    f32[6] = rz;
    f32[7] = 0;

    f32[8] = ux;
    f32[9] = uy;
    f32[10] = uz;
    f32[11] = 0;

    f32[12] = fwd[0];
    f32[13] = fwd[1];
    f32[14] = fwd[2];
    f32[15] = 0;

    u32[16] = nx;
    u32[17] = ny;
    u32[18] = nz;
    u32[19] = slice.axis;

    f32[20] = nx * dx;
    f32[21] = ny * dx;
    f32[22] = nz * dx;
    f32[23] = aspect;

    f32[24] = slice.pos;
    f32[25] = 1.0; // fieldGain
    f32[26] = slice.showSlice ? 1.0 : 0.0;
    f32[27] = slice.showArrows ? 1.0 : 0.0;

    f32[28] = timeSec;
    f32[29] = groundY;
    f32[30] = Math.tan((34 * Math.PI) / 180 / 2);
    f32[31] = 0;

    this.device.queue.writeBuffer(this.renderParamsBuf, 0, buf);

    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0.985, g: 0.988, b: 0.992, a: 1 },
        },
      ],
    });
    pass.setPipeline(this.renderPipeline);
    pass.setBindGroup(0, this.renderBindGroup);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  async flush(): Promise<void> {
    try {
      await this.device.queue.onSubmittedWorkDone();
    } catch {
      // ignore on software adapter
    }
    await new Promise((r) => requestAnimationFrame(r));
  }
}
