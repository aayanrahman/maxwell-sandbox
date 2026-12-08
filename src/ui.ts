import type { CmapName } from './colormap';
import { decodeScene, normalizeTiming } from './codec';
import { BeamDemoController } from './demos/beam/controller';
import { buildBeamScene } from './demos/beam/math';
import { DEMO_GAIN, applyDemoTime, startDemo, type DemoHost } from './demo';
import { LectureController } from './lecture/controller';
import { encodeShareUrl } from './lecture/urlState';
import { examplePlan } from './examplePlan';
import {
  cellToMetre,
  metreToCell,
  metresPerPixel,
  parseApartment,
  planBounds,
  sceneFromApartment,
  serializeApartment,
  snapEndpoint,
  snapWallEnd,
  wallEndpoints,
  wallsToShapes,
  type ApartmentDoc,
  type Pt,
} from './plan';
import type { WallMaterial } from './materials';
import { paintOverlay } from './overlay';
import {
  PRESETS,
  materialWord,
  pmlFor,
  presetBlurb,
  presetById,
  presetText,
  presetWifi,
  rasterize,
  slitRects,
  sourcesFromScene,
  wallGeom,
  type Scene,
  type SceneSource,
} from './scene';
import { diskMean, energyExposure, errorMetrics, ezExposure, powerDb } from './metrics';
import {
  SteadyStateTracker,
  isInPlanInterior,
  planMaxDistanceCells,
  samplePlanInteriorDb,
  type SteadyStatus,
} from './steady';
import { CONCRETE, DRYWALL, DEFAULT_GAIN } from './sim/constants';
import { distToSeg } from './sim/cpu';
import { createMaxwellBackend } from './sim/create';
import { WebGPUUnavailableError } from './sim/types';
import type { MaxwellBackend, ViewMode } from './sim/types';

type Tool = 'air' | 'pec' | 'dielectric' | 'drywall' | 'concrete' | 'sine' | 'gaussian' | 'line';

const PAINT: Tool[] = ['air', 'pec', 'dielectric', 'drywall', 'concrete'];
const MAX_HASH = 7000;
/**
 * Local linear-power averaging radius in vacuum wavelengths (~0.305λ is the
 * first zero of J1(4πR/λ), cancelling 1D standing-wave nulls while matching
 * the ~λ/4 handset-aperture disk used for RSSI comparison).
 */
const SPATIAL_AVG_LAMBDA = 0.305;

function wallThickness(material: WallMaterial): number {
  if (material === 'concrete') return 0.2;
  if (material === 'drywall') return 0.1;
  if (material === 'wood') return 0.045;
  if (material === 'glass') return 0.012;
  return 0.6;
}

