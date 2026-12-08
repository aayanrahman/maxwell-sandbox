import './style.css';
import { GrapesRenderer } from './grapesSim';
import type { CameraState } from './webgpuSim';

function playMicrowaveBeep(): void {
  try {
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    for (let i = 0; i < 3; i++) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 2050;
      const start = ctx.currentTime + i * 0.28;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.12, start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.18);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.2);
    }
  } catch {
    // Audio unavailable
  }
}

function formatTimer(sec: number): string {
  const s = Math.max(0, Math.ceil(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, '0')}`;
}

export interface GrapesCaptureHandle {
  stepAndRender: (steps: number) => Promise<void>;
  setCamera: (yaw: number, pitch: number, dist?: number) => void;
  setState: (running: boolean, timerSec: number, slicePos?: number, showSlice?: boolean) => void;
  getEnhancement: () => number;
}

declare global {
  interface Window {
    __grapes3d?: GrapesCaptureHandle;
  }
}

export async function startGrapesApp(root: HTMLElement): Promise<void> {
  root.innerHTML = '';
  const container = document.createElement('div');
  container.className = 'cow-root';
  container.style.background = '#0c0e14';
  container.style.color = '#edf1f7';

  const canvas = document.createElement('canvas');
  canvas.className = 'cow-canvas';
  container.append(canvas);

  const header = document.createElement('div');
  header.className = 'cow-header';
  header.innerHTML = `
    <h1 class="cow-title" style="color:#ffffff;text-shadow:0 2px 12px rgba(0,0,0,0.75)">Why Grapes Spark in a Microwave</h1>
    <p class="cow-subtitle" style="color:rgba(237,241,247,0.82)">2.45 GHz 1.0 mm 3D FDTD (13.9 cells/λ_grape) · Two 2.4 cm grapes (εr = 78, σ = 1.35 S/m) · Khattak et al., PNAS 2019.</p>
    <div class="cow-rcs" id="grapes-readout" style="background:rgba(15,23,42,0.88);color:#fef08a;border-color:rgba(251,191,36,0.4)">Computed contact |E| enhancement: --</div>
    <div style="margin-top:8px;display:flex;gap:12px;pointer-events:auto">
      <a class="cow-back" style="margin-top:0;color:#93c5fd" href="?mode=cow">Radar Cow</a>
      <a class="cow-back" style="margin-top:0;color:#93c5fd" href="?mode=cow5g">Cow Blocks 5G</a>
      <a class="cow-back" style="margin-top:0;color:#94a3b8" href="./">← 2D Sandbox</a>
    </div>
  `;
  container.append(header);

  const panel = document.createElement('div');
  panel.className = 'cow-panel';
  panel.style.background = 'rgba(18, 21, 29, 0.90)';
  panel.style.color = '#edf1f7';
  panel.style.borderColor = 'rgba(255,255,255,0.14)';
  panel.innerHTML = `
    <div style="background:#06130b;border:1px solid rgba(52,211,153,0.35);border-radius:8px;padding:8px 10px;display:flex;justify-content:space-between;align-items:baseline;font-family:ui-monospace,monospace">
      <span id="grapes-timer" style="font-size:24px;font-weight:700;color:#34d399;letter-spacing:0.06em">0:15</span>
      <span style="font-size:11px;color:rgba(167,243,208,0.75)">2.45 GHz</span>
    </div>
    <div class="cow-btn-row">
      <button class="cow-btn" id="grapes-start" style="background:#16a34a;border-color:#22c55e;color:#fff">START</button>
      <button class="cow-btn" id="grapes-reset" style="background:rgba(255,255,255,0.08);border-color:rgba(255,255,255,0.16);color:#fff">RESET</button>
    </div>
    <div class="cow-section">
      <div class="cow-label" style="color:#cbd5e1"><span>Computed |E| Slice (Inferno)</span><span>Peak</span></div>
      <div style="height:8px;border-radius:4px;background:linear-gradient(90deg,#0d0524,#730f6b,#e04724,#fcbe38,#fcfdeb)"></div>
    </div>
    <label class="cow-toggle-row" style="color:#e2e8f0">
      <span>Computed |E| Slice Plane</span>
      <input type="checkbox" id="grapes-slice-toggle" checked />
    </label>
    <div class="cow-section">
      <div class="cow-label" style="color:#94a3b8">
        <span>Slice Z</span>
        <span id="grapes-slice-val">50%</span>
      </div>
      <input class="cow-slider" id="grapes-slice-slider" type="range" min="15" max="85" value="50" />
    </div>
    <div class="cow-stats" style="color:#94a3b8;border-top-color:rgba(255,255,255,0.1)">
      <span id="grapes-grid">84×56×56 (1.0 mm)</span>
      <span id="grapes-fps">-- FPS</span>
    </div>
  `;
  container.append(panel);

  const hint = document.createElement('div');
  hint.className = 'cow-hint';
  hint.style.color = 'rgba(237,241,247,0.68)';
  hint.textContent = 'Drag to orbit · Slice & glow driven directly by 1.0 mm 3D FDTD |E| (no synthetic bloom)';
  container.append(hint);

  root.append(container);

  const params = new URLSearchParams(location.search);
  const captureMode = params.get('capture') === '1';

  const resize = () => {
    const dpr = captureMode ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(2, Math.floor(container.clientWidth * dpr));
    canvas.height = Math.max(2, Math.floor(container.clientHeight * dpr));
  };
  resize();
  window.addEventListener('resize', resize);

  const renderer = new GrapesRenderer(canvas);
  const cam: CameraState = {
    yaw: 0.34,
    pitch: 0.24,
    distance: 0.115,
    target: [0, 0.012, 0],
  };

  let running = !captureMode;
  let timerSec = 15.0;
  let slicePos = 0.5;
  let showSlice = true;

  const timerEl = panel.querySelector<HTMLElement>('#grapes-timer')!;
  const startBtn = panel.querySelector<HTMLButtonElement>('#grapes-start')!;
  const resetBtn = panel.querySelector<HTMLButtonElement>('#grapes-reset')!;
  const sliceToggle = panel.querySelector<HTMLInputElement>('#grapes-slice-toggle')!;
  const sliceSlider = panel.querySelector<HTMLInputElement>('#grapes-slice-slider')!;
  const sliceVal = panel.querySelector<HTMLElement>('#grapes-slice-val')!;
  const readoutEl = header.querySelector<HTMLElement>('#grapes-readout')!;
  const gridEl = panel.querySelector<HTMLElement>('#grapes-grid')!;
  const fpsEl = panel.querySelector<HTMLElement>('#grapes-fps')!;

  const syncUi = () => {
    const st = renderer.stats();
    timerEl.textContent = formatTimer(timerSec);
    timerEl.style.color = running ? '#fbbf24' : '#34d399';
    startBtn.textContent = running ? 'STOP' : 'START';
    startBtn.style.background = running ? '#dc2626' : '#16a34a';
    startBtn.style.borderColor = running ? '#ef4444' : '#22c55e';
    sliceToggle.checked = showSlice;
    sliceSlider.value = String(Math.round(slicePos * 100));
    sliceVal.textContent = `${Math.round(slicePos * 100)}%`;
    gridEl.textContent = st.gridLabel;

    const enh = st.contactEnhancement;
    const intensity = enh * enh;
    const status = enh >= 4.5 ? 'Mie contact hot spot!' : enh >= 2.0 ? 'Mie resonance building' : 'warming up';
    readoutEl.textContent = `Computed contact |E| enhancement: ${enh.toFixed(1)}× (${intensity.toFixed(0)}× |E|² · ${status})`;
  };

  startBtn.addEventListener('click', () => {
    if (!running && timerSec <= 0) timerSec = 15.0;
    running = !running;
    syncUi();
  });

  resetBtn.addEventListener('click', () => {
    renderer.reset();
    running = false;
    timerSec = 15.0;
    syncUi();
  });

  sliceToggle.addEventListener('change', () => {
    showSlice = sliceToggle.checked;
  });

  sliceSlider.addEventListener('input', () => {
    slicePos = Number(sliceSlider.value) / 100;
    showSlice = true;
    syncUi();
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
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    cam.yaw -= dx * 0.008;
    cam.pitch = Math.max(0.05, Math.min(1.1, cam.pitch + dy * 0.008));
  });
  canvas.addEventListener('pointerup', () => {
    dragging = false;
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      cam.distance = Math.max(0.06, Math.min(0.22, cam.distance + e.deltaY * 0.0001));
    },
    { passive: false },
  );

  // Pre-warm enough steps on interactive load so the Mie hot spot is visible within ~1 s
  if (!captureMode) {
    renderer.step(260);
  }

  const renderOnce = () => {
    renderer.render(cam, slicePos, showSlice, running);
  };

  syncUi();
  renderOnce();

  window.__grapes3d = {
    stepAndRender: async (steps: number) => {
      if (steps > 0) renderer.step(steps);
      syncUi();
      renderOnce();
      await new Promise((r) => requestAnimationFrame(r));
    },
    setCamera: (yaw: number, pitch: number, dist?: number) => {
      cam.yaw = yaw;
      cam.pitch = pitch;
      if (dist !== undefined) cam.distance = dist;
    },
    setState: (r: boolean, tSec: number, sPos?: number, sShow?: boolean) => {
      running = r;
      timerSec = tSec;
      if (sPos !== undefined) slicePos = sPos;
      if (sShow !== undefined) showSlice = sShow;
      syncUi();
    },
    getEnhancement: () => renderer.stats().contactEnhancement,
  };

  document.body.dataset.ready = '1';
  if (captureMode) return;

  let last = performance.now();
  let fpsAcc = 0;
  let fpsFrames = 0;
  const tick = (now: number) => {
    const dtSec = Math.min(0.1, (now - last) / 1000);
    last = now;
    fpsAcc += dtSec;
    fpsFrames++;
    if (fpsAcc >= 0.5) {
      fpsEl.textContent = `${Math.round(fpsFrames / fpsAcc)} FPS`;
      fpsAcc = 0;
      fpsFrames = 0;
    }

    if (running) {
      renderer.step(2);
      timerSec = Math.max(0, timerSec - dtSec);
      if (timerSec <= 0) {
        running = false;
        playMicrowaveBeep();
      }
      syncUi();
    }

    renderOnce();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
