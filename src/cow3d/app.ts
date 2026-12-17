import './style.css';
import { WebGl2CowFallback, type RadarTargetId } from './fallback';
import { PRECOMPUTED_150MHZ_RCS, type RcsTargetSummary } from './rcs';
import { ThreeCowRenderer } from './threeRenderer';
import type { CameraState, SliceState } from './webgpuSim';

export interface CowCaptureHandle {
  backend: string;
  grid: [number, number, number];
  cowTriangles: number;
  stepAndRender: (steps: number) => Promise<void>;
  setCamera: (yaw: number, pitch: number, dist?: number) => void;
  setSlice: (axis: 0 | 1 | 2, pos: number, showSlice?: boolean, showArrows?: boolean) => void;
  setTarget: (target: RadarTargetId) => void;
  setYawDeg: (deg: number) => void;
  setFieldBlend: (blend: number) => void;
  reset: () => void;
}

declare global {
  interface Window {
    __cow3d?: CowCaptureHandle;
  }
}

function interpolateRcs(summary: RcsTargetSummary, deg: number): number {
  const a = ((deg % 360) + 360) % 360;
  const fold = a > 180 ? 360 - a : a;
  const pts = summary.points;
  for (let i = 0; i < pts.length - 1; i++) {
    if (fold >= pts[i].angleDeg && fold <= pts[i + 1].angleDeg) {
      const t = (fold - pts[i].angleDeg) / Math.max(1e-6, pts[i + 1].angleDeg - pts[i].angleDeg);
      return pts[i].rcsM2 * (1 - t) + pts[i + 1].rcsM2 * t;
    }
  }
  return pts[0].rcsM2;
}