function letterbox(iw: number, ih: number, cw: number, ch: number) {
  const s = Math.min(cw / Math.max(iw, 1), ch / Math.max(ih, 1));
  const w = iw * s;
  const h = ih * s;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

function fmtDb(v: number): string {
  const r = Math.round(v);
  return String(r).replace('-', '−');
}

function signedDb(v: number): string {
  const r = v.toFixed(1);
  return v >= 0 ? `+${r}` : r.replace('-', '−');
}

function downloadText(name: string, text: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

export interface StartAppOptions {
  /** Override preset when launching from a demo route such as `?demo=beam`. */
  presetOverride?: string;
  /** Called whenever FPS or backend readout updates. */
  onStatus?: (status: string) => void;
  /** Called whenever paused state changes (e.g. via Space or toolbar). */
  onPauseChange?: (paused: boolean) => void;
  /** Called whenever Lecture Mode toggles (e.g. via L or lecture bar). */
  onLectureChange?: (active: boolean) => void;
}

export interface StartAppHandle {
  togglePause: () => boolean;
  isPaused: () => boolean;
  toggleLectureMode: () => boolean;
  isLectureMode: () => boolean;
  copyShareLink: () => Promise<boolean>;
  dispose: () => void;
}

export async function startApp(
  root: HTMLElement,
  canvas: HTMLCanvasElement,
  options: StartAppOptions = {},
): Promise<StartAppHandle | undefined> {
  canvas.setAttribute('aria-label', '2D electromagnetic wave simulation');
  const q = new URLSearchParams(location.search);
  const budget = Number(canvas.dataset.grid) || 512;
  let scene = await initialScene(budget, options.presetOverride);
  normalizeTiming(scene);
  const viewQ = q.get('view');
  if (viewQ === 'energy' || viewQ === 'h' || viewQ === 'poynting' || viewQ === 'ez') scene.params.view = viewQ;
  const steerQ = Number(q.get('steer'));
  if (Number.isFinite(steerQ)) scene.params.steerDeg = Math.max(-75, Math.min(75, steerQ));
  const stepsQ = Number(q.get('steps'));
  if (Number.isFinite(stepsQ) && stepsQ >= 1) scene.params.stepsPerFrame = Math.min(16, Math.round(stepsQ));

  const grid = {
    width: scene.grid.width,
    height: scene.grid.height,
    pml: scene.apartmentFit?.pml ?? pmlFor(Math.min(scene.grid.width, scene.grid.height)),
  };

  let backend: MaxwellBackend;
  try {
    backend = await createMaxwellBackend(canvas, grid);
  } catch (err) {
    if (err instanceof WebGPUUnavailableError) {
      showWebGPUNotice(root, err.message);
      return;
    }
    showWebGPUNotice(root, 'The solver failed to start.', err instanceof Error ? err.message : String(err));
    return;
  }

  const ui = buildChrome(root, scene);
  let tool: Tool = 'pec';
  let paused = false;
  let nextId = 1;
  let stroke: Scene['shapes'][number] | null = null;
  let drag: { index: number; dx: number; dy: number; line: boolean } | null = null;
  let placingLine = false;
  let demoCancelled = false;
  let hashTimer = 0;
  let swapping = false;
  let aptTool: 'wall' | 'router' | 'measure' | 'scale' = 'router';
  let wallMat: WallMaterial = 'drywall';
  let cmapName: CmapName = 'inferno';
  let exposure = { lo: -32, hi: -8, ez: 0.25 };
  let report: { offset: number; rmse: number; mae: number; spearman: number } | null = null;
  let simAtDots: number[] = [];
  let steadyTracker: SteadyStateTracker | null = null;
  let steadyStatus: SteadyStatus | null = null;
  let draftStart: Pt | null = null;
  let draftEnd: Pt | null = null;
  let scalePts: Pt[] = [];
  let underlay: { img: HTMLImageElement; mPerPx: number | null } | null = null;
  let exposureBusy = false;
  let frameN = 0;
  const overlay = document.createElement('canvas');
  overlay.id = 'overlay';
  root.append(overlay);

  const host = {
    grid,
    get demoCancelled() {
      return demoCancelled;
    },
    loadScene(next: Scene) {
      scene = next;
      normalizeTiming(scene);
      applyScene(true);
    },
    drawWall(u: number) {
      const clamped = Math.max(0, Math.min(1, u));
      const wall = wallGeom(grid.width, grid.height);
      const drawn = Math.max(1, Math.round(wall.h * clamped));
      backend.stampRect(wall.x, 0, wall.w, drawn, materialWord('pec'));
      const air = materialWord('air');
      for (const slit of slitRects(grid.width, grid.height)) {
        const top = slit.y;
        const bot = slit.y + slit.h;
        if (bot <= 0 || top >= drawn) continue;
        const y0 = Math.max(0, top);
        const y1 = Math.min(drawn, bot);
        backend.stampRect(slit.x, y0, slit.w, y1 - y0, air);
      }
      if (clamped >= 1 && !scene.shapes.some((s) => s.material === 'pec')) {
        scene.shapes.push({ kind: 'rect', material: 'pec', x: wall.x, y: 0, w: wall.w, h: wall.h });
        for (const slit of slitRects(grid.width, grid.height)) {
          scene.shapes.push({ kind: 'rect', material: 'air', x: slit.x, y: slit.y, w: slit.w, h: slit.h });
        }
      }
    },
    setGain(gain: number) {
      scene.params.gain = gain;
    },
    setPen(nx: number, ny: number, on: boolean) {
      ui.pen.hidden = !on;
      if (!on) return;
      ui.pen.style.left = `${nx * 100}%`;
      ui.pen.style.top = `${ny * 100}%`;
    },
    sealDoor(u: number) {
      const clamped = Math.max(0, Math.min(1, u));
      const w = grid.width;
      const h = grid.height;
      const x = 0.398 * w;
      const ww = Math.max(7, Math.round(0.052 * w));
      const y0 = 0.325 * h;
      const hh = Math.max(1, 0.22 * h * clamped);
      backend.stampRect(x, y0, ww, hh, materialWord('pec'));
      this.setPen((x + ww * 0.5) / w, (y0 + hh) / h, clamped > 0.02 && clamped < 0.992);
    },
    setView(mode: ViewMode) {
      scene.params.view = mode;
      ui.view.textContent = mode === 'energy' ? 'heat' : mode === 'h' ? '|H|' : mode === 'poynting' ? 'S' : 'trace';
      ui.view.setAttribute('aria-pressed', mode !== 'ez' ? 'true' : 'false');
    },
    setSteer(deg: number) {
      scene.params.steerDeg = Math.max(-60, Math.min(60, deg));
      ui.steer.value = String(Math.round(scene.params.steerDeg));
      ui.steerLabel.textContent = `${Math.round(scene.params.steerDeg)}°`;
      backend.setSources(sourcesFromScene(scene));
    },
  };

  const resetSteady = (startTime = 0) => {
    report = null;
    simAtDots = [];
    delete document.body.dataset.offset;
    delete document.body.dataset.rmse;
    delete document.body.dataset.mae;
    delete document.body.dataset.spearman;
    document.body.dataset.steady = '0';
    document.body.dataset.settleProgress = '0';
    if (scene.apartment && scene.apartmentFit) {
      const fit = scene.apartmentFit;
      const maxDist = planMaxDistanceCells(scene.apartment, fit);
      steadyTracker = new SteadyStateTracker(maxDist, fit.cellsPerLambda, startTime);
      steadyStatus = {
        settled: false,
        phase: 'propagating',
        progress: 0,
        deltaDb: Number.NaN,
        arrived: 0,
        total: scene.apartment.measurements.filter((m) => isInPlanInterior(fit, m.x, m.y)).length,
      };
    } else {
      steadyTracker = null;
      steadyStatus = null;
    }
  };

  const applyScene = (reset: boolean) => {
    backend.setMaterials(rasterize(scene));
    backend.setSources(sourcesFromScene(scene));
    if (reset) {
      backend.resetFields();
      resetSteady(0);
    }
    ui.preset.value = PRESETS.some((p) => p.id === scene.params.preset) ? scene.params.preset : 'wifi';
    ui.freq.value = String(scene.params.cellsPerLambda);
    ui.freqLabel.textContent = `${Math.round(scene.params.cellsPerLambda)} / λ`;
    ui.eps.value = String(scene.params.epsR);
    ui.epsLabel.textContent = scene.params.epsR.toFixed(1);
    ui.steer.value = String(Math.round(scene.params.steerDeg));
    ui.steerLabel.textContent = `${Math.round(scene.params.steerDeg)}°`;
    ui.view.textContent =
      scene.params.view === 'energy'
        ? 'heat'
        : scene.params.view === 'h'
          ? '|H|'
          : scene.params.view === 'poynting'
            ? 'S'
            : 'trace';
    ui.view.setAttribute('aria-pressed', scene.params.view !== 'ez' ? 'true' : 'false');
    ui.blurb.textContent = presetBlurb(scene.params.preset);
    ui.sub.textContent =
      scene.params.preset === 'text'
        ? 'type a name. copy the link.'
        : scene.params.preset === 'beam'
          ? 'phased array · move cursor to steer'
          : 'sim against the phone';
    ui.legend.textContent = scene.params.preset === 'text' ? 'the shadow is the name' : scene.params.view === 'energy' ? 'yellow is strong' : 'blue −  red +';
    ui.steerWrap.hidden = scene.params.preset !== 'phased-array';
    const apt = Boolean(scene.apartment);
    ui.apt.hidden = !apt;
    ui.toy.hidden = apt;
    ui.readout.hidden = !apt;
    if (!apt) {
      setTool(tool);
    } else {
      canvas.classList.remove('painting');
      ui.ring.hidden = true;
    }
    refreshReadout();
    markAptControls();
    ui.nameWrap.hidden = scene.params.preset !== 'text';
    if (document.activeElement !== ui.name) ui.name.value = scene.params.text ?? '';
    beamCtrl.syncWithScene(scene);
    lectureCtrl.syncWithScene(scene);
    scheduleHash();
  };

  const scheduleHash = () => {
    window.clearTimeout(hashTimer);
    hashTimer = window.setTimeout(() => {
      scene.params.simTime = backend.time;
      encodeShareUrl(location.href, scene, { lecture: lectureCtrl.isActive() })
        .then(({ href, payload }) => {
          if (payload.length > MAX_HASH) return;
          history.replaceState(null, '', href);
        })
        .catch(() => {});
    }, 280);
  };

  const setTool = (next: Tool) => {
    tool = next;
    for (const btn of ui.tools) {
      btn.setAttribute('aria-pressed', btn.dataset.tool === tool ? 'true' : 'false');
    }
    canvas.classList.toggle('painting', PAINT.includes(tool));
    ui.ring.hidden = !PAINT.includes(tool);
  };

  const brushRadius = (pointerType: string) => {
    const scale = pointerType === 'touch' ? 0.022 : 0.013;
    return Math.max(5, scale * grid.width);
  };

  const cellOf = (e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * grid.width - 0.5,
      y: ((e.clientY - rect.top) / rect.height) * grid.height - 0.5,
    };
  };

  const moveRing = (e: PointerEvent) => {
    if (!PAINT.includes(tool) || e.pointerType === 'touch' || scene.apartment) {
      ui.ring.hidden = true;
      return;
    }
    const r = brushRadius(e.pointerType);
    const px = (r * canvas.clientWidth) / grid.width;
    ui.ring.hidden = false;
    ui.ring.style.width = `${px * 2}px`;
    ui.ring.style.height = `${px * 2}px`;
    ui.ring.style.left = `${e.clientX}px`;
    ui.ring.style.top = `${e.clientY}px`;
  };

  const hitSource = (x: number, y: number) => {
    const reach = Math.max(14, grid.width * 0.02);
    let best = -1;
    let bestD = reach;
    scene.sources.forEach((s, i) => {
      const d =
        s.kind === 'line'
          ? distToSeg(x, y, s.x, s.y, s.x2 ?? s.x, s.y2 ?? s.y)
          : Math.hypot(x - s.x, y - s.y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  };

  const brushSpec = (current: Tool) => {
    if (current === 'drywall') return { material: 'dielectric' as const, epsR: DRYWALL.epsR, sigma: DRYWALL.sigma };
    if (current === 'concrete') return { material: 'dielectric' as const, epsR: CONCRETE.epsR, sigma: CONCRETE.sigma };
    if (current === 'pec') return { material: 'pec' as const, epsR: 1, sigma: 0 };
    if (current === 'dielectric') return { material: 'dielectric' as const, epsR: scene.params.epsR, sigma: 0 };
    return { material: 'air' as const, epsR: 1, sigma: 0 };
  };

  const pushSources = () => {
    backend.setSources(sourcesFromScene(scene));
    scheduleHash();
  };

  const blockGesture = (e: Event) => {
    if (e.cancelable) e.preventDefault();
  };
  canvas.addEventListener('touchmove', blockGesture, { passive: false });
  canvas.addEventListener('gesturestart', blockGesture);
  canvas.addEventListener('gesturechange', blockGesture);

  canvas.addEventListener('pointerleave', () => {
    ui.ring.hidden = true;
  });

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    demoCancelled = true;
    if (beamCtrl.isActive()) return;
    e.preventDefault();
    if (scene.apartment) {
      onAptDown(e);
      return;
    }
    canvas.setPointerCapture(e.pointerId);
    const p = cellOf(e);
    if (PAINT.includes(tool)) {
      const spec = brushSpec(tool);
      const radius = brushRadius(e.pointerType);
      const shape = {
        kind: 'polyline' as const,
        material: spec.material,
        epsR: spec.epsR,
        sigma: spec.sigma,
        x: p.x,
        y: p.y,
        radius,
        points: [[p.x, p.y] as [number, number]],
      };
      scene.shapes.push(shape);
      stroke = shape;
      backend.stampDisk(p.x, p.y, radius, materialWord(spec.material, spec.epsR, spec.sigma));
      moveRing(e);
      return;
    }
    const hit = hitSource(p.x, p.y);
    if (hit >= 0) {
      const s = scene.sources[hit];
      drag = { index: hit, dx: s.x - p.x, dy: s.y - p.y, line: s.kind === 'line' };
      placingLine = false;
      return;
    }
    const id = nextId++;
    if (tool === 'line') {
      const src: SceneSource = {
        id,
        kind: 'line',
        x: p.x,
        y: p.y,
        x2: p.x,
        y2: p.y,
        amplitude: 0.05,
      };
      scene.sources.push(src);
      placingLine = true;
      drag = { index: scene.sources.length - 1, dx: 0, dy: 0, line: true };
    } else if (tool === 'gaussian') {
      const tau = scene.params.cellsPerLambda * 0.45;
      scene.sources.push({
        id,
        kind: 'gaussian',
        x: p.x,
        y: p.y,
        amplitude: 2.4,
        t0: backend.time + 3 * tau,
        tau,
      });
      drag = { index: scene.sources.length - 1, dx: 0, dy: 0, line: false };
    } else {
      scene.sources.push({ id, kind: 'sine', x: p.x, y: p.y, amplitude: 0.55 });
      drag = { index: scene.sources.length - 1, dx: 0, dy: 0, line: false };
    }
    if (scene.sources.length > 32) {
      scene.sources.splice(0, scene.sources.length - 32);
      toast(ui, '32 sources max — oldest removed');
    }
    pushSources();
  });

  canvas.addEventListener('pointermove', (e) => {
    moveRing(e);
    if (draftStart && scene.apartmentFit) {
      const m = eventMetre(e);
      if (m) {
        draftEnd = snapWallEnd(draftStart, m, wallEndpoints(scene.apartment?.walls ?? []), 0.18);
        drawOverlay();
      }
      return;
    }
    if (!canvas.hasPointerCapture(e.pointerId)) return;
    const events = e.getCoalescedEvents?.() ?? [e];
    if (stroke) {
      const radius = stroke.radius ?? brushRadius(e.pointerType);
      const word = materialWord(stroke.material, stroke.epsR, stroke.sigma);
      const pts = stroke.points ?? [];
      const stepDist = Math.max(1, radius * 0.45);
      for (const ev of events) {
        const pt = cellOf(ev);
        const prev = pts[pts.length - 1];
        const dist = prev ? Math.hypot(pt.x - prev[0], pt.y - prev[1]) : Infinity;
        if (dist <= radius * 0.35) continue;
        if (prev) {
          const steps = Math.max(1, Math.ceil(dist / stepDist));
          for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            backend.stampDisk(prev[0] + (pt.x - prev[0]) * t, prev[1] + (pt.y - prev[1]) * t, radius, word);
          }
        } else {
          backend.stampDisk(pt.x, pt.y, radius, word);
        }
        if (pts.length < 8000) pts.push([pt.x, pt.y]);
      }
      return;
    }
    const last = events[events.length - 1] ?? e;
    const p = cellOf(last);
    if (!drag) return;
    const src = scene.sources[drag.index];
    if (!src) return;
    if (placingLine && src.kind === 'line') {
      src.x2 = p.x;
      src.y2 = p.y;
    } else if (src.kind === 'line') {
      const dx = p.x + drag.dx - src.x;
      const dy = p.y + drag.dy - src.y;
      src.x += dx;
      src.y += dy;
      src.x2 = (src.x2 ?? src.x) + dx;
      src.y2 = (src.y2 ?? src.y) + dy;
    } else {
      src.x = p.x + drag.dx;
      src.y = p.y + drag.dy;
    }
    pushSources();
  });

  const endPointer = (e: PointerEvent) => {
    if (draftStart && draftEnd && scene.apartment) {
      const len = Math.hypot(draftEnd.x - draftStart.x, draftEnd.y - draftStart.y);
      if (len > 0.05) {
        scene.apartment.walls.push({
          x1: draftStart.x,
          y1: draftStart.y,
          x2: draftEnd.x,
          y2: draftEnd.y,
          material: wallMat,
          thicknessM: wallThickness(wallMat),
        });
        syncApartment(false);
      }
      draftStart = null;
      draftEnd = null;
      drawOverlay();
    }
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    if (stroke) scheduleHash();
    stroke = null;
    drag = null;
    placingLine = false;
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  for (const btn of ui.tools) {
    btn.addEventListener('click', () => setTool(btn.dataset.tool as Tool));
  }
  if (!scene.apartment) setTool('sine');

  ui.preset.addEventListener('change', () => {
    demoCancelled = true;
    const id = ui.preset.value;
    underlay = null;
    if (id === 'wifi') {
      void remount(sceneFromApartment(structuredClone(examplePlan), budget));
      return;
    }
    const next = id === 'text' ? presetText(budget, budget, ui.name.value) : presetById(id, budget, budget);
    void remount(next);
  });

  let textTimer = 0;
  const commitText = () => {
    const typed = ui.name.value;
    const next = presetText(grid.width, grid.height, typed, true);
    const sanitized = next.params.text ?? '';
    const same = scene.params.preset === 'text' && sanitized === (scene.params.text ?? '');
    if (ui.name.value !== sanitized) {
      const pos = ui.name.selectionStart ?? sanitized.length;
      ui.name.value = sanitized;
      if (document.activeElement === ui.name) ui.name.setSelectionRange(Math.min(pos, sanitized.length), Math.min(pos, sanitized.length));
    }
    if (same) return;
    if (typed.length > sanitized.length + 1) toast(ui, 'trimmed to fit');
    if (scene.params.preset === 'text') {
      next.params.cellsPerLambda = scene.params.cellsPerLambda;
      next.params.epsR = scene.params.epsR;
      next.params.stepsPerFrame = scene.params.stepsPerFrame;
      next.params.view = scene.params.view;
      next.params.gain = scene.params.gain;
      next.params.steerDeg = scene.params.steerDeg;
    }
    scene = next;
    applyScene(true);
  };
  ui.name.addEventListener('input', () => {
    window.clearTimeout(textTimer);
    textTimer = window.setTimeout(commitText, 160);
  });
  ui.name.addEventListener('change', commitText);
  ui.name.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    window.clearTimeout(textTimer);
    commitText();
    ui.name.blur();
  });

  ui.freq.addEventListener('input', () => {
    scene.params.cellsPerLambda = Number(ui.freq.value);
    ui.freqLabel.textContent = `${Math.round(scene.params.cellsPerLambda)} / λ`;
    pushSources();
  });
  ui.eps.addEventListener('input', () => {
    scene.params.epsR = Number(ui.eps.value);
    ui.epsLabel.textContent = scene.params.epsR.toFixed(1);
    scheduleHash();
  });
  ui.steer.addEventListener('input', () => {
    host.setSteer(Number(ui.steer.value));
    scheduleHash();
  });

  ui.view.addEventListener('click', () => {
    host.setView(scene.params.view === 'energy' ? 'ez' : 'energy');
    scheduleHash();
  });
  const setPausedState = (next: boolean) => {
    paused = next;
    ui.pause.textContent = paused ? 'play' : 'pause';
    ui.pause.setAttribute('aria-pressed', paused ? 'true' : 'false');
    options.onPauseChange?.(paused);
  };
  ui.pause.addEventListener('click', () => {
    setPausedState(!paused);
  });
  let reverse = false;
  ui.rewind.hidden = typeof backend.stepBackward !== 'function';
  ui.rewind.addEventListener('click', () => {
    if (!backend.stepBackward) return;
    reverse = !reverse;
    ui.rewind.textContent = reverse ? 'forward' : 'rewind';
    ui.rewind.setAttribute('aria-pressed', reverse ? 'true' : 'false');
    toast(ui, reverse ? 'rewind. lossless only' : 'forward');
  });
  ui.clear.addEventListener('click', () => {
    backend.resetFields();
    resetSteady(0);
    refreshReadout();
    drawOverlay();
    for (const src of scene.sources) {
      if (src.kind === 'gaussian') {
        const tau = src.tau ?? scene.params.cellsPerLambda * 0.45;
        src.t0 = 3 * tau;
      }
    }
    pushSources();
    toast(ui, 'Fields cleared');
  });
  ui.planFile.addEventListener('change', () => {
    const file = ui.planFile.files?.[0];
    ui.planFile.value = '';
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      underlay = { img, mPerPx: null };
      scalePts = [];
      aptTool = 'scale';
      if (!scene.apartment) {
        scene.apartment = {
          version: 1,
          frequencyGhz: 2.4,
          router: { x: 0, y: 0 },
          walls: [],
          measurements: [],
        };
      }
      ui.apt.hidden = false;
      ui.toy.hidden = true;
      markAptControls();
      drawOverlay();
      toast(ui, 'two points, then the distance in metres');
    };
    img.onerror = () => toast(ui, 'image failed');
    img.src = url;
  });
  ui.jsonFile.addEventListener('change', () => {
    const file = ui.jsonFile.files?.[0];
    ui.jsonFile.value = '';
    if (!file) return;
    file
      .text()
      .then((text) => {
        const doc = parseApartment(JSON.parse(text));
        underlay = null;
        return remount(sceneFromApartment(doc, budget));
      })
      .then(() => toast(ui, 'plan loaded'))
      .catch(() => toast(ui, 'json failed'));
  });
  ui.saveJson.addEventListener('click', () => {
    if (!scene.apartment) {
      toast(ui, 'no plan');
      return;
    }
    downloadText('apartment.json', serializeApartment(scene.apartment), 'application/json');
  });
  ui.exportPng.addEventListener('click', () => {
    void exportPng();
  });
  for (const b of ui.mats) {
    b.addEventListener('click', () => {
      wallMat = (b.dataset.mat as WallMaterial) ?? 'drywall';
      aptTool = 'wall';
      markAptControls();
    });
  }
  for (const b of ui.aptTools) {
    b.addEventListener('click', () => {
      aptTool = (b.dataset.apt as typeof aptTool) ?? 'wall';
      scalePts = [];
      draftStart = null;
      markAptControls();
    });
  }
  for (const b of ui.bands) {
    b.addEventListener('click', () => {
      if (!scene.apartment) return;
      const ghz = Number(b.dataset.band);
      if (ghz !== 2.4 && ghz !== 5) return;
      if (ghz === scene.apartment.frequencyGhz) return;
      scene.apartment.frequencyGhz = ghz;
      void remount(sceneFromApartment(scene.apartment, budget, activeBounds()));
    });
  }
  for (const b of ui.cmaps) {
    b.addEventListener('click', () => {
      cmapName = b.dataset.cmap === 'turbo' ? 'turbo' : 'inferno';
      markAptControls();
      paint();
    });
  }
  const copyShareLink = () => {
    scene.params.simTime = backend.time;
    const pending = encodeShareUrl(location.href, scene, { lecture: lectureCtrl.isActive() }).then(({ href, payload }) => {
      if (payload.length > MAX_HASH) {
        if (scene.apartment) downloadText('apartment.json', serializeApartment(scene.apartment), 'application/json');
        toast(ui, 'too big for a link. json downloaded.');
        return location.href;
      }
      history.replaceState(null, '', href);
      return href;
    });
    // ClipboardItem takes the promise so iOS still counts this click as the
    // user gesture after deflate finishes. execCommand covers older WebViews.
    return copyPending(pending);
  };
  ui.copy.addEventListener('click', () => {
    void copyShareLink().then((ok) => {
      toast(ui, ok ? 'Link copied' : 'Link is in the address bar');
    });
  });
  ui.lecture.addEventListener('click', () => lectureCtrl.toggle());

  const onWindowKeyDown = (e: KeyboardEvent) => {
    if (e.code === 'Space' && e.target === document.body) {
      e.preventDefault();
      setPausedState(!paused);
    }
  };
  window.addEventListener('keydown', onWindowKeyDown);
  const layoutCanvas = () => {
    const bar = lectureCtrl.isActive() ? 0 : ui.toolbar.getBoundingClientRect().height || 0;
    document.documentElement.style.setProperty('--bar-h', `${Math.ceil(bar)}px`);
    const availW = window.innerWidth;
    const availH = Math.max(80, window.innerHeight - bar);
    const aspect = grid.width / grid.height;
    let w = availW;
    let h = w / aspect;
    if (h > availH) {
      h = availH;
      w = h * aspect;
    }
    const left = (availW - w) / 2;
    const top = (availH - h) / 2;
    for (const el of [canvas, overlay]) {
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.width = `${w}px`;
      el.style.height = `${h}px`;
    }
    backend.resize();
    drawOverlay();
  };
  window.addEventListener('resize', layoutCanvas);
  const vv = window.visualViewport;
  if (vv) {
    const liftToolbar = () => {
      const overlap = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      ui.toolbar.style.transform = overlap > 0 ? `translateY(-${Math.round(overlap)}px)` : '';
    };
    vv.addEventListener('resize', liftToolbar);
    vv.addEventListener('scroll', liftToolbar);
    ui.name.addEventListener('focus', () => window.setTimeout(liftToolbar, 60));
    ui.name.addEventListener('blur', () => window.setTimeout(liftToolbar, 60));
  }

  const gridLabel = () => `${grid.width}×${grid.height} ${backend.kind}`;

  const markAptControls = () => {
    for (const b of ui.mats) b.setAttribute('aria-pressed', b.dataset.mat === wallMat ? 'true' : 'false');
    for (const b of ui.aptTools) b.setAttribute('aria-pressed', b.dataset.apt === aptTool ? 'true' : 'false');
    const ghz = String(scene.apartment?.frequencyGhz ?? 2.4);
    for (const b of ui.bands) b.setAttribute('aria-pressed', b.dataset.band === ghz ? 'true' : 'false');
    for (const b of ui.cmaps) b.setAttribute('aria-pressed', b.dataset.cmap === (cmapName === 'turbo' ? 'turbo' : 'inferno') ? 'true' : 'false');
  };

  const refreshReadout = () => {
    const fit = scene.apartmentFit;
    if (!fit) {
      ui.readoutScale.textContent = '';
      ui.readoutNote.textContent = '';
      ui.readoutErr.textContent = '';
      return;
    }
    ui.readoutScale.textContent = `${fit.cellsPerLambda} cells/λ · ${(fit.metresPerCell * 1000).toFixed(1)} mm/cell · ${scene.apartment?.frequencyGhz ?? ''} GHz`;
    ui.readoutNote.textContent = fit.note ?? '';
    const n = scene.apartment?.measurements.length ?? 0;
    if (steadyStatus && !steadyStatus.settled) {
      const head =
        steadyStatus.phase === 'propagating'
          ? `settling · ${Math.round(steadyStatus.progress * 100)}%`
          : Number.isFinite(steadyStatus.deltaDb)
            ? `settling · Δ ${steadyStatus.deltaDb.toFixed(1)} dB`
            : 'settling · checking';
      ui.readoutErr.textContent = n ? `${head}\n${n} readings · waiting` : head;
      return;
    }
    if (!report || n < 2) {
      ui.readoutErr.textContent = n ? `steady · ${n} reading` : steadyStatus?.settled ? 'steady' : '';
      return;
    }
    const rank = Number.isFinite(report.spearman) ? report.spearman.toFixed(2) : '—';
    ui.readoutErr.textContent = `steady · offset ${signedDb(report.offset)} dB\nrmse ${report.rmse.toFixed(1)} · mae ${report.mae.toFixed(1)}\nrank ${rank}`;
  };

  const activeBounds = () => {
    if (underlay?.mPerPx) {
      return {
        minX: 0,
        minY: 0,
        maxX: underlay.img.naturalWidth * underlay.mPerPx,
        maxY: underlay.img.naturalHeight * underlay.mPerPx,
      };
    }
    return scene.apartment ? planBounds(scene.apartment) : { minX: 0, minY: 0, maxX: 1, maxY: 1 };
  };

  const syncApartment = (reset: boolean, fieldChanged = true) => {
    const doc = scene.apartment;
    const fit = scene.apartmentFit;
    if (!doc || !fit) return;
    scene.shapes = wallsToShapes(doc, fit);
    const cell = metreToCell(fit, doc.router.x, doc.router.y);
    const amp = scene.sources[0]?.amplitude ?? 1.15;
    scene.sources = [{ kind: 'sine', x: cell.x, y: cell.y, amplitude: amp }];
    scene.params.cellsPerLambda = fit.cellsPerLambda;
    backend.setMaterials(rasterize(scene));
    backend.setSources(sourcesFromScene(scene));
    if (reset) {
      backend.resetFields();
      resetSteady(0);
    } else if (fieldChanged) {
      resetSteady(backend.time);
    }
    scheduleHash();
    refreshReadout();
    drawOverlay();
  };

  const remount = async (next: Scene) => {
    swapping = true;
    const pml = next.apartmentFit?.pml ?? pmlFor(Math.min(next.grid.width, next.grid.height));
    if (backend.width !== next.grid.width || backend.height !== next.grid.height || grid.pml !== pml) {
      backend.dispose();
      grid.width = next.grid.width;
      grid.height = next.grid.height;
      grid.pml = pml;
      try {
        backend = await createMaxwellBackend(canvas, grid);
      } catch (err) {
        swapping = false;
        showWebGPUNotice(root, 'The solver failed to start.', err instanceof Error ? err.message : String(err));
        return;
      }
      ui.rewind.hidden = typeof backend.stepBackward !== 'function';
      backendReadout(backend);
    }
    scene = next;
    normalizeTiming(scene);
    applyScene(true);
    swapping = false;
    ui.gridLabel.textContent = gridLabel();
    layoutCanvas();
  };

  const eventMetre = (e: PointerEvent): Pt | null => {
    if (!scene.apartmentFit) return null;
    const cell = cellOf(e);
    return cellToMetre(scene.apartmentFit, cell.x, cell.y);
  };

  const screenOfCell = (p: Pt) => ({
    x: ((p.x + 0.5) / grid.width) * canvas.clientWidth,
    y: ((p.y + 0.5) / grid.height) * canvas.clientHeight,
  });

  const drawOverlay = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || window.innerWidth;
    const h = canvas.clientHeight || window.innerHeight;
    const pw = Math.max(2, Math.floor(w * dpr));
    const ph = Math.max(2, Math.floor(h * dpr));
    if (overlay.width !== pw || overlay.height !== ph) {
      overlay.width = pw;
      overlay.height = ph;
    }
    const ctx = overlay.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const fit = scene.apartmentFit;
    const doc = scene.apartment;
    const lines: { x1: number; y1: number; x2: number; y2: number; color: string }[] = [];
    if (draftStart && draftEnd && fit) {
      const a = screenOfCell(metreToCell(fit, draftStart.x, draftStart.y));
      const b = screenOfCell(metreToCell(fit, draftEnd.x, draftEnd.y));
      lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: '#1c1915' });
    }
    let frame: { img: CanvasImageSource; x: number; y: number; w: number; h: number; alpha: number } | null = null;
    if (underlay && fit && underlay.mPerPx) {
      const p0 = screenOfCell(metreToCell(fit, 0, 0));
      const p1 = screenOfCell(metreToCell(fit, underlay.img.naturalWidth * underlay.mPerPx, underlay.img.naturalHeight * underlay.mPerPx));
      frame = {
        img: underlay.img,
        x: p0.x,
        y: p0.y,
        w: p1.x - p0.x,
        h: p1.y - p0.y,
        alpha: aptTool === 'wall' || aptTool === 'scale' ? 0.55 : 0.28,
      };
    } else if (underlay && underlay.mPerPx == null) {
      const box = letterbox(underlay.img.naturalWidth, underlay.img.naturalHeight, w, h);
      frame = { img: underlay.img, ...box, alpha: 0.88 };
    }
    const dots: { x: number; y: number; t: number; label: string }[] = [];
    if (doc && fit) {
      const settled = Boolean(steadyStatus?.settled && report);
      const offset = report?.offset ?? 0;
      doc.measurements.forEach((m, i) => {
        const s = screenOfCell(metreToCell(fit, m.x, m.y));
        const sim = simAtDots[i];
        const arrived = settled && sim !== undefined && sim > -100;
        const simDbm = arrived ? sim + offset : null;
        const measuredAsSim = m.rssiDbm - offset;
        const span = Math.max(1e-3, exposure.hi - exposure.lo);
        const t = simDbm == null ? 0.55 : (measuredAsSim - exposure.lo) / span;
        const label = simDbm == null ? fmtDb(m.rssiDbm) : `${fmtDb(m.rssiDbm)} / ${fmtDb(simDbm)}`;
        dots.push({ x: s.x, y: s.y, t: Math.min(1, Math.max(0, t)), label });
      });
    }
    let cross: { x: number; y: number } | null = null;
    if (aptTool === 'scale' && scalePts.length === 1) {
      if (underlay && underlay.mPerPx == null) {
        const box = letterbox(underlay.img.naturalWidth, underlay.img.naturalHeight, w, h);
        cross = {
          x: box.x + (scalePts[0].x / underlay.img.naturalWidth) * box.w,
          y: box.y + (scalePts[0].y / underlay.img.naturalHeight) * box.h,
        };
      } else if (fit) cross = screenOfCell(metreToCell(fit, scalePts[0].x, scalePts[0].y));
    }
    paintOverlay(ctx, w, h, {
      underlay: frame,
      lines,
      dots,
      cmap: scene.params.view === 'energy' ? (cmapName === 'turbo' ? 'turbo' : 'inferno') : 'coolwarm',
      cross,
    });
    beamCtrl.drawOverlay(ctx, w, h);
    lectureCtrl.drawOverlay(ctx, w, h);
  };

  const askNumber = (label: string, initial: string) =>
    new Promise<number | null>((resolve) => {
      ui.sheet.hidden = false;
      ui.sheetLabel.textContent = label;
      ui.sheetInput.value = initial;
      ui.sheetInput.focus();
      const finish = (value: number | null) => {
        ui.sheet.hidden = true;
        ui.sheet.removeEventListener('submit', onSubmit);
        ui.sheetCancel.removeEventListener('click', onCancel);
        window.removeEventListener('keydown', onKey);
        resolve(value);
      };
      const onSubmit = (ev: Event) => {
        ev.preventDefault();
        const n = Number(ui.sheetInput.value);
        finish(Number.isFinite(n) ? n : null);
      };
      const onCancel = () => finish(null);
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          finish(null);
        }
      };
      ui.sheet.addEventListener('submit', onSubmit);
      ui.sheetCancel.addEventListener('click', onCancel);
      window.addEventListener('keydown', onKey);
    });

  const imagePixel = (e: PointerEvent): Pt | null => {
    if (!underlay) return null;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const box = letterbox(underlay.img.naturalWidth, underlay.img.naturalHeight, w, h);
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < box.x || y < box.y || x > box.x + box.w || y > box.y + box.h) return null;
    return {
      x: ((x - box.x) / box.w) * underlay.img.naturalWidth,
      y: ((y - box.y) / box.h) * underlay.img.naturalHeight,
    };
  };

  const finishImageScale = async () => {
    const [a, b] = scalePts;
    scalePts = [];
    if (!underlay || !a || !b) return;
    const metres = await askNumber('distance, metres', '2');
    if (metres == null || !(metres > 0)) {
      toast(ui, 'scale cancelled');
      return;
    }
    let mPerPx = 0;
    try {
      mPerPx = metresPerPixel(a, b, metres);
    } catch {
      toast(ui, 'pick two different points');
      return;
    }
    underlay.mPerPx = mPerPx;
    const bounds = {
      minX: 0,
      minY: 0,
      maxX: underlay.img.naturalWidth * mPerPx,
      maxY: underlay.img.naturalHeight * mPerPx,
    };
    const doc: ApartmentDoc = {
      version: 1,
      frequencyGhz: scene.apartment?.frequencyGhz ?? 2.4,
      router: { x: bounds.maxX * 0.5, y: bounds.maxY * 0.45 },
      walls: [],
      measurements: [],
    };
    aptTool = 'wall';
    wallMat = 'drywall';
    await remount(sceneFromApartment(doc, budget, bounds));
    toast(ui, 'trace the walls');
  };

  const finishMetreScale = async () => {
    const [a, b] = scalePts;
    scalePts = [];
    const doc = scene.apartment;
    if (!doc || !a || !b) return;
    const metres = await askNumber('distance, metres', '2');
    if (metres == null || !(metres > 0)) return;
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    if (d < 1e-6) return;
    const f = metres / d;
    const scalePt = (p: Pt): Pt => ({ x: a.x + (p.x - a.x) * f, y: a.y + (p.y - a.y) * f });
    doc.router = scalePt(doc.router);
    doc.walls = doc.walls.map((w) => {
      const p1 = scalePt({ x: w.x1, y: w.y1 });
      const p2 = scalePt({ x: w.x2, y: w.y2 });
      return { ...w, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
    });
    doc.measurements = doc.measurements.map((m) => {
      const p = scalePt(m);
      return { x: p.x, y: p.y, rssiDbm: m.rssiDbm };
    });
    if (underlay?.mPerPx) underlay.mPerPx *= f;
    await remount(sceneFromApartment(doc, budget, activeBounds()));
    toast(ui, 'scale updated');
  };

  const onAptDown = (e: PointerEvent) => {
    if (aptTool === 'scale' && underlay && underlay.mPerPx == null) {
      const px = imagePixel(e);
      if (!px) return;
      scalePts.push(px);
      drawOverlay();
      if (scalePts.length >= 2) void finishImageScale();
      else toast(ui, 'second point');
      return;
    }
    const m = eventMetre(e);
    if (!m || !scene.apartment) {
      toast(ui, 'set the scale first');
      return;
    }
    if (aptTool === 'wall') {
      const hit = snapEndpoint(m, wallEndpoints(scene.apartment.walls), 0.18);
      draftStart = hit ?? m;
      draftEnd = draftStart;
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (aptTool === 'router') {
      scene.apartment.router = m;
      syncApartment(false);
      toast(ui, 'router');
      return;
    }
    if (aptTool === 'measure') {
      const at = m;
      void askNumber('RSSI, dBm', '-60').then((v) => {
        if (v == null || !scene.apartment) return;
        scene.apartment.measurements.push({ x: at.x, y: at.y, rssiDbm: v });
        syncApartment(false, false);
        void sampleExposure();
      });
      return;
    }
    scalePts.push(m);
    drawOverlay();
    if (scalePts.length >= 2) void finishMetreScale();
    else toast(ui, 'second point');
  };

  const sampleExposure = async () => {
    if (exposureBusy || swapping) return;
    exposureBusy = true;
    try {
      if (scene.params.view === 'energy' || scene.apartment) {
        const energy = await backend.readEnergy();
        const win = energyExposure(energy, backend.width, backend.height, grid.pml);
        exposure.lo = win.lo;
        exposure.hi = win.hi;
        const doc = scene.apartment;
        const fit = scene.apartmentFit;
        if (doc && fit) {
          const radius = Math.max(1, fit.cellsPerLambda * SPATIAL_AVG_LAMBDA);
          simAtDots = doc.measurements.map((m) => {
            const c = metreToCell(fit, m.x, m.y);
            return powerDb(diskMean(energy, backend.width, backend.height, c.x, c.y, radius));
          });
          const inBounds = doc.measurements
            .map((m, i) => ({ m, s: simAtDots[i] }))
            .filter((p) => isInPlanInterior(fit, p.m.x, p.m.y));
          if (!steadyTracker) {
            steadyTracker = new SteadyStateTracker(planMaxDistanceCells(doc, fit), fit.cellsPerLambda, 0);
          }
          const gridDb = samplePlanInteriorDb(energy, backend.width, backend.height, fit, doc);
          steadyStatus = steadyTracker.update(
            backend.time,
            gridDb,
            inBounds.map((p) => p.s),
          );
          document.body.dataset.steady = steadyStatus.settled ? '1' : '0';
          document.body.dataset.settleProgress = steadyStatus.progress.toFixed(3);
          document.body.dataset.arrived = String(steadyStatus.arrived);
          if (steadyStatus.settled && inBounds.length >= 2) {
            const next = errorMetrics(
              inBounds.map((p) => p.s),
              inBounds.map((p) => p.m.rssiDbm),
            );
            report = next;
            document.body.dataset.offset = next.offset.toFixed(2);
            document.body.dataset.rmse = next.rmse.toFixed(2);
            document.body.dataset.mae = next.mae.toFixed(2);
            document.body.dataset.spearman = Number.isFinite(next.spearman) ? next.spearman.toFixed(3) : '';
          } else {
            report = null;
          }
        }
      }
      if (scene.params.view !== 'energy') {
        const ez = await backend.readEz();
        exposure.ez = ezExposure(ez, backend.width, backend.height, grid.pml);
      }
      document.body.dataset.exposure = '1';
      refreshReadout();
    } catch {
      /* the device may have been replaced mid-read */
    } finally {
      exposureBusy = false;
    }
  };

  const exportPng = async () => {
    drawOverlay();
    const w = canvas.clientWidth || 2;
    const h = canvas.clientHeight || 2;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const out = document.createElement('canvas');
    out.width = Math.floor(w * dpr);
    out.height = Math.floor(h * dpr);
    const ctx = out.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    const reader = (backend as MaxwellBackend & { readFrame?: () => Promise<Uint8Array> }).readFrame;
    let drew = false;
    if (reader) {
      try {
        const rgba = await reader.call(backend);
        const cssW = Math.max(2, Math.floor(w));
        const cssH = Math.max(2, Math.floor(h));
        let fw = 0;
        let fh = 0;
        if (rgba.length === canvas.width * canvas.height * 4) {
          fw = canvas.width;
          fh = canvas.height;
        } else if (rgba.length === cssW * cssH * 4) {
          fw = cssW;
          fh = cssH;
        }
        if (fw > 0 && fh > 0) {
          const tmp = document.createElement('canvas');
          tmp.width = fw;
          tmp.height = fh;
          tmp.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(rgba), fw, fh), 0, 0);
          ctx.drawImage(tmp, 0, 0, w, h);
          drew = true;
        }
      } catch {
        drew = false;
      }
    }
    if (!drew) ctx.drawImage(canvas, 0, 0, w, h);
    ctx.drawImage(overlay, 0, 0, w, h);
    const text = [ui.readoutScale.textContent, ui.readoutNote.textContent, ui.readoutErr.textContent].filter(Boolean).join('\n');
    if (text) {
      ctx.font = '12px "Avenir Next", "Segoe UI", Helvetica, sans-serif';
      const lines = text.split('\n');
      ctx.fillStyle = '#f4f1ea';
      ctx.fillRect(8, 8, 300, lines.length * 16 + 12);
      ctx.fillStyle = '#1c1915';
      lines.forEach((line, i) => ctx.fillText(line, 16, 24 + i * 16));
    }
    const a = document.createElement('a');
    a.href = out.toDataURL('image/png');
    a.download = 'maxwell-apartment.png';
    a.click();
  };

  const beamCtrl = new BeamDemoController(root, {
    getScene: () => scene,
    getBackend: () => backend,
    getCanvas: () => canvas,
    replaceScene: (next, resetFields) => {
      scene = next;
      applyScene(resetFields);
    },
    updateSourcesOnly: () => {
      drawOverlay();
    },
    scheduleHash,
    isPointerBlocked: () => lectureCtrl.isProbeToolActive(),
  });

  const lectureCtrl = new LectureController(root, {
    getScene: () => scene,
    getBackend: () => backend,
    getCanvas: () => canvas,
    isPaused: () => paused,
    setPaused: (next) => {
      setPausedState(next);
    },
    stepOnce: () => {
      backend.step(1);
      paint();
    },
    getView: () => scene.params.view,
    setView: (mode) => {
      host.setView(mode);
      scheduleHash();
      paint();
    },
    selectPreset: (id) => {
      ui.preset.value = id;
      ui.preset.dispatchEvent(new Event('change'));
    },
    copyShareLink,
    scheduleHash,
    requestOverlayRedraw: drawOverlay,
    onLectureChange: (active) => {
      ui.lecture.setAttribute('aria-pressed', active ? 'true' : 'false');
      options.onLectureChange?.(active);
      layoutCanvas();
      scheduleHash();
    },
  });
  if (q.get('lecture') === '1') lectureCtrl.setActive(true);

  applyScene(true);
  ui.gridLabel.textContent = gridLabel();

  const paint = () => {
    if (swapping) return;
    const mode = scene.params.view;
    const energy = mode === 'energy';
    const smoothRadius =
      energy && scene.apartmentFit ? Math.max(1, scene.apartmentFit.cellsPerLambda * SPATIAL_AVG_LAMBDA) : 0;
    const cmap =
      mode === 'ez'
        ? 2
        : mode === 'h'
          ? 1
          : mode === 'poynting'
            ? 0
            : cmapName === 'turbo'
              ? 1
              : 0;
    backend.render({
      mode,
      gain: scene.params.gain ?? DEFAULT_GAIN,
      showMaterials: true,
      cmap,
      lo: exposure.lo,
      hi: energy ? exposure.hi : exposure.ez,
      smoothRadius,
    });
    drawOverlay();
  };

  backendReadout(backend);

  if (q.get('capture') === '1') {
    layoutCanvas();
    await installCapture(q, backend, host, () => scene, {
      beamCtrl,
      lectureCtrl,
      paint,
      sample: sampleExposure,
      steady: () => steadyStatus,
    });
    return;
  }

  if (q.get('demo') === '1') startDemo(host);

  let frames = 0;
  let last = performance.now();
  let fps = 0;
  let disposed = false;
  let rafId = 0;
  const loop = (now: number) => {
    if (disposed) return;
    frames++;
    if (now - last > 500) {
      fps = (frames * 1000) / (now - last);
      frames = 0;
      last = now;
      ui.fps.textContent = `${fps.toFixed(0)} fps`;
      document.body.dataset.fps = fps.toFixed(1);
      options.onStatus?.(`${fps.toFixed(0)} fps · ${backend.kind}`);
    }
    if (swapping) {
      rafId = requestAnimationFrame(loop);
      return;
    }
    beamCtrl.tick(now, paused);
    if (!paused) {
      const n = lectureCtrl.stepsThisFrame(scene.params.stepsPerFrame);
      if (n > 0) {
        if (reverse && backend.stepBackward) {
          const before = backend.time;
          backend.stepBackward(n);
          if (before > 0 && backend.time === 0) {
            reverse = false;
            ui.rewind.textContent = 'rewind';
            ui.rewind.setAttribute('aria-pressed', 'false');
            toast(ui, 'back at the start');
          }
        } else backend.step(n);
      }
      frameN++;
      const sampleEvery = Math.max(6, Math.round(96 / Math.max(1, scene.params.stepsPerFrame)));
      if (frameN === 1 || frameN % sampleEvery === 0) void sampleExposure();
    }
    lectureCtrl.onFrame(paused);
    paint();
    if (!document.body.dataset.ready) document.body.dataset.ready = '1';
    rafId = requestAnimationFrame(loop);
  };
  layoutCanvas();
  rafId = requestAnimationFrame(loop);

  return {
    togglePause() {
      setPausedState(!paused);
      return paused;
    },
    isPaused: () => paused,
    toggleLectureMode() {
      lectureCtrl.toggle();
      return lectureCtrl.isActive();
    },
    isLectureMode: () => lectureCtrl.isActive(),
    copyShareLink,
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      window.clearTimeout(hashTimer);
      window.clearTimeout(textTimer);
      window.removeEventListener('resize', layoutCanvas);
      window.removeEventListener('keydown', onWindowKeyDown);
      beamCtrl.dispose();
      lectureCtrl.dispose();
      backend.dispose();
    },
  };
}

