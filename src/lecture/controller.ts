import './lecture.css';
import { analyzeCell, type CellAnalysis } from './equations';
import { ProbeStore, drawProbeScope, drawProbesOverlay } from './probes';
import { PRESETS, sourcesFromScene, type Scene } from '../scene';
import type { MaxwellBackend, ViewMode } from '../sim/types';

export interface LectureHost {
  getScene(): Scene;
  getBackend(): MaxwellBackend;
  getCanvas(): HTMLCanvasElement;
  isPaused(): boolean;
  setPaused(paused: boolean): void;
  stepOnce(): void;
  getView(): ViewMode;
  setView(mode: ViewMode): void;
  selectPreset(id: string): void;
  copyShareLink(): void;
  scheduleHash(): void;
  requestOverlayRedraw(): void;
  onLectureChange(active: boolean): void;
}

const SPEED_STOPS = [0.1, 0.25, 0.5, 1, 2, 4];

/**
 * Lightweight projector-friendly Lecture Mode controller (L key, button, or ?lecture=1).
 * Provides pause/play/single-step, slow-motion speed control, Ez/|H|/Poynting/Energy view toggle,
 * click-to-place field probes with live oscilloscope traces, and live TMz discrete equation overlay.
 */
export class LectureController {
  private readonly host: LectureHost;
  private readonly bar: HTMLElement;
  private readonly eqCard: HTMLElement;
  private readonly scopeCard: HTMLElement;
  private readonly scopeCanvas: HTMLCanvasElement;
  private readonly scopeChips: HTMLElement;
  private readonly presetSel: HTMLSelectElement;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly stepBtn: HTMLButtonElement;
  private readonly speedInput: HTMLInputElement;
  private readonly speedLabel: HTMLElement;
  private readonly viewBtns: HTMLButtonElement[];
  private readonly probeBtn: HTMLButtonElement;
  private readonly eqDom: HTMLElement;
  private readonly eqCell: HTMLElement;
  private readonly eqTerms: HTMLElement[];

  private readonly probes = new ProbeStore();
  private active = false;
  private probeMode = true;
  private speedIndex = 3; // 1.0× (4 steps/frame)
  private stepAccum = 0;
  private hoverCell: { x: number; y: number } | null = null;
  private sampleBusy = false;
  private frameCounter = 0;
  private idleTimer = 0;

  private readonly onPointerMoveBound: (e: PointerEvent) => void;
  private readonly onPointerDownBound: (e: PointerEvent) => void;
  private readonly onKeyDownBound: (e: KeyboardEvent) => void;
  private readonly onActivityBound: () => void;

