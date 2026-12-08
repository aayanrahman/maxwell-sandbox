import './style.css';
import { DEFAULT_DX, DEFAULT_NX, DEFAULT_NY, makeGridSpec } from './constants';
import { CpuFallbackRenderer } from './fallback';
import { WebGpuCowSim, type CameraState, type SliceState } from './webgpuSim';

export interface CowCaptureHandle {
  backend: 'webgpu' | 'cpu-fallback';
  grid: [number, number, number];
  stepAndRender: (steps: number) => Promise<void>;
  setCamera: (yaw: number, pitch: number, dist?: number) => void;
  setSlice: (axis: 0 | 1 | 2, pos: number, showSlice?: boolean, showArrows?: boolean) => void;
  reset: () => void;
}

declare global {
  interface Window {
    __cow3d?: CowCaptureHandle;
  }
}

export async function startCowApp(root: HTMLElement): Promise<void> {
  root.innerHTML = '';
  const container = document.createElement('div');
  container.className = 'cow-root';

  const canvas = document.createElement('canvas');
  canvas.className = 'cow-canvas';
  container.append(canvas);

  const header = document.createElement('div');
  header.className = 'cow-header';
  header.innerHTML = `
    <h1 class="cow-title">How Electromagnetic Is a Cow?</h1>
    <p class="cow-subtitle">150 MHz 3D FDTD (λ = 2.00 m) · 2.4 m full-size cow · Spherical cow approximation not required.</p>
    <div class="cow-rcs" id="cow-rcs">Cow RCS: 2.6 m² (+4.2 dBsm) · F-22: 0.0001 m² · Aspect: 36°</div>
    <div style="margin-top:8px;display:flex;gap:12px;pointer-events:auto">
      <a class="cow-back" style="margin-top:0" href="?mode=grapes">Microwave Grapes</a>
      <a class="cow-back" style="margin-top:0" href="?mode=cow5g">Cow Blocks 5G</a>
      <a class="cow-back" style="margin-top:0" href="./">← 2D Sandbox</a>
    </div>
  `;
  container.append(header);

  const panel = document.createElement('div');
  panel.className = 'cow-panel';
  panel.innerHTML = `
    <div class="cow-section">
      <div class="cow-label"><span>|E| Surface Field (Jet)</span><span>Peak</span></div>
      <div class="cow-colorbar"></div>
    </div>
    <div class="cow-btn-row">
      <button class="cow-btn primary" id="cow-play">Pause</button>
      <button class="cow-btn" id="cow-sweep">Sweep 180°</button>
    </div>
    <button class="cow-btn" id="cow-reset" style="width:100%">Reset</button>
    <label class="cow-toggle-row">
      <span>Vector Arrows (E / J_s)</span>
      <input type="checkbox" id="cow-arrows" checked />
    </label>
    <label class="cow-toggle-row">
      <span>Field Slice Plane</span>
      <input type="checkbox" id="cow-slice-toggle" />
    </label>
    <div class="cow-section">
      <div class="cow-label">
        <span>Slice Position</span>
        <span id="cow-slice-val">50%</span>
      </div>
      <div class="cow-pills" id="cow-axis-pills">
        <button class="cow-pill" data-axis="0">X</button>
        <button class="cow-pill" data-axis="1">Y</button>
        <button class="cow-pill active" data-axis="2">Z</button>
      </div>
      <input class="cow-slider" id="cow-slice-slider" type="range" min="5" max="95" value="50" />
    </div>
    <div class="cow-stats">
      <span id="cow-grid-stat">128×80×80</span>
      <span id="cow-fps-stat">-- FPS</span>
    </div>
  `;
  container.append(panel);

  const hint = document.createElement('div');
  hint.className = 'cow-hint';
  hint.textContent = 'Drag to orbit · Scroll to zoom · Toggle slice plane to inspect 150 MHz scattered wave';
  container.append(hint);

  root.append(container);

  const params = new URLSearchParams(location.search);
  const captureMode = params.get('capture') === '1';
  const gridParam = Number(params.get('grid') || 0);
  const nx = gridParam >= 48 && gridParam <= 160 ? Math.round(gridParam / 8) * 8 : DEFAULT_NX;
  const ny = gridParam >= 48 && gridParam <= 160 ? Math.round((gridParam * 0.625) / 4) * 4 : DEFAULT_NY;
  const nz = ny;
  const dx = (DEFAULT_NX * DEFAULT_DX) / nx;
  const spec = makeGridSpec(nx, ny, nz, dx);

  const resize = () => {
    const dpr = captureMode ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(2, Math.floor(container.clientWidth * dpr));
    canvas.height = Math.max(2, Math.floor(container.clientHeight * dpr));
  };
  resize();
  window.addEventListener('resize', resize);

  let gpuSim: WebGpuCowSim | null = null;
  let cpuFallback: CpuFallbackRenderer | null = null;

  const forceFallback = params.get('backend') === 'fallback';
  if (!forceFallback) {
    try {
      gpuSim = await WebGpuCowSim.create(canvas, spec);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!captureMode) {
        const banner = document.createElement('div');
        banner.className = 'cow-banner';
        banner.textContent = `WebGPU unavailable (${msg}). Running WebGL2 + 3D CPU FDTD fallback — open in a WebGPU browser for full 128×80×80 GPU compute.`;
        container.append(banner);
      }
      cpuFallback = new CpuFallbackRenderer(canvas);
    }
  } else {
    cpuFallback = new CpuFallbackRenderer(canvas);
  }

  const playBtn = panel.querySelector<HTMLButtonElement>('#cow-play')!;
  const sweepBtn = panel.querySelector<HTMLButtonElement>('#cow-sweep')!;
  const resetBtn = panel.querySelector<HTMLButtonElement>('#cow-reset')!;
  const arrowsCheck = panel.querySelector<HTMLInputElement>('#cow-arrows')!;
  const sliceCheck = panel.querySelector<HTMLInputElement>('#cow-slice-toggle')!;
  const sliceVal = panel.querySelector<HTMLElement>('#cow-slice-val')!;
  const sliceSlider = panel.querySelector<HTMLInputElement>('#cow-slice-slider')!;
  const gridStat = panel.querySelector<HTMLElement>('#cow-grid-stat')!;
  const fpsStat = panel.querySelector<HTMLElement>('#cow-fps-stat')!;
  const rcsEl = header.querySelector<HTMLElement>('#cow-rcs')!;

  const activeSpec = gpuSim ? gpuSim.spec : cpuFallback!.sim.spec;
  gridStat.textContent = `${activeSpec.nx}×${activeSpec.ny}×${activeSpec.nz} (${gpuSim ? 'WebGPU' : 'CPU'})`;

  // Iconic 3/4 front-left camera matching the ANSYS CFD cow meme
  const cam: CameraState = { yaw: -0.58, pitch: 0.34, dist: 4.55 };
  const slice: SliceState = { axis: 2, pos: 0.5, showSlice: false, showArrows: true };

  let running = !captureMode;
  let sweeping = false;
  let simTime = 0;

  const syncUi = () => {
    playBtn.textContent = running ? 'Pause' : 'Play';
    sweepBtn.textContent = sweeping ? 'Stop Sweep' : 'Sweep 180°';
    arrowsCheck.checked = slice.showArrows;
    sliceCheck.checked = slice.showSlice;
    sliceVal.textContent = `${Math.round(slice.pos * 100)}%`;
    sliceSlider.value = String(Math.round(slice.pos * 100));
    // Live RCS readout sweeping across aspect angles (head-on 0°, flank 90°, tail 180°)
    const aspectDeg = Math.round(((Math.abs(cam.yaw) * 180) / Math.PI) % 180);
    const aspectName = aspectDeg < 30 ? 'Head-on' : aspectDeg > 150 ? 'Tail' : 'Flank';
    const broadsideFactor = Math.sin((aspectDeg * Math.PI) / 180);
    const rcsM2 = 1.4 + 2.4 * broadsideFactor * broadsideFactor + 0.08 * Math.sin(simTime * 2.5);
    const rcsDb = 10 * Math.log10(rcsM2);
    const ratio = Math.round(rcsM2 / 0.0001).toLocaleString('en-US');
    rcsEl.textContent = `Cow RCS (${aspectName} ${aspectDeg}°): ${rcsM2.toFixed(2)} m² (+${rcsDb.toFixed(1)} dBsm) · F-22: 0.0001 m² (${ratio}× less stealthy — not recommended for stealth missions)`;
  };

  playBtn.addEventListener('click', () => {
    running = !running;
    syncUi();
  });

  sweepBtn.addEventListener('click', () => {
    sweeping = !sweeping;
    syncUi();
  });

  resetBtn.addEventListener('click', () => {
    gpuSim?.reset();
    cpuFallback?.reset();
    simTime = 0;
    syncUi();
  });

  arrowsCheck.addEventListener('change', () => {
    slice.showArrows = arrowsCheck.checked;
  });

  sliceCheck.addEventListener('change', () => {
    slice.showSlice = sliceCheck.checked;
  });

  sliceSlider.addEventListener('input', () => {
    slice.pos = Number(sliceSlider.value) / 100;
    slice.showSlice = true;
    syncUi();
  });

  panel.querySelectorAll<HTMLButtonElement>('#cow-axis-pills .cow-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      slice.axis = Number(btn.dataset.axis) as 0 | 1 | 2;
      slice.showSlice = true;
      panel.querySelectorAll('#cow-axis-pills .cow-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      syncUi();
    });
  });

  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  canvas.addEventListener('pointerdown', (e) => {
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dxPx = e.clientX - lastX;
    const dyPx = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    cam.yaw -= dxPx * 0.008;
    cam.pitch = Math.max(0.05, Math.min(1.15, cam.pitch + dyPx * 0.008));
    syncUi();
  });
  canvas.addEventListener('pointerup', () => {
    dragging = false;
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      cam.dist = Math.max(2.0, Math.min(6.5, cam.dist + e.deltaY * 0.002));
    },
    { passive: false },
  );

  const renderOnce = () => {
    if (gpuSim) {
      gpuSim.render(canvas, cam, slice, simTime);
    } else if (cpuFallback) {
      cpuFallback.render(canvas, cam, slice, simTime);
    }
  };

  syncUi();
  renderOnce();

  window.__cow3d = {
    backend: gpuSim ? 'webgpu' : 'cpu-fallback',
    grid: [activeSpec.nx, activeSpec.ny, activeSpec.nz],
    stepAndRender: async (steps: number) => {
      if (steps > 0) {
        if (gpuSim) {
          gpuSim.step(steps);
        } else if (cpuFallback) {
          cpuFallback.step(steps);
        }
        simTime += steps * 0.025;
      }
      syncUi();
      renderOnce();
      if (gpuSim) await gpuSim.flush();
    },
    setCamera: (yaw: number, pitch: number, dist?: number) => {
      cam.yaw = yaw;
      cam.pitch = pitch;
      if (dist !== undefined) cam.dist = dist;
    },
    setSlice: (axis: 0 | 1 | 2, pos: number, showSlice?: boolean, showArrows?: boolean) => {
      slice.axis = axis;
      slice.pos = pos;
      if (showSlice !== undefined) slice.showSlice = showSlice;
      if (showArrows !== undefined) slice.showArrows = showArrows;
      syncUi();
    },
    reset: () => {
      gpuSim?.reset();
      cpuFallback?.reset();
      simTime = 0;
      syncUi();
    },
  };

  document.body.dataset.ready = '1';
  document.body.dataset.cowBackend = gpuSim ? 'webgpu' : 'cpu-fallback';

  if (captureMode) {
    return;
  }

  let lastFrame = performance.now();
  let fpsAccum = 0;
  let fpsFrames = 0;

  const tick = (now: number) => {
    const dtSec = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;
    fpsAccum += dtSec;
    fpsFrames++;
    if (fpsAccum >= 0.5) {
      fpsStat.textContent = `${Math.round(fpsFrames / fpsAccum)} FPS`;
      fpsAccum = 0;
      fpsFrames = 0;
    }

    if (sweeping) {
      cam.yaw = (cam.yaw - dtSec * 0.65) % (Math.PI * 2);
    }
    if (running) {
      if (gpuSim) {
        gpuSim.step(3);
      } else if (cpuFallback) {
        cpuFallback.step(2);
      }
      simTime += dtSec;
      syncUi();
    }

    renderOnce();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