async function initialScene(budget: number, presetOverride?: string): Promise<Scene> {
  const search = new URLSearchParams(location.search);
  const demo = search.get('demo');
  if (demo === '1') {
    const scene = presetWifi(budget, budget);
    scene.params.view = 'ez';
    scene.params.stepsPerFrame = 1;
    scene.params.gain = DEMO_GAIN;
    const router = scene.sources[0];
    if (router) router.amplitude = 1.85;
    return scene;
  }
  const hash = location.hash.startsWith('#s=') ? location.hash.slice(3) : '';
  if (hash && demo !== '1') {
    try {
      const scene = await decodeScene(hash);
      if (scene.apartment) {
        const maxSide = Math.max(scene.grid.width, scene.grid.height);
        if (scene.apartmentFit && maxSide <= budget + 16) return scene;
        return sceneFromApartment(scene.apartment, budget);
      }
      if (scene.grid.width !== budget || scene.grid.height !== budget) return scaleScene(scene, budget, budget);
      return scene;
    } catch {
      /* fall through to a preset */
    }
  }
  if (demo === 'beam') return buildBeamScene(budget, budget);
  const preset = presetOverride ?? search.get('preset') ?? 'wifi';
  if (preset === 'text') return presetText(budget, budget, search.get('t'));
  if (preset === 'wifi' || preset === 'floorplan' || preset === 'wi-fi') return presetWifi(budget, budget);
  return presetById(preset, budget, budget);
}

