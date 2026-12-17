import './style.css';
import { createGlassPanel } from '../../ui-kit';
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

export async function startMicrowaveDemo(
  root: HTMLElement,
  canvas: HTMLCanvasElement,
): Promise<() => void> {
  const q = new URLSearchParams(location.search);
  const backendKind = await detectBackendKind();
  const gridSize = chooseMicrowaveGrid(location.search, backendKind);
  const layout = makeLayout(gridSize);

  const mwRoot = document.createElement('div');
  mwRoot.className = 'mw-root';

  const stage = document.createElement('div');
  stage.className = 'mw-stage';
  stage.append(canvas);

  const overlay = document.createElement('canvas');
  overlay.id = 'mw-overlay';
  stage.append(overlay);
  mwRoot.append(stage);

  // Caption + compact telemetry strip (auto-hides with demoChrome via .uk-auto-hide)
  const hudTop = document.createElement('div');
  hudTop.className = 'mw-hud-top uk-auto-hide';

  const captionEl = document.createElement('div');
  captionEl.className = 'mw-caption';

  const metricsPanel = createGlassPanel('mw-metrics uk-glass-pill');
  metricsPanel.innerHTML = `
    <span class="mw-pill mw-pill-accent" id="mw-c-pill" hidden>c ≈ <strong id="mw-c-val">3.00×10⁸</strong> m/s</span>
    <span class="mw-pill" id="mw-uni-pill">Uniformity <strong id="mw-uni-val">—</strong></span>
    <span class="mw-pill" id="mw-temp-pill">Peak <strong id="mw-temp-val">22°C</strong></span>
    <span class="mw-pill"><strong id="mw-fps-val">—</strong> fps · <span id="mw-backend-val">${backendKind}</span></span>
  `;

  hudTop.append(captionEl, metricsPanel);
  mwRoot.append(hudTop);

  // Bottom big-control dock using ui-kit glass panel + buttons
  const dock = createGlassPanel('mw-dock uk-auto-hide');
  dock.setAttribute('role', 'toolbar');
  dock.setAttribute('aria-label', 'Microwave controls');

  const foodGroup = document.createElement('div');
  foodGroup.className = 'mw-group';
  const foodButtons = new Map<FoodKind, HTMLButtonElement>();
  for (const kind of FOOD_ORDER) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'uk-btn mw-btn mw-btn-food';
    btn.textContent = FOOD_SPECS[kind].shortLabel;
    btn.dataset.food = kind;
    foodButtons.set(kind, btn);
    foodGroup.append(btn);
  }

  const sep = document.createElement('div');
  sep.className = 'mw-sep';

  const toggleGroup = document.createElement('div');
  toggleGroup.className = 'mw-group';

  const makeBtn = (label: string, extraClass = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `uk-btn mw-btn ${extraClass}`.trim();
    b.textContent = label;
    return b;
  };

  const turntableBtn = makeBtn('Turntable', 'mw-btn-toggle');
  const stirrerBtn = makeBtn('Mode Stirrer', 'mw-btn-toggle');
  const viewBtn = makeBtn('Show Waves', 'mw-btn-toggle');
  const resetBtn = makeBtn('Reset Heat');
  const pauseBtn = makeBtn('Pause');

  toggleGroup.append(turntableBtn, stirrerBtn, viewBtn, resetBtn, pauseBtn);
  dock.append(foodGroup, sep, toggleGroup);
  mwRoot.append(dock);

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
    return () => {
      mwRoot.remove();
    };
  }

  const cPill = metricsPanel.querySelector<HTMLElement>('#mw-c-pill')!;
  const cVal = metricsPanel.querySelector<HTMLElement>('#mw-c-val')!;
  const uniPill = metricsPanel.querySelector<HTMLElement>('#mw-uni-pill')!;
  const uniVal = metricsPanel.querySelector<HTMLElement>('#mw-uni-val')!;
  const tempPill = metricsPanel.querySelector<HTMLElement>('#mw-temp-pill')!;
  const tempVal = metricsPanel.querySelector<HTMLElement>('#mw-temp-val')!;
  const fpsVal = metricsPanel.querySelector<HTMLElement>('#mw-fps-val')!;
  const backendVal = metricsPanel.querySelector<HTMLElement>('#mw-backend-val')!;
  backendVal.textContent = backend.kind;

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
  let disposed = false;
  let rafId = 0;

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

  for (const [kind, btn] of foodButtons) {
    btn.addEventListener('click', () => setFood(kind));
  }

  turntableBtn.addEventListener('click', () => {
    state.turntableOn = !state.turntableOn;
    syncUi();
  });

  stirrerBtn.addEventListener('click', () => {
    state.stirrerOn = !state.stirrerOn;
    syncMaterials();
    syncUi();
  });

  viewBtn.addEventListener('click', () => {
    viewMode = viewMode === 'ez' ? 'energy' : 'ez';
    syncUi();
  });

  resetBtn.addEventListener('click', () => {
    heatTracker.reset();
    lastStats = heatTracker.computeStats(state.food);
  });

  pauseBtn.addEventListener('click', () => {
    paused = !paused;
    syncUi();
  });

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
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  canvas.addEventListener(
    'wheel',
    (ev) => {
      if (state.food === 'empty') return;
      ev.preventDefault();
      state.foodAngleRad += (ev.deltaY + ev.deltaX) * 0.0025;
      materialsDirty = true;
    },
    { passive: false },
  );

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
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
  };
  window.addEventListener('keydown', onKeyDown);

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

  const tick = (nowMs: number) => {
    if (disposed) return;
    const dtSec = Math.min(0.1, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    frameCount++;

    fpsAccum += dtSec;
    fpsFrames++;
    if (fpsAccum >= 0.5) {
      const fpsDisplay = Math.round(fpsFrames / fpsAccum);
      fpsVal.textContent = String(fpsDisplay);
      document.body.dataset.fps = String(fpsDisplay);
      fpsAccum = 0;
      fpsFrames = 0;
    }

    if (!paused) {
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

      const readInterval = backend.kind === 'webgl2' ? 6 : 4;
      if (!readBusy && frameCount % readInterval === 0) {
        readBusy = true;
        const heatDt = Math.min(0.35, (nowMs - lastReadMs) / 1000);
        lastReadMs = nowMs;
        backend
          .readEnergy()
          .then((energy) => {
            if (disposed) return;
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

    const view: RenderView =
      viewMode === 'energy'
        ? { mode: 'energy', gain: 1, showMaterials: false, cmap: 0, lo: -30, hi: -11 }
        : { mode: 'ez', gain: 1, showMaterials: false, cmap: 2, lo: -32, hi: 0.28 };
    backend.render(view);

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

    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);

  return () => {
    disposed = true;
    cancelAnimationFrame(rafId);
    window.removeEventListener('keydown', onKeyDown);
    backend.dispose();
    mwRoot.remove();
  };
}
