import './style.css';
import { createMaxwellBackend, detectBackendKind } from '../../sim/create';
import { WebGPUUnavailableError, type MaxwellBackend, type RenderView } from '../../sim/types';
import {
  DOMAIN_CM,
  FOOD_SPECS,
  FREQ_HZ,
  buildMaterials,
  buildSources,
  clampFoodOffset,
  makeLayout,
  measureHotSpotSpacing,
  type FoodKind,
  type MicrowaveLayout,
  type MicrowaveSimState,
  type SpacingMeasurement,
} from './physics';
import { FoodHeatTracker, measureForkTips, type ForkTipReading, type HeatStats } from './heat';
import { MicrowaveRenderer } from './renderer';

const FOOD_ORDER: FoodKind[] = ['chocolate', 'water', 'plate', 'fork', 'empty'];
const IDLE_HIDE_MS = 4500;

function chooseMicrowaveGrid(search: string, backend: 'webgpu' | 'webgl2'): number {
  const q = new URLSearchParams(search);
  const req = Number(q.get('grid'));
  if (Number.isFinite(req) && req >= 128) {
    return Math.max(128, Math.min(768, Math.round(req / 16) * 16));
  }
  const coarse = typeof window !== 'undefined' && (window.matchMedia?.('(pointer: coarse)').matches ?? false);
  const narrow = typeof window !== 'undefined' && Math.min(window.innerWidth, window.innerHeight) < 700;
  if (backend === 'webgl2') return coarse || narrow ? 192 : 256;
  return coarse || narrow ? 256 : 384;
}

function stepsForGrid(grid: number, backend: 'webgpu' | 'webgl2'): number {
  // Keep physical wave transit time (~0.8 s across cavity) consistent across grid sizes.
  const target = Math.max(4, Math.round((grid / 384) * 10));
  return backend === 'webgl2' ? Math.min(target, 6) : Math.min(target, 12);
}

function captionFor(state: MicrowaveSimState): string {
  if (state.food === 'fork') return FOOD_SPECS.fork.caption;
  if (state.turntableOn && state.stirrerOn) {
    return 'Turntable + mode stirrer: both the food and the standing wave move, erasing cold spots.';
  }
  if (state.turntableOn) {
    return 'Spinning the plate moves cold spots through the hot antinodes, evening out the heat.';
  }
  if (state.stirrerOn) {
    return 'A spinning metal paddle scrambles the cavity modes so hot spots sweep around.';
  }
  return FOOD_SPECS[state.food].caption;
}