function scaleScene(scene: Scene, w: number, h: number): Scene {
  const sx = w / scene.grid.width;
  const sy = h / scene.grid.height;
  const sMin = Math.min(sx, sy);
  const map = (x: number, y: number): [number, number] => [x * sx, y * sy];
  return {
    ...scene,
    grid: { width: w, height: h },
    params: {
      ...scene.params,
      cellsPerLambda: Math.max(10, Math.round(scene.params.cellsPerLambda * sMin)),
    },
    shapes: scene.shapes.map((shape) => ({
      ...shape,
      x: shape.x * sx,
      y: shape.y * sy,
      w: shape.w !== undefined ? shape.w * sx : undefined,
      h: shape.h !== undefined ? shape.h * sy : undefined,
      r: shape.r !== undefined ? shape.r * sMin : undefined,
      radius: shape.radius !== undefined ? shape.radius * sMin : undefined,
      points: shape.points?.map(([x, y]) => map(x, y)),
    })),
    sources: scene.sources.map((s) => ({
      ...s,
      x: s.x * sx,
      y: s.y * sy,
      x2: s.x2 !== undefined ? s.x2 * sx : undefined,
      y2: s.y2 !== undefined ? s.y2 * sy : undefined,
      tau: s.tau !== undefined ? Math.max(4, s.tau * sMin) : undefined,
      t0: s.t0 !== undefined ? s.t0 * sMin : undefined,
    })),
  };
}

