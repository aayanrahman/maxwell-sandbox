import './beam.css';
import {
  MAX_ELEMENTS,
  MAX_SPACING,
  MIN_ELEMENTS,
  MIN_SPACING,
  beamArrayCenter,
  buildBeamScene,
  clampBeamConfig,
  gratingLobeAngles,
  steeringAngleFromPoint,
  type BeamConfig,
} from './math';
import { drawPolarPlot } from './polar';
import { sourcesFromScene, type Scene } from '../../scene';
import type { MaxwellBackend } from '../../sim/types';

export interface BeamHost {
  getScene(): Scene;
  getBackend(): MaxwellBackend;
  getCanvas(): HTMLCanvasElement;
  replaceScene(next: Scene, resetFields: boolean): void;
  updateSourcesOnly(): void;
  scheduleHash(): void;
  isPointerBlocked(): boolean;
}

/**
 * Interactive cursor-tracking phased-array beam steering controller (?demo=beam).
 * Zero moving parts: updates per-element phase shifts live from pointer/touch position.
 */
export class BeamDemoController {
  private readonly host: BeamHost;
  private readonly panel: HTMLElement;
  private readonly polarCanvas: HTMLCanvasElement;
  private readonly angleEl: HTMLElement;
  private readonly gratingEl: HTMLElement;
  private readonly nInput: HTMLInputElement;
  private readonly nVal: HTMLElement;
  private readonly dInput: HTMLInputElement;
  private readonly dVal: HTMLElement;
  private readonly autoBtn: HTMLButtonElement;
  private readonly cleanBtn: HTMLButtonElement;
  private readonly aliasBtn: HTMLButtonElement;

  private active = false;
  private config: BeamConfig = clampBeamConfig();
  private targetCell: { x: number; y: number } | null = null;
  private sweepPhase = 0;
  private lastTickMs = 0;
  private lastHashMs = 0;

  private readonly onPointerMoveBound: (e: PointerEvent) => void;
  private readonly onPointerDownBound: (e: PointerEvent) => void;

  constructor(root: HTMLElement, host: BeamHost) {
    this.host = host;

    this.panel = document.createElement('aside');
    this.panel.className = 'beam-panel uk-glass uk-auto-hide';
    this.panel.hidden = true;
    this.panel.setAttribute('aria-label', 'Beam steering controls');
    this.panel.innerHTML = `
      <div class="beam-head">
        <span class="beam-title">beam steer</span>
        <span class="beam-angle">0.0°</span>
      </div>
      <div class="beam-polar-wrap">
        <canvas class="beam-polar" width="220" height="136"></canvas>
      </div>
      <div class="beam-grating" hidden></div>
      <div class="beam-controls">
        <div class="beam-row">
          <label><span class="beam-key">N</span>
            <input class="beam-n" type="range" min="${MIN_ELEMENTS}" max="${MAX_ELEMENTS}" step="1" value="12" aria-label="Array elements" />
            <span class="beam-val beam-n-val">12</span>
          </label>
        </div>
        <div class="beam-row">
          <label><span class="beam-key">d/λ</span>
            <input class="beam-d" type="range" min="${MIN_SPACING}" max="${MAX_SPACING}" step="0.05" value="0.50" aria-label="Element spacing in wavelengths" />
            <span class="beam-val beam-d-val">0.50λ</span>
          </label>
        </div>
        <div class="beam-btns">
          <button class="beam-btn beam-clean" type="button">0.5λ</button>
          <button class="beam-btn beam-alias" type="button">1.1λ</button>
          <button class="beam-btn beam-auto" type="button" aria-pressed="true">auto</button>
        </div>
      </div>
      <p class="beam-caption">no moving parts · 5G &amp; Starlink</p>
    `;
    root.append(this.panel);

    this.polarCanvas = this.panel.querySelector<HTMLCanvasElement>('.beam-polar')!;
    this.angleEl = this.panel.querySelector<HTMLElement>('.beam-angle')!;
    this.gratingEl = this.panel.querySelector<HTMLElement>('.beam-grating')!;
    this.nInput = this.panel.querySelector<HTMLInputElement>('.beam-n')!;
    this.nVal = this.panel.querySelector<HTMLElement>('.beam-n-val')!;
    this.dInput = this.panel.querySelector<HTMLInputElement>('.beam-d')!;
    this.dVal = this.panel.querySelector<HTMLElement>('.beam-d-val')!;
    this.autoBtn = this.panel.querySelector<HTMLButtonElement>('.beam-auto')!;
    this.cleanBtn = this.panel.querySelector<HTMLButtonElement>('.beam-clean')!;
    this.aliasBtn = this.panel.querySelector<HTMLButtonElement>('.beam-alias')!;

    this.nInput.addEventListener('input', () => {
      this.config = clampBeamConfig({ ...this.config, elements: Number(this.nInput.value) });
      this.rebuildGeometry(false);
    });
    this.dInput.addEventListener('input', () => {
      this.config = clampBeamConfig({ ...this.config, spacingLambda: Number(this.dInput.value) });
      this.rebuildGeometry(false);
    });
    this.cleanBtn.addEventListener('click', () => {
      this.config = clampBeamConfig({ ...this.config, spacingLambda: 0.5 });
      this.rebuildGeometry(false);
    });
    this.aliasBtn.addEventListener('click', () => {
      this.config = clampBeamConfig({ ...this.config, spacingLambda: 1.1 });
      this.rebuildGeometry(false);
    });
    this.autoBtn.addEventListener('click', () => {
      this.config.autoSweep = !this.config.autoSweep;
      if (this.config.autoSweep) this.targetCell = null;
      this.syncReadout();
      this.persistBeamMeta();
    });

    this.onPointerMoveBound = (e: PointerEvent) => this.handlePointer(e, false);
    this.onPointerDownBound = (e: PointerEvent) => this.handlePointer(e, true);

    const canvas = host.getCanvas();
    canvas.addEventListener('pointermove', this.onPointerMoveBound);
    canvas.addEventListener('pointerdown', this.onPointerDownBound);
  }