function buildRcsPlotSvg(activeTarget: RadarTargetId, activeDeg: number): string {
  const w = 236;
  const h = 88;
  const padL = 28;
  const padR = 8;
  const padT = 10;
  const padB = 20;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const mapX = (deg: number) => padL + (Math.min(180, Math.max(0, deg)) / 180) * plotW;
  const minLog = 0.0;
  const maxLog = Math.log10(120);
  const mapY = (m2: number) => {
    const lv = Math.max(minLog, Math.min(maxLog, Math.log10(Math.max(1, m2))));
    return padT + plotH * (1 - (lv - minLog) / (maxLog - minLog));
  };

  const toPath = (s: RcsTargetSummary) =>
    s.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${mapX(p.angleDeg).toFixed(1)},${mapY(p.rcsM2).toFixed(1)}`).join(' ');

  const cowPath = toPath(PRECOMPUTED_150MHZ_RCS.cow);
  const jetPath = toPath(PRECOMPUTED_150MHZ_RCS.jet);

  const fold = ((activeDeg % 360) + 360) % 360;
  const curAngle = fold > 180 ? 360 - fold : fold;
  const cx = mapX(curAngle);
  const cowY = mapY(interpolateRcs(PRECOMPUTED_150MHZ_RCS.cow, curAngle));
  const jetY = mapY(interpolateRcs(PRECOMPUTED_150MHZ_RCS.jet, curAngle));

  return `
    <svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" style="display:block;overflow:visible">
      <line x1="${padL}" y1="${mapY(1)}" x2="${w - padR}" y2="${mapY(1)}" stroke="#e2e8f0" stroke-width="1"/>
      <line x1="${padL}" y1="${mapY(10)}" x2="${w - padR}" y2="${mapY(10)}" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="2 2"/>
      <line x1="${padL}" y1="${mapY(100)}" x2="${w - padR}" y2="${mapY(100)}" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="2 2"/>
      <text x="${padL - 4}" y="${mapY(1) + 3}" text-anchor="end" font-size="8.5" fill="#64748b">1</text>
      <text x="${padL - 4}" y="${mapY(10) + 3}" text-anchor="end" font-size="8.5" fill="#64748b">10</text>
      <text x="${padL - 4}" y="${mapY(100) + 3}" text-anchor="end" font-size="8.5" fill="#64748b">100</text>
      <text x="${padL}" y="${h - 4}" text-anchor="start" font-size="8.5" fill="#64748b">0° Nose</text>
      <text x="${mapX(90)}" y="${h - 4}" text-anchor="middle" font-size="8.5" fill="#64748b">90° Flank</text>
      <text x="${w - padR}" y="${h - 4}" text-anchor="end" font-size="8.5" fill="#64748b">180° Tail</text>

      <line x1="${cx.toFixed(1)}" y1="${padT}" x2="${cx.toFixed(1)}" y2="${padT + plotH}" stroke="#94a3b8" stroke-width="1" stroke-dasharray="2 2"/>

      <path d="${jetPath}" fill="none" stroke="#e11d48" stroke-width="${activeTarget === 'jet' ? 2.6 : 1.7}" opacity="${activeTarget === 'jet' ? 1 : 0.65}"/>
      <path d="${cowPath}" fill="none" stroke="#0284c7" stroke-width="${activeTarget === 'cow' ? 2.6 : 1.7}" opacity="${activeTarget === 'cow' ? 1 : 0.65}"/>

      <circle cx="${cx.toFixed(1)}" cy="${jetY.toFixed(1)}" r="${activeTarget === 'jet' ? 4 : 2.8}" fill="#e11d48" stroke="#fff" stroke-width="1.2"/>
      <circle cx="${cx.toFixed(1)}" cy="${cowY.toFixed(1)}" r="${activeTarget === 'cow' ? 4 : 2.8}" fill="#0284c7" stroke="#fff" stroke-width="1.2"/>
    </svg>
  `;
}

export async function startCowApp(root: HTMLElement): Promise<void> {
  root.innerHTML = '';
  const container = document.createElement('div');
  container.className = 'cow-root';

  const canvas = document.createElement('canvas');
  canvas.className = 'cow-canvas';
  container.append(canvas);

  const params = new URLSearchParams(location.search);
  const captureMode = params.get('capture') === '1';
  const cleanMode = params.get('clean') === '1' || captureMode;
  const initialTarget: RadarTargetId = params.get('target') === 'jet' ? 'jet' : 'cow';

  const header = document.createElement('div');
  header.className = 'cow-header';
  header.innerHTML = `
    <h1 class="cow-title">How Electromagnetic Is a Cow?</h1>
    <p class="cow-subtitle">Same 150 MHz VHF 3D FDTD solver (λ = 2.00 m) · At 150 MHz, size matters more than shape.</p>
    <div class="cow-rcs" id="cow-rcs">150 MHz VHF · Cow: 3.8 m² avg (3.0 m² head-on) vs Stealth Jet: 56.6 m² avg (15× smaller)</div>
    <div class="cow-sub-note">Holstein cow: Grab3D (CC0, 86.7k tris, εr=46, σ=0.56 S/m) · Generic 16 m PEC stealth shape (not real F-22 data)</div>
    ${cleanMode ? '' : `
    <div style="margin-top:8px;display:flex;gap:12px;pointer-events:auto">
      <a class="cow-back" style="margin-top:0" href="?demo=stealth">2D Field View</a>
      <a class="cow-back" style="margin-top:0" href="?mode=grapes">Microwave Grapes</a>
      <a class="cow-back" style="margin-top:0" href="?mode=cow5g">Cow Blocks 5G</a>
      <a class="cow-back" style="margin-top:0" href="./">← 2D Sandbox</a>
    </div>`}
  `;
  container.append(header);

  // Collapsible controls toggle button (hidden in ?clean=1 recording mode so nothing ever covers the cow)
  const panelToggle = document.createElement('button');
  panelToggle.className = 'cow-btn';
  panelToggle.textContent = 'Controls';
  panelToggle.style.cssText =
    'position:absolute;top:18px;right:18px;z-index:20;display:' + (cleanMode ? 'none' : 'block');
  container.append(panelToggle);

  const panel = document.createElement('div');
  panel.className = 'cow-panel';
  panel.style.top = '56px';
  if (cleanMode) panel.style.display = 'none';
  panel.innerHTML = `
    <div class="cow-section">
      <div class="cow-label"><span>Target (Same 150 MHz Solver)</span></div>
      <div class="cow-pills" id="cow-target-pills">
        <button class="cow-pill ${initialTarget === 'cow' ? 'active' : ''}" data-target="cow">Cow (2.6 m)</button>
        <button class="cow-pill ${initialTarget === 'jet' ? 'active' : ''}" data-target="jet">Stealth Jet (16 m)</button>
      </div>
    </div>
    <div class="cow-section">
      <div class="cow-label"><span>Photoreal ↔ Meme Field</span><span id="cow-blend-val">58%</span></div>
      <div class="cow-pills" id="cow-blend-pills">
        <button class="cow-pill" data-blend="0">Photoreal</button>
        <button class="cow-pill active" data-blend="0.58">Hero</button>
        <button class="cow-pill" data-blend="1">Meme</button>
      </div>
      <input class="cow-slider" id="cow-blend-slider" type="range" min="0" max="100" value="58" />
    </div>
    <div class="cow-section">
      <div class="cow-label"><span>150 MHz RCS vs Angle (m², log)</span><span id="cow-angle-val">0°</span></div>
      <div id="cow-rcs-plot"></div>
      <div style="display:flex;justify-content:space-between;font-size:10px;font-weight:700;margin-top:2px">
        <span style="color:#0284c7">● Cow: 2.6–7.3 m²</span>
        <span style="color:#e11d48">● Generic Jet: 28–93 m²</span>
      </div>
    </div>
    <div class="cow-section">
      <div class="cow-label"><span>|E| Surface Field (Jet)</span><span>Peak</span></div>
      <div class="cow-colorbar"></div>
    </div>
    <div class="cow-btn-row">
      <button class="cow-btn primary" id="cow-play">Pause</button>
      <button class="cow-btn" id="cow-sweep">Sweep 180°</button>
    </div>
    <label class="cow-toggle-row">
      <span>Vector Arrows (E / Flow)</span>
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
      <input class="cow-slider" id="cow-slice-slider" type="range" min="10" max="90" value="50" />
    </div>
    <div class="cow-stats">
      <span id="cow-grid-stat">--</span>
      <span id="cow-fps-stat">-- FPS</span>
    </div>
  `;
  container.append(panel);

  let panelOpen = !cleanMode;
  panelToggle.addEventListener('click', () => {
    panelOpen = !panelOpen;
    panel.style.display = panelOpen ? 'flex' : 'none';
    panelToggle.textContent = panelOpen ? 'Hide Controls' : 'Controls';
  });
  panelToggle.textContent = panelOpen ? 'Hide Controls' : 'Controls';

  if (!cleanMode) {
    const hint = document.createElement('div');
    hint.className = 'cow-hint';
    hint.textContent = 'Drag to orbit · Scroll to zoom · Slide Photoreal ↔ Meme Field · ?clean=1 hides UI for recording';
    container.append(hint);
  }

  root.append(container);

  const resize = () => {
    const dpr = captureMode ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(2, Math.floor(container.clientWidth * dpr));
    canvas.height = Math.max(2, Math.floor(container.clientHeight * dpr));
  };
  resize();
  window.addEventListener('resize', resize);

  const highRes = captureMode || params.get('highres') === '1';
  let threeSim: ThreeCowRenderer | null = null;
  let glFallback: WebGl2CowFallback | null = null;

  try {
    threeSim = await ThreeCowRenderer.create(canvas, { highRes });
    if (initialTarget === 'jet') threeSim.setTarget('jet', 0);
  } catch (err) {
    console.warn('Three.js PBR cow renderer failed, using WebGL2 fallback:', err);
    glFallback = new WebGl2CowFallback(canvas, { highRes });
    if (initialTarget === 'jet') glFallback.setTarget('jet', 0);
  }

  const playBtn = panel.querySelector<HTMLButtonElement>('#cow-play')!;
  const sweepBtn = panel.querySelector<HTMLButtonElement>('#cow-sweep')!;
  const arrowsCheck = panel.querySelector<HTMLInputElement>('#cow-arrows')!;
  const sliceCheck = panel.querySelector<HTMLInputElement>('#cow-slice-toggle')!;
  const sliceVal = panel.querySelector<HTMLElement>('#cow-slice-val')!;
  const sliceSlider = panel.querySelector<HTMLInputElement>('#cow-slice-slider')!;
  const blendSlider = panel.querySelector<HTMLInputElement>('#cow-blend-slider')!;
  const blendVal = panel.querySelector<HTMLElement>('#cow-blend-val')!;
  const blendPills = Array.from(panel.querySelectorAll<HTMLButtonElement>('#cow-blend-pills .cow-pill'));
  const gridStat = panel.querySelector<HTMLElement>('#cow-grid-stat')!;
  const fpsStat = panel.querySelector<HTMLElement>('#cow-fps-stat')!;
  const rcsEl = header.querySelector<HTMLElement>('#cow-rcs')!;
  const rcsPlotEl = panel.querySelector<HTMLElement>('#cow-rcs-plot')!;
  const angleValEl = panel.querySelector<HTMLElement>('#cow-angle-val')!;
  const targetPills = Array.from(panel.querySelectorAll<HTMLButtonElement>('#cow-target-pills .cow-pill'));

  let activeTarget: RadarTargetId = initialTarget;
  let aspectDeg = 0;

  // Classic ANSYS CFD cow meme front-left three-quarter view
  const camera: CameraState = {
    yaw: -0.58,
    pitch: 0.30,
    distance: 4.55,
    target: [0.02, 0.68, 0],
  };

  const slice: SliceState = {
    axis: 2,
    pos: 0.5,
    showSlice: false,
    showArrows: true,
  };

  let playing = true;
  let sweeping = false;
  let sweepT = 0;

  const updateHud = () => {
    const cowAt = interpolateRcs(PRECOMPUTED_150MHZ_RCS.cow, aspectDeg);
    const jetAt = interpolateRcs(PRECOMPUTED_150MHZ_RCS.jet, aspectDeg);
    const ratio = jetAt / Math.max(0.1, cowAt);
    rcsEl.textContent =
      `150 MHz VHF (${Math.round(aspectDeg)}°) · Cow: ${cowAt.toFixed(1)} m² (3.8 m² avg) vs Stealth Jet: ${jetAt.toFixed(1)} m² (56.6 m² avg · ${ratio.toFixed(1)}× smaller)`;
    angleValEl.textContent = `${Math.round(aspectDeg)}°`;
    rcsPlotEl.innerHTML = buildRcsPlotSvg(activeTarget, aspectDeg);

    const st = threeSim ? threeSim.stats() : glFallback!.stats();
    gridStat.textContent = `${st.gridLabel} · ${threeSim ? 'Three.js PBR' : 'WebGL2'}`;
  };

  const applyBlend = (b: number) => {
    const clamped = Math.max(0, Math.min(1, b));
    if (threeSim) threeSim.setFieldBlend(clamped);
    blendSlider.value = String(Math.round(clamped * 100));
    blendVal.textContent = `${Math.round(clamped * 100)}%`;
    blendPills.forEach((p) => {
      const targetB = Number(p.dataset.blend);
      p.classList.toggle('active', Math.abs(targetB - clamped) < 0.08);
    });
  };

  const applyTarget = (t: RadarTargetId) => {
    activeTarget = t;
    targetPills.forEach((b) => b.classList.toggle('active', b.dataset.target === t));
    if (threeSim) threeSim.setTarget(t, aspectDeg);
    if (glFallback) glFallback.setTarget(t, aspectDeg);
    camera.target = t === 'jet' ? [0.05, 0.72, 0] : [0.02, 0.68, 0];
    updateHud();
  };

  targetPills.forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTarget(btn.dataset.target === 'jet' ? 'jet' : 'cow');
    });
  });

  blendPills.forEach((btn) => {
    btn.addEventListener('click', () => {
      applyBlend(Number(btn.dataset.blend));
    });
  });

  blendSlider.addEventListener('input', () => {
    applyBlend(Number(blendSlider.value) / 100);
  });

  playBtn.addEventListener('click', () => {
    playing = !playing;
    playBtn.textContent = playing ? 'Pause' : 'Play';
    playBtn.classList.toggle('primary', playing);
  });

  sweepBtn.addEventListener('click', () => {
    sweeping = !sweeping;
    sweepBtn.classList.toggle('primary', sweeping);
    sweepBtn.textContent = sweeping ? 'Stop Sweep' : 'Sweep 180°';
  });

  arrowsCheck.addEventListener('change', () => {
    slice.showArrows = arrowsCheck.checked;
  });

  sliceCheck.addEventListener('change', () => {
    slice.showSlice = sliceCheck.checked;
  });

  sliceSlider.addEventListener('input', () => {
    slice.pos = Number(sliceSlider.value) / 100;
    sliceVal.textContent = `${sliceSlider.value}%`;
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
    const dxP = e.clientX - lastX;
    const dyP = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    camera.yaw -= dxP * 0.008;
    camera.pitch = Math.max(0.02, Math.min(1.15, camera.pitch + dyP * 0.006));
  });
  canvas.addEventListener('pointerup', () => {
    dragging = false;
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      camera.distance = Math.max(2.2, Math.min(7.5, camera.distance + e.deltaY * 0.003));
    },
    { passive: false },
  );

  // Warm up FDTD so the surface field is vivid on load
  if (!captureMode) {
    if (threeSim) threeSim.step(80);
    if (glFallback) glFallback.step(80);
  }
  updateHud();

  const renderOnce = () => {
    const opts = {
      slicePos: slice.pos,
      showSlice: slice.showSlice,
      showVectors: slice.showArrows,
    };
    if (threeSim) threeSim.render(camera, opts);
    else if (glFallback) glFallback.render(camera, opts);
  };

  window.__cow3d = {
    backend: threeSim ? 'three-pbr' : 'webgl2-fallback',
    grid: threeSim
      ? [threeSim.fdtd.spec.nx, threeSim.fdtd.spec.ny, threeSim.fdtd.spec.nz]
      : [glFallback!.fdtd.spec.nx, glFallback!.fdtd.spec.ny, glFallback!.fdtd.spec.nz],
    cowTriangles: threeSim ? threeSim.getCowTriangleCount() : 0,
    stepAndRender: async (steps: number) => {
      if (steps > 0) {
        if (threeSim) threeSim.step(steps);
        if (glFallback) glFallback.step(steps);
      }
      renderOnce();
      updateHud();
    },
    setCamera: (yaw: number, pitch: number, dist?: number) => {
      camera.yaw = yaw;
      camera.pitch = pitch;
      if (dist !== undefined) camera.distance = dist;
      renderOnce();
    },
    setSlice: (axis: 0 | 1 | 2, pos: number, showSlice = true, showArrows = true) => {
      slice.axis = axis;
      slice.pos = pos;
      slice.showSlice = showSlice;
      slice.showArrows = showArrows;
      sliceCheck.checked = showSlice;
      arrowsCheck.checked = showArrows;
      sliceSlider.value = String(Math.round(pos * 100));
      sliceVal.textContent = `${Math.round(pos * 100)}%`;
      renderOnce();
    },
    setTarget: (t: RadarTargetId) => {
      applyTarget(t);
      renderOnce();
    },
    setYawDeg: (deg: number) => {
      aspectDeg = ((deg % 360) + 360) % 360;
      if (threeSim) threeSim.setYawDeg(aspectDeg);
      if (glFallback) glFallback.setYawDeg(aspectDeg);
      updateHud();
      renderOnce();
    },
    setFieldBlend: (blend: number) => {
      applyBlend(blend);
      renderOnce();
    },
    reset: () => {
      if (threeSim) threeSim.reset();
      if (glFallback) glFallback.reset();
    },
  };

  document.body.dataset.ready = '1';
  document.body.dataset.cowBackend = threeSim ? 'three-pbr' : 'webgl2-fallback';

  if (captureMode) {
    renderOnce();
    return;
  }

  let frames = 0;
  let lastFpsT = performance.now();
  const tick = (now: number) => {
    if (playing) {
      if (threeSim) threeSim.step(2);
      else if (glFallback) glFallback.step(2);
    }
    if (sweeping) {
      sweepT += 0.012;
      aspectDeg = (Math.sin(sweepT) * 0.5 + 0.5) * 180;
      camera.yaw = -0.58 + (aspectDeg * Math.PI) / 180;
      if (threeSim) threeSim.setYawDeg(aspectDeg);
      if (glFallback) glFallback.setYawDeg(aspectDeg);
      updateHud();
    }
    renderOnce();

    frames++;
    if (now - lastFpsT >= 500) {
      fpsStat.textContent = `${Math.round((frames * 1000) / (now - lastFpsT))} FPS`;
      frames = 0;
      lastFpsT = now;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