function buildChrome(root: HTMLElement, scene: Scene) {
  root.insertAdjacentHTML(
    'beforeend',
    `
    <header class="hud uk-auto-hide">
      <h1 class="mark">maxwell</h1>
      <p class="sub"></p>
      <p class="blurb"></p>
    </header>
    <div class="readout uk-auto-hide" aria-live="polite">
      <div class="readout-scale"></div>
      <div class="readout-note"></div>
      <div class="readout-err"></div>
    </div>
    <div class="stats uk-auto-hide"><strong class="fps">— fps</strong><div class="grid"></div></div>
    <div class="legend"></div>
    <div id="ring" hidden></div>
    <div id="pen" hidden></div>
    <div class="toolbar uk-auto-hide" role="toolbar" aria-label="Simulation controls">
      <select class="preset" aria-label="Preset"></select>
      <div class="apt">
        <div class="group" role="group" aria-label="Wall material">
          <button class="tool apt-mat" data-mat="drywall" type="button">drywall</button>
          <button class="tool apt-mat" data-mat="concrete" type="button">concrete</button>
          <button class="tool apt-mat" data-mat="glass" type="button">glass</button>
          <button class="tool apt-mat" data-mat="wood" type="button">wood</button>
          <button class="tool apt-mat" data-mat="metal" type="button">metal</button>
        </div>
        <div class="group" role="group" aria-label="Plan tool">
          <button class="tool apt-tool" data-apt="wall" type="button">trace</button>
          <button class="tool apt-tool" data-apt="router" type="button">router</button>
          <button class="tool apt-tool" data-apt="measure" type="button">measure</button>
          <button class="tool apt-tool" data-apt="scale" type="button">scale</button>
        </div>
        <div class="group" role="group" aria-label="Band">
          <button class="tool band" data-band="2.4" type="button">2.4</button>
          <button class="tool band" data-band="5" type="button">5</button>
        </div>
        <div class="group" role="group" aria-label="Colormap">
          <button class="tool cmap" data-cmap="inferno" type="button">inferno</button>
          <button class="tool cmap" data-cmap="turbo" type="button">turbo</button>
        </div>
        <label class="act plan">photo
          <input class="plan-file" type="file" accept="image/*" />
        </label>
        <label class="act plan">json
          <input class="json-file" type="file" accept="application/json,.json" />
        </label>
        <button class="act save-json" type="button">save</button>
        <button class="act export" type="button">png</button>
      </div>
      <div class="toy">
      <label class="name-wrap" hidden>name
        <input class="name" type="text" inputmode="text" enterkeyhint="done" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" maxlength="18" placeholder="type a name" aria-label="Name to diffract" />
      </label>
      <div class="group" role="group" aria-label="Brush">
        <button class="tool" data-tool="air" type="button">air</button>
        <button class="tool" data-tool="pec" type="button">metal</button>
        <button class="tool" data-tool="drywall" type="button">drywall</button>
        <button class="tool" data-tool="concrete" type="button">concrete</button>
        <button class="tool" data-tool="dielectric" type="button">glass</button>
      </div>
      <label class="slider">ε<sub>r</sub> <b class="eps-label">4.0</b>
        <input class="eps" type="range" min="1" max="10" step="0.1" value="${scene.params.epsR}" aria-label="Relative permittivity" />
      </label>
      <div class="group" role="group" aria-label="Source">
        <button class="tool" data-tool="sine" type="button">router</button>
        <button class="tool" data-tool="gaussian" type="button">pulse</button>
        <button class="tool" data-tool="line" type="button">line</button>
      </div>
      <label class="slider"><b class="freq-label">32 / λ</b>
        <input class="freq" type="range" min="12" max="80" step="1" value="${scene.params.cellsPerLambda}" aria-label="Cells per wavelength" />
      </label>
      <label class="slider steer-wrap">steer <b class="steer-label">0°</b>
        <input class="steer" type="range" min="-60" max="60" step="1" value="${scene.params.steerDeg}" aria-label="Array steering angle" />
      </label>
      </div>
      <button class="act view" type="button" aria-pressed="true">heat</button>
      <button class="act lecture-toggle" type="button" aria-pressed="false">lecture</button>
      <button class="act pause" type="button" aria-pressed="false">pause</button>
      <button class="act rewind" type="button" aria-pressed="false">rewind</button>
      <button class="act clear" type="button">clear</button>
      <button class="copy" type="button">copy link</button>
    </div>
    <form class="sheet" hidden>
      <span class="sheet-label"></span>
      <input class="sheet-input" inputmode="decimal" autocomplete="off" />
      <button type="submit">ok</button>
      <button class="sheet-cancel" type="button">cancel</button>
    </form>
    <div class="toast" role="status"></div>
    `,
  );
  const preset = root.querySelector<HTMLSelectElement>('.preset')!;
  for (const p of PRESETS) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.label;
    preset.append(opt);
  }
  return {
    preset,
    tools: [...root.querySelectorAll<HTMLButtonElement>('button.tool[data-tool]')],
    apt: root.querySelector<HTMLElement>('.apt')!,
    toy: root.querySelector<HTMLElement>('.toy')!,
    mats: [...root.querySelectorAll<HTMLButtonElement>('.apt-mat')],
    aptTools: [...root.querySelectorAll<HTMLButtonElement>('.apt-tool')],
    bands: [...root.querySelectorAll<HTMLButtonElement>('.band')],
    cmaps: [...root.querySelectorAll<HTMLButtonElement>('.cmap')],
    jsonFile: root.querySelector<HTMLInputElement>('.json-file')!,
    saveJson: root.querySelector<HTMLButtonElement>('.save-json')!,
    exportPng: root.querySelector<HTMLButtonElement>('.export')!,
    readout: root.querySelector<HTMLElement>('.readout')!,
    readoutScale: root.querySelector<HTMLElement>('.readout-scale')!,
    readoutNote: root.querySelector<HTMLElement>('.readout-note')!,
    readoutErr: root.querySelector<HTMLElement>('.readout-err')!,
    sheet: root.querySelector<HTMLFormElement>('.sheet')!,
    sheetLabel: root.querySelector<HTMLElement>('.sheet-label')!,
    sheetInput: root.querySelector<HTMLInputElement>('.sheet-input')!,
    sheetCancel: root.querySelector<HTMLButtonElement>('.sheet-cancel')!,
    freq: root.querySelector<HTMLInputElement>('.freq')!,
    freqLabel: root.querySelector<HTMLElement>('.freq-label')!,
    eps: root.querySelector<HTMLInputElement>('.eps')!,
    epsLabel: root.querySelector<HTMLElement>('.eps-label')!,
    steer: root.querySelector<HTMLInputElement>('.steer')!,
    steerLabel: root.querySelector<HTMLElement>('.steer-label')!,
    steerWrap: root.querySelector<HTMLElement>('.steer-wrap')!,
    view: root.querySelector<HTMLButtonElement>('.view')!,
    lecture: root.querySelector<HTMLButtonElement>('.lecture-toggle')!,
    pause: root.querySelector<HTMLButtonElement>('.pause')!,
    clear: root.querySelector<HTMLButtonElement>('.clear')!,
    copy: root.querySelector<HTMLButtonElement>('.copy')!,
    plan: root.querySelector<HTMLLabelElement>('.plan')!,
    planFile: root.querySelector<HTMLInputElement>('.plan-file')!,
    blurb: root.querySelector<HTMLElement>('.blurb')!,
    sub: root.querySelector<HTMLElement>('.sub')!,
    legend: root.querySelector<HTMLElement>('.legend')!,
    nameWrap: root.querySelector<HTMLElement>('.name-wrap')!,
    name: root.querySelector<HTMLInputElement>('.name')!,
    rewind: root.querySelector<HTMLButtonElement>('.rewind')!,
    toolbar: root.querySelector<HTMLElement>('.toolbar')!,
    fps: root.querySelector<HTMLElement>('.fps')!,
    gridLabel: root.querySelector<HTMLElement>('.grid')!,
    ring: root.querySelector<HTMLElement>('#ring')!,
    pen: root.querySelector<HTMLElement>('#pen')!,
    toast: root.querySelector<HTMLElement>('.toast')!,
  };
}