  constructor(root: HTMLElement, host: LectureHost) {
    this.host = host;

    this.bar = document.createElement('div');
    this.bar.className = 'lecture-bar';
    this.bar.hidden = true;
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', 'Lecture controls');
    this.bar.innerHTML = `
      <select class="lecture-select" aria-label="Scene"></select>
      <div class="lecture-group">
        <button class="lecture-btn lecture-pause" type="button" aria-pressed="false">pause</button>
        <button class="lecture-btn lecture-step" type="button">+1 step</button>
      </div>
      <label class="lecture-speed">
        speed
        <input class="lecture-speed-in" type="range" min="0" max="${SPEED_STOPS.length - 1}" step="1" value="${this.speedIndex}" aria-label="Simulation speed" />
        <b class="lecture-speed-val">1.0×</b>
      </label>
      <div class="lecture-group" role="group" aria-label="Field view">
        <button class="lecture-btn lecture-view" data-view="ez" type="button">Ez</button>
        <button class="lecture-btn lecture-view" data-view="h" type="button">|H|</button>
        <button class="lecture-btn lecture-view" data-view="poynting" type="button">S</button>
        <button class="lecture-btn lecture-view" data-view="energy" type="button">E²</button>
      </div>
      <button class="lecture-btn lecture-probe" type="button" aria-pressed="true">probe</button>
      <button class="lecture-btn lecture-copy" type="button">copy link</button>
      <button class="lecture-btn lecture-exit" type="button">exit</button>
    `;

    this.eqCard = document.createElement('aside');
    this.eqCard.className = 'lecture-eq';
    this.eqCard.hidden = true;
    this.eqCard.setAttribute('aria-label', 'Maxwell TMz discrete equations');
    this.eqCard.innerHTML = `
      <div class="lecture-eq-head">
        <span>TMz Yee Leapfrog</span>
        <span class="lecture-eq-dom" data-dom="quiet">hover field</span>
      </div>
      <div class="lecture-eq-line">H<sup>n+½</sup> = H<sup>n−½</sup> ∓ (Δt/μ)∇E<sub>z</sub><sup>n</sup></div>
      <div class="lecture-eq-line">E<sub>z</sub><sup>n+1</sup> = <span class="eq-term" data-term="loss">C<sub>a</sub>E<sub>z</sub></span> + <span class="eq-term" data-term="curl">C<sub>b</sub>(∇×H)<sub>z</sub></span> + <span class="eq-term" data-term="source">J<sub>src</sub></span></div>
      <div class="lecture-eq-cell"><span>hover any cell to inspect terms</span><span></span></div>
    `;

    this.scopeCard = document.createElement('aside');
    this.scopeCard.className = 'lecture-scope';
    this.scopeCard.hidden = true;
    this.scopeCard.setAttribute('aria-label', 'Field probe traces');
    this.scopeCard.innerHTML = `
      <div class="lecture-scope-head">
        <span>probe Ez(t)</span>
        <button class="lecture-scope-clear" type="button">clear</button>
      </div>
      <canvas class="lecture-scope-canvas" width="278" height="96"></canvas>
      <div class="lecture-scope-chips"></div>
    `;

    root.append(this.eqCard, this.scopeCard, this.bar);

    this.presetSel = this.bar.querySelector<HTMLSelectElement>('.lecture-select')!;
    for (const p of PRESETS) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label;
      this.presetSel.append(opt);
    }

    this.pauseBtn = this.bar.querySelector<HTMLButtonElement>('.lecture-pause')!;
    this.stepBtn = this.bar.querySelector<HTMLButtonElement>('.lecture-step')!;
    this.speedInput = this.bar.querySelector<HTMLInputElement>('.lecture-speed-in')!;
    this.speedLabel = this.bar.querySelector<HTMLElement>('.lecture-speed-val')!;
    this.viewBtns = [...this.bar.querySelectorAll<HTMLButtonElement>('.lecture-view')];
    this.probeBtn = this.bar.querySelector<HTMLButtonElement>('.lecture-probe')!;
    this.eqDom = this.eqCard.querySelector<HTMLElement>('.lecture-eq-dom')!;
    this.eqCell = this.eqCard.querySelector<HTMLElement>('.lecture-eq-cell')!;
    this.eqTerms = [...this.eqCard.querySelectorAll<HTMLElement>('.eq-term')];
    this.scopeCanvas = this.scopeCard.querySelector<HTMLCanvasElement>('.lecture-scope-canvas')!;
    this.scopeChips = this.scopeCard.querySelector<HTMLElement>('.lecture-scope-chips')!;

    this.presetSel.addEventListener('change', () => this.host.selectPreset(this.presetSel.value));
    this.pauseBtn.addEventListener('click', () => {
      this.host.setPaused(!this.host.isPaused());
      this.syncControls();
    });
    this.stepBtn.addEventListener('click', () => {
      if (!this.host.isPaused()) this.host.setPaused(true);
      this.host.stepOnce();
      this.syncControls();
      void this.sampleNow();
    });
    this.speedInput.addEventListener('input', () => {
      this.speedIndex = Math.max(0, Math.min(SPEED_STOPS.length - 1, Number(this.speedInput.value)));
      this.syncSpeedMeta();
    });
    for (const btn of this.viewBtns) {
      btn.addEventListener('click', () => {
        const mode = (btn.dataset.view as ViewMode) ?? 'ez';
        this.host.setView(mode);
        this.syncControls();
      });
    }
    this.probeBtn.addEventListener('click', () => {
      this.probeMode = !this.probeMode;
      this.syncControls();
    });
    this.bar.querySelector<HTMLButtonElement>('.lecture-copy')!.addEventListener('click', () => {
      this.host.copyShareLink();
    });
    this.bar.querySelector<HTMLButtonElement>('.lecture-exit')!.addEventListener('click', () => {
      this.setActive(false);
    });
    this.scopeCard.querySelector<HTMLButtonElement>('.lecture-scope-clear')!.addEventListener('click', () => {
      this.probes.clear();
      this.persistProbes();
      this.syncScopeVisibility();
      this.host.requestOverlayRedraw();
    });