export async function startMicrowaveDemo(root: HTMLElement, canvas: HTMLCanvasElement) {
  const q = new URLSearchParams(location.search);
  const backendKind = await detectBackendKind();
  const gridSize = chooseMicrowaveGrid(location.search, backendKind);
  const layout = makeLayout(gridSize);

  const mwRoot = document.createElement('div');
  mwRoot.className = 'mw-root';
  if (q.get('idle') === '1') mwRoot.classList.add('mw-idle');

  const stage = document.createElement('div');
  stage.className = 'mw-stage';

  // Move existing #sim canvas into the centered square stage so aspect ratio is always 1:1.
  stage.append(canvas);

  const overlay = document.createElement('canvas');
  overlay.id = 'mw-overlay';
  stage.append(overlay);
  mwRoot.append(stage);

  // Top bar: brand + compact live telemetry
  const topbar = document.createElement('header');
  topbar.className = 'mw-topbar mw-chrome';
  topbar.innerHTML = `
    <div class="mw-brand">
      <a class="mw-back" href="./" title="Back to Maxwell Sandbox">← Sandbox</a>
      <h1 class="mw-title">Microwave Oven <span>2.45 GHz</span></h1>
    </div>
    <div class="mw-metrics">
      <div class="mw-pill mw-pill-accent" id="mw-c-pill" hidden>c ≈ <strong id="mw-c-val">3.00×10⁸</strong> m/s</div>
      <div class="mw-pill" id="mw-uni-pill">Uniformity <strong id="mw-uni-val">—</strong></div>
      <div class="mw-pill" id="mw-temp-pill">Peak <strong id="mw-temp-val">22°C</strong></div>
      <div class="mw-pill"><strong id="mw-fps-val">—</strong> fps · <span id="mw-backend-val">${backendKind}</span></div>
    </div>
  `;
  mwRoot.append(topbar);

  // One-line plain-English caption
  const captionEl = document.createElement('div');
  captionEl.className = 'mw-caption mw-chrome';
  mwRoot.append(captionEl);

  // Bottom big-control dock
  const dock = document.createElement('nav');
  dock.className = 'mw-dock mw-chrome';
  dock.setAttribute('aria-label', 'Microwave controls');

  const foodGroup = document.createElement('div');
  foodGroup.className = 'mw-group';
  const foodButtons = new Map<FoodKind, HTMLButtonElement>();
  for (const kind of FOOD_ORDER) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mw-btn';
    btn.textContent = FOOD_SPECS[kind].shortLabel;
    btn.dataset.food = kind;
    foodButtons.set(kind, btn);
    foodGroup.append(btn);
  }

  const sep = document.createElement('div');
  sep.className = 'mw-sep';

  const toggleGroup = document.createElement('div');
  toggleGroup.className = 'mw-group';

  const makeToggle = (label: string, extraClass = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `mw-btn ${extraClass}`.trim();
    b.textContent = label;
    return b;
  };

  const turntableBtn = makeToggle('Turntable', 'mw-btn-toggle');
  const stirrerBtn = makeToggle('Mode Stirrer', 'mw-btn-toggle');
  const viewBtn = makeToggle('Field Heat', 'mw-btn-toggle');
  const resetBtn = makeToggle('Reset Heat');
  const pauseBtn = makeToggle('Pause');

  toggleGroup.append(turntableBtn, stirrerBtn, viewBtn, resetBtn, pauseBtn);
  dock.append(foodGroup, sep, toggleGroup);
  mwRoot.append(dock);

  root.innerHTML = '';
  root.append(mwRoot);

  // Create WebGPU / WebGL2 FDTD backend
  let backend: MaxwellBackend;
  try {
    backend = await createMaxwellBackend(canvas, {
      width: gridSize,
      height: gridSize,
      pml: layout.pml,
    });
  } catch (err) {
    const msg =
      err instanceof WebGPUUnavailableError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
    mwRoot.innerHTML = `<div style="max-width:460px;padding:24px;text-align:center;line-height:1.5">
      <h2 style="margin:0 0 8px">WebGPU / WebGL2 required</h2>
      <p style="color:#94a3b8;margin:0">${msg}</p>
    </div>`;
    return;
  }

  const cPill = topbar.querySelector<HTMLElement>('#mw-c-pill')!;
  const cVal = topbar.querySelector<HTMLElement>('#mw-c-val')!;
  const uniPill = topbar.querySelector<HTMLElement>('#mw-uni-pill')!;
  const uniVal = topbar.querySelector<HTMLElement>('#mw-uni-val')!;
  const tempPill = topbar.querySelector<HTMLElement>('#mw-temp-pill')!;
  const tempVal = topbar.querySelector<HTMLElement>('#mw-temp-val')!;
  const fpsVal = topbar.querySelector<HTMLElement>('#mw-fps-val')!;
  const backendVal = topbar.querySelector<HTMLElement>('#mw-backend-val')!;
  backendVal.textContent = backend.kind;

  // Initial state (supports query params for scripted clips/testing: ?food=water&turntable=1&stirrer=1&view=energy)
  const initialFood = FOOD_ORDER.includes(q.get('food') as FoodKind)
    ? (q.get('food') as FoodKind)
    : 'chocolate';
  const state: MicrowaveSimState = {
    food: initialFood,
    foodOffsetXCm: 0,
    foodOffsetYCm: 0,
    foodAngleRad: 0,
    turntableOn: q.get('turntable') === '1',
    stirrerOn: q.get('stirrer') === '1',
    stirrerAngleRad: 0,
  };
  let viewMode: 'ez' | 'energy' = q.get('view') === 'ez' ? 'ez' : 'energy';
  let paused = false;

  const matBuf = new Uint32Array(gridSize * gridSize);
  const heatTracker = new FoodHeatTracker();
  const renderer = new MicrowaveRenderer();
  const overlayCtx = overlay.getContext('2d')!;

  let lastStats: HeatStats = heatTracker.computeStats(state.food);
  let emptySpacing: SpacingMeasurement | null = null;
  let forkTips: ForkTipReading[] = [];
  let materialsDirty = false;
  let readBusy = false;
  let dragging = false;
  let dragStartFoodX = 0;
  let dragStartFoodY = 0;
  let dragStartPtrX = 0;
  let dragStartPtrY = 0;

  const syncMaterials = () => {
    buildMaterials(layout, state, matBuf);
    backend.setMaterials(matBuf);
    materialsDirty = false;
  };

  const syncUi = () => {
    for (const [kind, btn] of foodButtons) {
      btn.setAttribute('aria-pressed', kind === state.food ? 'true' : 'false');
    }
    turntableBtn.setAttribute('aria-pressed', state.turntableOn ? 'true' : 'false');
    stirrerBtn.setAttribute('aria-pressed', state.stirrerOn ? 'true' : 'false');
    viewBtn.setAttribute('aria-pressed', viewMode === 'ez' ? 'true' : 'false');
    viewBtn.textContent = viewMode === 'energy' ? 'Show Waves' : 'Standing Heat';
    pauseBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
    pauseBtn.textContent = paused ? 'Play' : 'Pause';
    captionEl.textContent = captionFor(state);

    const hasHeat = state.food === 'chocolate' || state.food === 'water' || state.food === 'plate';
    uniPill.hidden = !hasHeat;
    tempPill.hidden = !hasHeat;
    document.body.dataset.food = state.food;
  };

  const setFood = (next: FoodKind) => {
    state.food = next;
    state.foodOffsetXCm = 0;
    state.foodOffsetYCm = 0;
    state.foodAngleRad = 0;
    forkTips = [];
    emptySpacing = null;
    heatTracker.configure(next, layout.omega, true);
    lastStats = heatTracker.computeStats(next);
    syncMaterials();
    backend.resetFields();
    backend.step(280);
    syncUi();
  };

  // Wire controls
  for (const [kind, btn] of foodButtons) {
    btn.addEventListener('click', () => {
      wakeChrome();
      setFood(kind);
    });
  }

  turntableBtn.addEventListener('click', () => {
    wakeChrome();
    state.turntableOn = !state.turntableOn;
    syncUi();
  });

  stirrerBtn.addEventListener('click', () => {
    wakeChrome();
    state.stirrerOn = !state.stirrerOn;
    syncMaterials();
    syncUi();
  });

  viewBtn.addEventListener('click', () => {
    wakeChrome();
    viewMode = viewMode === 'ez' ? 'energy' : 'ez';
    syncUi();
  });

  resetBtn.addEventListener('click', () => {
    wakeChrome();
    heatTracker.reset();
    lastStats = heatTracker.computeStats(state.food);
  });

  pauseBtn.addEventListener('click', () => {
    wakeChrome();
    paused = !paused;
    syncUi();
  });

  // Idle auto-hide for clean screen recording
  let idleTimer = 0;
  let hoveringControls = false;

  const scheduleIdle = () => {
    window.clearTimeout(idleTimer);
    if (hoveringControls || paused || dragging) return;
    idleTimer = window.setTimeout(() => {
      if (!hoveringControls && !paused && !dragging) {
        mwRoot.classList.add('mw-idle');
      }
    }, IDLE_HIDE_MS);
  };

  const wakeChrome = () => {
    mwRoot.classList.remove('mw-idle');
    scheduleIdle();
  };

  dock.addEventListener('pointerenter', () => {
    hoveringControls = true;
    wakeChrome();
  });
  dock.addEventListener('pointerleave', () => {
    hoveringControls = false;
    scheduleIdle();
  });
  topbar.addEventListener('pointerenter', () => {
    hoveringControls = true;
    wakeChrome();
  });
  topbar.addEventListener('pointerleave', () => {
    hoveringControls = false;
    scheduleIdle();
  });
  mwRoot.addEventListener('pointermove', () => wakeChrome(), { passive: true });
  mwRoot.addEventListener('pointerdown', () => wakeChrome(), { passive: true });

  // Pointer drag + trackpad wheel rotation inside the cavity
  const clientToCm = (clientX: number, clientY: number) => {
    const rect = stage.getBoundingClientRect();
    const x = ((clientX - rect.left) / Math.max(1, rect.width)) * DOMAIN_CM;
    const y = ((clientY - rect.top) / Math.max(1, rect.height)) * DOMAIN_CM;
    return { x, y };
  };

  canvas.addEventListener('pointerdown', (ev) => {
    if (state.food === 'empty') return;
    const pt = clientToCm(ev.clientX, ev.clientY);
    const fcx = layout.cavCenterXCm + state.foodOffsetXCm;
    const fcy = layout.cavCenterYCm + state.foodOffsetYCm;
    if (Math.hypot(pt.x - fcx, pt.y - fcy) > 13.5) return;
    dragging = true;
    canvas.classList.add('mw-dragging');
    canvas.setPointerCapture(ev.pointerId);
    dragStartFoodX = state.foodOffsetXCm;
    dragStartFoodY = state.foodOffsetYCm;
    dragStartPtrX = pt.x;
    dragStartPtrY = pt.y;
    wakeChrome();
  });

  canvas.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const pt = clientToCm(ev.clientX, ev.clientY);
    const clamped = clampFoodOffset(
      state.food,
      dragStartFoodX + (pt.x - dragStartPtrX),
      dragStartFoodY + (pt.y - dragStartPtrY),
    );
    state.foodOffsetXCm = clamped.x;
    state.foodOffsetYCm = clamped.y;
    materialsDirty = true;
  });

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    canvas.classList.remove('mw-dragging');
    scheduleIdle();
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  // Trackpad / mouse wheel rotates the food smoothly when turntable is off
  canvas.addEventListener(
    'wheel',
    (ev) => {
      if (state.food === 'empty') return;
      ev.preventDefault();
      wakeChrome();
      state.foodAngleRad += (ev.deltaY + ev.deltaX) * 0.0025;
      materialsDirty = true;
    },
    { passive: false },
  );

  // Keyboard shortcuts
  window.addEventListener('keydown', (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    wakeChrome();
    if (ev.code === 'Space') {
      ev.preventDefault();
      paused = !paused;
      syncUi();
    } else if (ev.key === 't' || ev.key === 'T') {
      state.turntableOn = !state.turntableOn;
      syncUi();
    } else if (ev.key === 'm' || ev.key === 'M') {
      state.stirrerOn = !state.stirrerOn;
      syncMaterials();
      syncUi();
    } else if (ev.key === 'v' || ev.key === 'V') {
      viewMode = viewMode === 'ez' ? 'energy' : 'ez';
      syncUi();
    } else if (ev.key === 'r' || ev.key === 'R') {
      heatTracker.reset();
      lastStats = heatTracker.computeStats(state.food);
    } else if (ev.key >= '1' && ev.key <= '5') {
      setFood(FOOD_ORDER[Number(ev.key) - 1]);
    }
  });

  // Initialize materials, sources, and pre-warm so standing waves are live immediately on frame 0!
  heatTracker.configure(state.food, layout.omega, true);
  syncMaterials();
  backend.setSources(buildSources(layout));
  syncUi();
  backend.step(420);

  const stepsPerFrame = Number(q.get('steps')) || stepsForGrid(gridSize, backend.kind);

  document.body.dataset.ready = '1';
  document.body.dataset.backend = backend.kind;
  document.body.dataset.grid = String(gridSize);

  const resizeOverlay = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = stage.getBoundingClientRect();
    const w = Math.max(2, Math.round(rect.width * dpr));
    const h = Math.max(2, Math.round(rect.height * dpr));
    if (overlay.width !== w || overlay.height !== h) {
      overlay.width = w;
      overlay.height = h;
    }
    return { w, h };
  };

  let lastFrameMs = performance.now();
  let lastReadMs = lastFrameMs;
  let fpsAccum = 0;
  let fpsFrames = 0;
  let fpsDisplay = 0;
  let frameCount = 0;

  const measureEmptySpacing = (energy: Float32Array, lay: MicrowaveLayout) => {
    const n = lay.grid;
    const cy = Math.round(lay.cavCenterYCm / lay.dxCm);
    const ix0 = Math.ceil((lay.cavLeftCm + 1.5) / lay.dxCm);
    const ix1 = Math.floor((lay.cavRightCm - 1.5) / lay.dxCm);
    const profile = new Float32Array(ix1 - ix0 + 1);
    for (let i = ix0; i <= ix1; i++) {
      profile[i - ix0] =
        (energy[(cy - 1) * n + i] + energy[cy * n + i] + energy[(cy + 1) * n + i]) / 3;
    }
    return measureHotSpotSpacing(profile, lay.dxCm, FREQ_HZ);
  };

  const updateReadoutDom = () => {
    const spacing = state.food === 'empty' ? emptySpacing : lastStats.spacing;
    if (spacing && spacing.peaksCm.length >= 2) {
      const cMantissa = (spacing.estimatedC / 1e8).toFixed(2);
      cVal.textContent = `${cMantissa}×10⁸`;
      cPill.hidden = false;
      document.body.dataset.spacingCm = spacing.meanSpacingCm.toFixed(2);
      document.body.dataset.cEst = spacing.estimatedC.toExponential(3);
    } else {
      cPill.hidden = true;
    }

    if (state.food === 'chocolate' || state.food === 'water' || state.food === 'plate') {
      uniVal.textContent = lastStats.peakHeat > 0.02 ? `${Math.round(lastStats.uniformity * 100)}%` : '—';
      tempVal.textContent = `${Math.round(lastStats.peakTempC)}°C`;
      document.body.dataset.uniformity = String(Math.round(lastStats.uniformity * 100));
      document.body.dataset.peakTemp = String(Math.round(lastStats.peakTempC));
    }
  };

  if (q.get('idle') !== '1') scheduleIdle();

  const tick = (nowMs: number) => {
    const dtSec = Math.min(0.1, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    frameCount++;

    // FPS meter
    fpsAccum += dtSec;
    fpsFrames++;
    if (fpsAccum >= 0.5) {
      fpsDisplay = Math.round(fpsFrames / fpsAccum);
      fpsVal.textContent = String(fpsDisplay);
      document.body.dataset.fps = String(fpsDisplay);
      fpsAccum = 0;
      fpsFrames = 0;
    }

    if (!paused) {
      // Smooth turntable and mode-stirrer rotation
      if (state.turntableOn) {
        state.foodAngleRad = (state.foodAngleRad + dtSec * 0.85) % (Math.PI * 2);
        if (frameCount % 3 === 0) materialsDirty = true;
      }
      if (state.stirrerOn) {
        state.stirrerAngleRad = (state.stirrerAngleRad + dtSec * 2.6) % (Math.PI * 2);
        if (frameCount % 2 === 0) materialsDirty = true;
      }
      if (materialsDirty) {
        syncMaterials();
      }

      backend.step(stepsPerFrame);
      document.body.dataset.simt = backend.time.toFixed(1);

      // Non-blocking energy readback every 4 frames for heat accumulation & fork tip sparks
      const readInterval = backend.kind === 'webgl2' ? 6 : 4;
      if (!readBusy && frameCount % readInterval === 0) {
        readBusy = true;
        const heatDt = Math.min(0.35, (nowMs - lastReadMs) / 1000);
        lastReadMs = nowMs;
        backend
          .readEnergy()
          .then((energy) => {
            if (state.food === 'fork') {
              forkTips = measureForkTips(energy, layout, state);
            } else if (state.food === 'empty') {
              emptySpacing = measureEmptySpacing(energy, layout);
            } else {
              lastStats = heatTracker.accumulate(energy, layout, state, heatDt);
            }
            updateReadoutDom();
          })
          .catch(() => {
            /* ignore transient readback errors on resize/unload */
          })
          .finally(() => {
            readBusy = false;
          });
      }
    }

    // Render pure EM field on GPU (showMaterials: false so waves remain visible inside food!)
    const view: RenderView =
      viewMode === 'energy'
        ? { mode: 'energy', gain: 1, showMaterials: false, cmap: 0, lo: -30, hi: -11 }
        : { mode: 'ez', gain: 1, showMaterials: false, cmap: 2, lo: -32, hi: 0.28 };
    backend.render(view);

    // Render cavity walls, turntable, stirrer, translucent food + melt map, sparks, and caliper
    const { w, h } = resizeOverlay();
    renderer.draw(overlayCtx, w, h, {
      layout,
      state,
      heatTracker,
      forkTips,
      spacing: state.food === 'empty' ? emptySpacing : lastStats.spacing,
      viewMode,
      nowSec: nowMs / 1000,
      dragging,
    });

    requestAnimationFrame(tick);
  };

  requestAnimationFrame(tick);
}