const SIM_FRAME = 1 / 60;

/**
 * `?capture=1` does not use requestAnimationFrame. The recorder calls
 * `window.__maxwell.tick()` once per simulated 1/60 s, then screenshots.
 * Software-GPU wall time therefore never lands in the encoded clip.
 */
async function installCapture(
  q: URLSearchParams,
  backend: MaxwellBackend,
  host: DemoHost,
  current: () => Scene,
  extras?: {
    beamCtrl?: BeamDemoController;
    lectureCtrl?: LectureController;
    paint?: () => void;
    sample?: () => Promise<void>;
    steady?: () => SteadyStatus | null;
  },
) {
  document.body.dataset.capture = '1';
  let demoT = 0;
  const demo = q.get('demo') === '1';

  let lastFrame = '';

  const pullFrame = async () => {
    const reader = (backend as unknown as { readFrame?: () => Promise<Uint8Array> }).readFrame;
    if (!reader) return;
    const rgba = await reader.call(backend);
    const canvas = document.querySelector<HTMLCanvasElement>('#sim');
    document.body.dataset.frameW = String(canvas?.clientWidth ?? 0);
    document.body.dataset.frameH = String(canvas?.clientHeight ?? 0);
    lastFrame = bytesToBase64(rgba);
  };

  const finish = async (withFrame: boolean) => {
    if (withFrame) await pullFrame();
    const scene = current();
    document.body.dataset.ready = '1';
    document.body.dataset.view = scene.params.view;
    document.body.dataset.preset = scene.params.preset;
    document.body.dataset.steer = String(Math.round(scene.params.steerDeg));
    document.body.dataset.simt = demoT.toFixed(3);
    document.body.dataset.grid = String(backend.width);
  };

  const api = {
    async warm(frames: number) {
      const n = Math.max(0, Math.floor(frames));
      const steps = current().params.stepsPerFrame;
      for (let i = 0; i < n; i++) backend.step(steps);
      await finish(true);
    },
    async tick(draw = true) {
      const scene = current();
      if (demo) applyDemoTime(host, demoT);
      if (scene.params.stepsPerFrame > 0) backend.step(scene.params.stepsPerFrame);
      demoT += SIM_FRAME;
      await finish(draw);
      return {
        t: demoT,
        view: current().params.view,
        preset: current().params.preset,
        steer: current().params.steerDeg,
      };
    },
    /** RGBA base64 of the frame `tick` / `warm` just drew. Empty before the first one. */
    pixels() {
      return lastFrame;
    },
    setView(mode: ViewMode) {
      host.setView(mode as 'ez' | 'energy');
      extras?.paint?.();
    },
    setSteer(deg: number) {
      if (extras?.beamCtrl?.isActive()) extras.beamCtrl.setSteerDeg(deg, true);
      else host.setSteer(deg);
    },
    setBeam(opts: { elements?: number; spacingLambda?: number; steerDeg?: number }) {
      if (opts.elements !== undefined) extras?.beamCtrl?.setElements(opts.elements);
      if (opts.spacingLambda !== undefined) extras?.beamCtrl?.setSpacing(opts.spacingLambda);
      if (opts.steerDeg !== undefined) extras?.beamCtrl?.setSteerDeg(opts.steerDeg, true);
    },
    addProbe(x: number, y: number) {
      extras?.lectureCtrl?.addProbeAt(x, y);
    },
    /** Step by `n` raw FDTD steps, optionally refresh exposure/steady-state and paint. */
    async advance(n: number, sample = true, draw = true) {
      if (n > 0) backend.step(n);
      if (sample && extras) await extras.sample?.();
      if (draw && extras) extras.paint?.();
      return {
        time: backend.time,
        steady: extras?.steady?.() ?? null,
      };
    },
    async sample() {
      await extras?.sample?.();
      return extras?.steady?.() ?? null;
    },
    paint() {
      extras?.paint?.();
    },
  };

  (window as unknown as { __maxwell: typeof api }).__maxwell = api;
  await finish(false);
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

let toastTimer = 0;

function toast(ui: { toast: HTMLElement }, text: string) {
  ui.toast.textContent = text;
  ui.toast.classList.add('show');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    ui.toast.classList.remove('show');
    toastTimer = 0;
  }, 1600);
}