    this.onPointerMoveBound = (e: PointerEvent) => this.handleHover(e);
    this.onPointerDownBound = (e: PointerEvent) => this.handleCanvasClick(e);
    this.onKeyDownBound = (e: KeyboardEvent) => this.handleKey(e);
    this.onActivityBound = () => this.bumpIdle();

    const canvas = host.getCanvas();
    canvas.addEventListener('pointermove', this.onPointerMoveBound);
    canvas.addEventListener('pointerdown', this.onPointerDownBound, { capture: true });
    window.addEventListener('keydown', this.onKeyDownBound);
    window.addEventListener('pointermove', this.onActivityBound, { passive: true });
    window.addEventListener('pointerdown', this.onActivityBound, { passive: true });
    window.addEventListener('keydown', this.onActivityBound, { passive: true });

    this.bumpIdle();
  }

  isActive(): boolean {
    return this.active;
  }

  isProbeToolActive(): boolean {
    return this.active && this.probeMode;
  }

  setActive(next: boolean) {
    if (this.active === next) return;
    this.active = next;
    document.body.classList.toggle('lecture-mode', next);
    document.body.dataset.lecture = next ? '1' : '0';
    this.bar.hidden = !next;
    this.eqCard.hidden = !next;
    this.syncScopeVisibility();
    this.syncControls();
    this.host.onLectureChange(next);
    this.host.requestOverlayRedraw();
    if (next) void this.sampleNow();
  }

  toggle() {
    this.setActive(!this.active);
  }

  syncWithScene(scene: Scene) {
    const saved = scene.params.lecture;
    if (saved?.speed && Number.isFinite(saved.speed)) {
      let best = this.speedIndex;
      let bestD = Infinity;
      SPEED_STOPS.forEach((s, i) => {
        const d = Math.abs(s - saved.speed!);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      });
      this.speedIndex = best;
    }
    if (saved?.probes) {
      this.probes.setCoords(saved.probes);
    } else {
      this.probes.resetHistory();
    }
    this.syncScopeVisibility();
    this.syncControls();
  }

  /**
   * Compute how many FDTD substeps to run on this animation frame.
   * Outside lecture mode, returns `baseSteps`. Inside lecture mode, applies the
   * fractional speed multiplier (0.1× .. 4×) via an accumulator for smooth slow motion.
   */
  stepsThisFrame(baseSteps: number): number {
    if (!this.active) return baseSteps;
    const mult = SPEED_STOPS[this.speedIndex] ?? 1;
    this.stepAccum += Math.max(1, baseSteps) * mult;
    const n = Math.floor(this.stepAccum);
    this.stepAccum -= n;
    return Math.min(16, n);
  }

  /** Called once per animation frame. Throttles GPU→CPU cell sampling so FPS stays high. */
  onFrame(paused: boolean) {
    if (!this.active) return;
    this.frameCounter++;
    const interval = paused ? 18 : 3;
    if (this.frameCounter % interval === 0) {
      void this.sampleNow();
    }
  }

  drawOverlay(ctx: CanvasRenderingContext2D, width: number, height: number) {
    if (!this.active) return;
    const scene = this.host.getScene();
    drawProbesOverlay(ctx, width, height, scene.grid.width, scene.grid.height, this.probes.list());
  }

  getProbesCoords(): Array<{ x: number; y: number }> {
    return this.probes.toCoords();
  }

  getSpeedMultiplier(): number {
    return SPEED_STOPS[this.speedIndex] ?? 1;
  }

  /** Programmatically add a probe (helpful for tests/capture scripts). */
  addProbeAt(x: number, y: number) {
    this.probes.add(x, y);
    this.persistProbes();
    this.syncScopeVisibility();
    this.host.requestOverlayRedraw();
    void this.sampleNow();
  }

  dispose() {
    const canvas = this.host.getCanvas();
    canvas.removeEventListener('pointermove', this.onPointerMoveBound);
    canvas.removeEventListener('pointerdown', this.onPointerDownBound, { capture: true });
    window.removeEventListener('keydown', this.onKeyDownBound);
    window.removeEventListener('pointermove', this.onActivityBound);
    window.removeEventListener('pointerdown', this.onActivityBound);
    window.removeEventListener('keydown', this.onActivityBound);
    window.clearTimeout(this.idleTimer);
    document.body.classList.remove('lecture-mode', 'ui-idle');
    this.bar.remove();
    this.eqCard.remove();
    this.scopeCard.remove();
  }

  private bumpIdle() {
    document.body.classList.remove('ui-idle');
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      if (!this.host.isPaused()) {
        document.body.classList.add('ui-idle');
      }
    }, 3500);
  }

  private handleKey(e: KeyboardEvent) {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === 'l' || e.key === 'L') {
      e.preventDefault();
      this.toggle();
      return;
    }
    if (this.active && (e.key === '.' || e.key === 'ArrowRight')) {
      e.preventDefault();
      if (!this.host.isPaused()) this.host.setPaused(true);
      this.host.stepOnce();
      this.syncControls();
      void this.sampleNow();
    }
  }

  private cellFromEvent(e: PointerEvent): { x: number; y: number } | null {
    const canvas = this.host.getCanvas();
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const scene = this.host.getScene();
    const x = Math.round(((e.clientX - rect.left) / rect.width) * scene.grid.width - 0.5);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * scene.grid.height - 0.5);
    return {
      x: Math.max(0, Math.min(scene.grid.width - 1, x)),
      y: Math.max(0, Math.min(scene.grid.height - 1, y)),
    };
  }

  private handleHover(e: PointerEvent) {
    if (!this.active) return;
    const c = this.cellFromEvent(e);
    if (!c) return;
    this.hoverCell = c;
    if (this.host.isPaused()) void this.sampleNow();
  }

  private handleCanvasClick(e: PointerEvent) {
    if (!this.active || !this.probeMode || e.button !== 0) return;
    const c = this.cellFromEvent(e);
    if (!c) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    this.hoverCell = c;
    const scene = this.host.getScene();
    const hit = this.probes.hitTest(c.x, c.y, Math.max(10, scene.grid.width * 0.022));
    if (hit) {
      this.probes.remove(hit.id);
    } else {
      this.probes.add(c.x, c.y);
    }
    this.persistProbes();
    this.syncScopeVisibility();
    this.host.requestOverlayRedraw();
    void this.sampleNow();
  }

  private persistProbes() {
    const scene = this.host.getScene();
    scene.params.lecture = {
      speed: this.getSpeedMultiplier(),
      probes: this.probes.toCoords(),
    };
    this.host.scheduleHash();
  }

  private syncSpeedMeta() {
    const mult = this.getSpeedMultiplier();
    this.speedLabel.textContent = `${mult.toFixed(mult < 1 ? 2 : 1)}×`;
    const scene = this.host.getScene();
    scene.params.lecture = {
      speed: mult,
      probes: this.probes.toCoords(),
    };
    this.host.scheduleHash();
  }

  private syncControls() {
    const scene = this.host.getScene();
    if (PRESETS.some((p) => p.id === scene.params.preset)) {
      this.presetSel.value = scene.params.preset;
    }
    const paused = this.host.isPaused();
    this.pauseBtn.textContent = paused ? 'play' : 'pause';
    this.pauseBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
    const mult = this.getSpeedMultiplier();
    this.speedInput.value = String(this.speedIndex);
    this.speedLabel.textContent = `${mult.toFixed(mult < 1 ? 2 : 1)}×`;
    const view = this.host.getView();
    for (const btn of this.viewBtns) {
      btn.setAttribute('aria-pressed', btn.dataset.view === view ? 'true' : 'false');
    }
    this.probeBtn.setAttribute('aria-pressed', this.probeMode ? 'true' : 'false');
  }

  private syncScopeVisibility() {
    this.scopeCard.hidden = !this.active || this.probes.list().length === 0;
  }

  private async sampleNow() {
    if (this.sampleBusy || !this.active) return;
    const backend = this.host.getBackend();
    if (!backend.sampleCells) return;
    const probes = this.probes.list();
    const coords: Array<{ x: number; y: number }> = probes.map((p) => ({ x: p.x, y: p.y }));
    const hasHover = this.hoverCell !== null;
    if (this.hoverCell) coords.push(this.hoverCell);
    if (coords.length === 0) return;

    this.sampleBusy = true;
    try {
      const samples = await backend.sampleCells(coords);
      if (samples.length !== coords.length) return;
      const paused = this.host.isPaused();

      for (let i = 0; i < probes.length; i++) {
        const s = samples[i];
        const hMag = Math.hypot(0.5 * (s.hx + s.hxPrev), 0.5 * (s.hy + s.hyPrev));
        if (!paused || probes[i].ez.length === 0) {
          this.probes.pushSample(i, s.ez, hMag);
        }
      }
      if (probes.length > 0) this.renderScope();

      if (hasHover && this.hoverCell) {
        const sample = samples[samples.length - 1];
        const scene = this.host.getScene();
        const analysis = analyzeCell(
          this.hoverCell.x,
          this.hoverCell.y,
          sample,
          sourcesFromScene(scene),
          backend.time,
          backend.dt,
        );
        this.renderEquationHighlight(analysis);
      }
    } catch {
      /* backend may be mid-swap */
    } finally {
      this.sampleBusy = false;
    }
  }

  private renderEquationHighlight(a: CellAnalysis) {
    const labels: Record<CellAnalysis['dominant'], string> = {
      curl: 'curl of H drives Ez',
      loss: 'σ conductivity loss',
      source: 'source J drives Ez',
      pec: 'PEC boundary: Ez = 0',
      quiet: 'field quiet',
    };
    this.eqDom.dataset.dom = a.dominant;
    this.eqDom.textContent = labels[a.dominant];
    for (const el of this.eqTerms) {
      el.classList.toggle('active', el.dataset.term === a.dominant);
    }
    const left = `(${a.x}, ${a.y}) ${a.matName}`;
    const right = `Ez ${a.ez >= 0 ? '+' : '−'}${Math.abs(a.ez).toFixed(2)} · |H| ${a.hMag.toFixed(2)} · |S| ${a.poyntingMag.toFixed(2)}`;
    const spans = this.eqCell.querySelectorAll('span');
    if (spans[0]) spans[0].textContent = left;
    if (spans[1]) spans[1].textContent = right;
  }

  private renderScope() {
    const probes = this.probes.list();
    const ctx = this.scopeCanvas.getContext('2d');
    if (ctx) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = this.scopeCanvas.clientWidth || 278;
      const h = this.scopeCanvas.clientHeight || 96;
      const pw = Math.max(2, Math.round(w * dpr));
      const ph = Math.max(2, Math.round(h * dpr));
      if (this.scopeCanvas.width !== pw || this.scopeCanvas.height !== ph) {
        this.scopeCanvas.width = pw;
        this.scopeCanvas.height = ph;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawProbeScope(ctx, w, h, probes);
    }

    this.scopeChips.innerHTML = '';
    probes.forEach((p, idx) => {
      const lastEz = p.ez[p.ez.length - 1] ?? 0;
      const chip = document.createElement('span');
      chip.className = 'lecture-chip';
      chip.title = 'click to remove probe';
      chip.innerHTML = `<span class="lecture-chip-dot" style="background:${p.color}"></span>P${idx + 1} ${lastEz >= 0 ? '+' : '−'}${Math.abs(lastEz).toFixed(2)}`;
      chip.addEventListener('click', () => {
        this.probes.remove(p.id);
        this.persistProbes();
        this.syncScopeVisibility();
        this.host.requestOverlayRedraw();
      });
      this.scopeChips.append(chip);
    });
  }
}