  isActive(): boolean {
    return this.active;
  }

  /** Called whenever a scene is loaded or applied. Activates if preset === 'beam'. */
  syncWithScene(scene: Scene) {
    const on = scene.params.preset === 'beam';
    this.active = on;
    this.panel.hidden = !on;
    if (!on) return;
    const saved = scene.params.beam;
    this.config = clampBeamConfig({
      elements: saved?.elements ?? (scene.sources.length >= MIN_ELEMENTS ? scene.sources.length : 12),
      spacingLambda: saved?.spacingLambda ?? 0.5,
      steerDeg: scene.params.steerDeg ?? 0,
      autoSweep: saved?.autoSweep ?? true,
      reflector: saved?.reflector ?? scene.shapes.length > 0,
    });
    this.syncReadout();
    this.renderPolar();
  }

  /** Called once per animation frame from the main loop. */
  tick(nowMs: number, paused: boolean) {
    if (!this.active) return;
    if (this.lastTickMs === 0) this.lastTickMs = nowMs;
    const dtSec = Math.min(0.1, Math.max(0, (nowMs - this.lastTickMs) / 1000));
    this.lastTickMs = nowMs;

    if (this.config.autoSweep && !paused) {
      // Cap per-frame sweep step so low-FPS backends never jump large phase steps in 4 FDTD steps.
      const sweepDt = Math.min(0.02, dtSec);
      this.sweepPhase += sweepDt * 0.9;
      const deg = Math.sin(this.sweepPhase) * 44;
      this.applySteerAngle(deg, false);
    }
  }