/**
 * Copy text that is not ready yet. The ClipboardItem promise form keeps the
 * user activation on Safari and Chrome. writeText and execCommand are the
 * fallbacks for Android WebViews and older iOS.
 */
export async function copyPending(pending: Promise<string>): Promise<boolean> {
  const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (clip && typeof clip.write === 'function' && typeof ClipboardItem !== 'undefined') {
    try {
      const item = new ClipboardItem({
        'text/plain': pending.then((url) => new Blob([url], { type: 'text/plain' })),
      });
      await clip.write([item]);
      return true;
    } catch {
      /* the promise is still usable below */
    }
  }
  let url = '';
  try {
    url = await pending;
  } catch {
    return false;
  }
  try {
    if (clip && typeof clip.writeText === 'function') {
      await clip.writeText(url);
      return true;
    }
  } catch {
    /* execCommand */
  }
  return execCopy(url);
}

function execCopy(text: string): boolean {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.width = '1px';
    ta.style.height = '1px';
    ta.style.padding = '0';
    ta.style.opacity = '0';
    ta.style.fontSize = '16px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function backendReadout(backend: MaxwellBackend) {
  document.body.dataset.backend = backend.kind;
  document.body.dataset.grid = String(backend.width);
  const named = backend as MaxwellBackend & { deviceName?: string; floatFormat?: string };
  if (named.deviceName) document.body.dataset.gpu = named.deviceName;
  if (named.floatFormat) document.body.dataset.floatFormat = named.floatFormat;
  const gpu = navigator.gpu;
  if (backend.kind !== 'webgpu' || !gpu) return;
  gpu.requestAdapter().then((adapter) => {
    if (!adapter) return;
    const info = adapter.info;
    const label = [info.vendor, info.architecture, info.device].filter(Boolean).join(' ');
    if (label) document.body.dataset.gpu = label;
  }).catch(() => {});
}

export function showWebGPUNotice(root: HTMLElement, detail?: string, extra?: string) {
  document.body.dataset.webgpu = 'unavailable';
  root.innerHTML = `
    <div class="notice">
      <article>
        <h1>Maxwell <span>sandbox</span></h1>
        <p>This page runs a real-time FDTD solver on <strong>WebGPU</strong> with a <strong>WebGL2</strong> float-texture fallback, and neither is available in this browser. Open it in Chrome, Edge, Firefox, or Safari 18 or newer. In-app browsers, including the one inside X on many phones, often restrict GPU access.</p>
        <p><a href="https://caniuse.com/webgpu">Where WebGPU works</a>. The floor-plan clip is in the repo: <a href="https://github.com/aayanrahman/maxwell-sandbox/blob/main/media/demo-1080.mp4">media/demo-1080.mp4</a>.</p>
        ${detail ? `<p><code>${escapeHtml(detail)}</code></p>` : ''}
        ${extra ? `<p><code>${escapeHtml(extra)}</code></p>` : ''}
      </article>
    </div>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