  /** Draw array elements, aim line, and grating lobe rays onto the 2D overlay canvas. */
  drawOverlay(ctx: CanvasRenderingContext2D, width: number, height: number) {
    if (!this.active) return;
    const scene = this.host.getScene();
    const gw = scene.grid.width;
    const gh = scene.grid.height;
    const sx = width / gw;
    const sy = height / gh;
    const center = beamArrayCenter(gw, gh);
    const cx = (center.x + 0.5) * sx;
    const cy = (center.y + 0.5) * sy;

    const rayLen = Math.hypot(width - cx, height * 0.65);

    // Grating lobe warning rays
    const gratings = gratingLobeAngles(this.config.spacingLambda, this.config.steerDeg);
    if (gratings.length > 0) {
      ctx.save();
      ctx.strokeStyle = 'rgba(248, 113, 113, 0.72)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 5]);
      for (const gDeg of gratings) {
        const rad = (gDeg * Math.PI) / 180;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(cx + Math.cos(rad) * rayLen, cy + Math.sin(rad) * rayLen);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Main-lobe aim ray
    const rad = (this.config.steerDeg * Math.PI) / 180;
    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(rad) * rayLen, cy + Math.sin(rad) * rayLen);
    ctx.stroke();
    ctx.restore();

    // Target reticle when tracking pointer
    if (this.targetCell && !this.config.autoSweep) {
      const tx = (this.targetCell.x + 0.5) * sx;
      const ty = (this.targetCell.y + 0.5) * sy;
      ctx.save();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(tx, ty, 7, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Array element dots
    ctx.save();
    for (const src of scene.sources) {
      const ex = (src.x + 0.5) * sx;
      const ey = (src.y + 0.5) * sy;
      ctx.fillStyle = '#38bdf8';
      ctx.strokeStyle = '#090d14';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(ex, ey, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Programmatically set steering angle (useful for tests/capture scripts). */
  setSteerDeg(deg: number, stopAuto = true) {
    if (stopAuto) this.config.autoSweep = false;
    this.applySteerAngle(deg, true);
  }

  setSpacing(spacingLambda: number) {
    this.config = clampBeamConfig({ ...this.config, spacingLambda });
    this.rebuildGeometry(false);
  }

  setElements(elements: number) {
    this.config = clampBeamConfig({ ...this.config, elements });
    this.rebuildGeometry(false);
  }

  dispose() {
    const canvas = this.host.getCanvas();
    canvas.removeEventListener('pointermove', this.onPointerMoveBound);
    canvas.removeEventListener('pointerdown', this.onPointerDownBound);
    this.panel.remove();
  }

  private handlePointer(e: PointerEvent, isDown: boolean) {
    if (!this.active) return;
    if (this.host.isPointerBlocked() && isDown) return;
    if (!isDown && e.pointerType === 'touch' && e.buttons === 0) return;

    const canvas = this.host.getCanvas();
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const scene = this.host.getScene();
    const x = ((e.clientX - rect.left) / rect.width) * scene.grid.width - 0.5;
    const y = ((e.clientY - rect.top) / rect.height) * scene.grid.height - 0.5;
    const center = beamArrayCenter(scene.grid.width, scene.grid.height);
    const deg = steeringAngleFromPoint(center.x, center.y, x, y);

    this.targetCell = { x, y };
    this.config.autoSweep = false;
    this.applySteerAngle(deg, true);
  }

  private applySteerAngle(deg: number, maybePersist: boolean) {
    const clamped = Math.max(-75, Math.min(75, deg));
    this.config.steerDeg = clamped;
    const scene = this.host.getScene();
    scene.params.steerDeg = clamped;
    this.persistBeamMeta(false);
    this.host.getBackend().setSources(sourcesFromScene(scene));
    this.host.updateSourcesOnly();
    this.syncReadout();
    this.renderPolar();
    if (maybePersist) {
      const now = performance.now();
      if (now - this.lastHashMs > 400) {
        this.lastHashMs = now;
        this.host.scheduleHash();
      }
    }
  }

  private rebuildGeometry(resetFields: boolean) {
    const cur = this.host.getScene();
    const next = buildBeamScene(cur.grid.width, cur.grid.height, this.config);
    next.params.view = cur.params.view;
    next.params.stepsPerFrame = cur.params.stepsPerFrame;
    next.params.gain = cur.params.gain;
    if (cur.params.lecture) next.params.lecture = cur.params.lecture;
    this.host.replaceScene(next, resetFields);
    this.syncReadout();
    this.renderPolar();
  }

  private persistBeamMeta(schedule = true) {
    const scene = this.host.getScene();
    scene.params.beam = {
      elements: this.config.elements,
      spacingLambda: this.config.spacingLambda,
      autoSweep: this.config.autoSweep,
      reflector: this.config.reflector,
    };
    if (schedule) this.host.scheduleHash();
  }

  private syncReadout() {
    const deg = this.config.steerDeg;
    const sign = deg > 0.05 ? '+' : deg < -0.05 ? '−' : '';
    this.angleEl.textContent = `${sign}${Math.abs(deg).toFixed(1)}°`;

    this.nInput.value = String(this.config.elements);
    this.nVal.textContent = String(this.config.elements);
    this.dInput.value = this.config.spacingLambda.toFixed(2);
    this.dVal.textContent = `${this.config.spacingLambda.toFixed(2)}λ`;

    this.autoBtn.setAttribute('aria-pressed', this.config.autoSweep ? 'true' : 'false');
    this.cleanBtn.setAttribute('aria-pressed', Math.abs(this.config.spacingLambda - 0.5) < 0.02 ? 'true' : 'false');
    this.aliasBtn.setAttribute('aria-pressed', this.config.spacingLambda > 0.55 ? 'true' : 'false');

    const gratings = gratingLobeAngles(this.config.spacingLambda, this.config.steerDeg);
    if (gratings.length > 0) {
      const list = gratings
        .map((a) => `${a >= 0 ? '+' : '−'}${Math.abs(a).toFixed(0)}°`)
        .join(', ');
      this.gratingEl.hidden = false;
      this.gratingEl.textContent = `grating lobe ${list} (d > λ/2)`;
    } else if (this.config.spacingLambda > 0.5) {
      this.gratingEl.hidden = false;
      this.gratingEl.textContent = `d > λ/2 · steer wider for grating lobe`;
    } else {
      this.gratingEl.hidden = true;
    }
  }

  private renderPolar() {
    const ctx = this.polarCanvas.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.polarCanvas.clientWidth || 220;
    const h = this.polarCanvas.clientHeight || 136;
    const pw = Math.max(2, Math.round(w * dpr));
    const ph = Math.max(2, Math.round(h * dpr));
    if (this.polarCanvas.width !== pw || this.polarCanvas.height !== ph) {
      this.polarCanvas.width = pw;
      this.polarCanvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawPolarPlot(ctx, w, h, {
      elements: this.config.elements,
      spacingLambda: this.config.spacingLambda,
      steerDeg: this.config.steerDeg,
      dark: true,
    });
  }
}
