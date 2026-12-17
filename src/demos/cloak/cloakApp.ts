import { omegaFromCellsPerLambda } from '../../sim/constants';
import { detectBackendKind } from '../../sim/create';
import { showWebGPUNotice } from '../../ui';
import { createButton, createSlider } from '../../ui-kit';
import type { CustomDemoHandle } from '../registry';
import { createDemoStage } from '../shared/demoLayout';
import { chooseDemoGrid, defaultStepsPerFrame } from '../shared/grid';
import { createCloakBackend, type CloakBackend } from './cloakBackend';
import { makeCloakParams, type CloakGeometry, type CloakParams } from './cloakPhysics';

type CloakMode = 'split' | 'on' | 'off';

export async function mountCloakDemo(
  root: HTMLElement,
  canvas: HTMLCanvasElement,
): Promise<CustomDemoHandle> {
  const q = new URLSearchParams(location.search);
  const backendKind = await detectBackendKind();
  const grid = chooseDemoGrid('cloak', backendKind);
  let mode: CloakMode =
    q.get('mode') === 'on' || q.get('mode') === 'off' || q.get('mode') === 'split'
      ? (q.get('mode') as CloakMode)
      : 'split';
  let detune = 1.0;
  let viewMode: 'ez' | 'energy' = q.get('view') === 'energy' ? 'energy' : 'ez';
  let paused = false;
  let disposed = false;
  let chrome: { setStatus: (text: string) => void; syncPaused: (paused: boolean) => void } | null = null;

  let params: CloakParams = makeCloakParams(grid, grid, { mode, detune });
  let backend: CloakBackend;
  try {
    backend = await createCloakBackend(canvas, params);
  } catch (err) {
    showWebGPUNotice(root, 'Invisibility cloak solver could not start.', err instanceof Error ? err.message : String(err));
    return { dispose() {} };
  }

  document.body.dataset.backend = backend.kind;
  document.body.dataset.grid = String(grid);
  if (backend.deviceName) document.body.dataset.gpu = backend.deviceName;

  const isCapture = q.get('capture') === '1';
  if (!isCapture) {
    // Pre-warm so wavefronts fill the entire viewport cleanly past the cylinder on first painted frame
    backend.step(Math.round(grid * 1.85));
  }

  const stage = createDemoStage(root, canvas);
  stage.telemetry.innerHTML = `
    <div class="hd-tel-label">Downstream wave</div>
    <div class="hd-tel-value">—</div>
    <div class="hd-tel-sub">warming up…</div>
  `;
  const telLabel = stage.telemetry.querySelector<HTMLElement>('.hd-tel-label')!;
  const telValue = stage.telemetry.querySelector<HTMLElement>('.hd-tel-value')!;
  const telSub = stage.telemetry.querySelector<HTMLElement>('.hd-tel-sub')!;

  // Controls dock built from src/ui-kit components
  const modeSeg = document.createElement('div');
  modeSeg.className = 'hd-seg';
  modeSeg.setAttribute('role', 'group');
  modeSeg.setAttribute('aria-label', 'Cloak mode');

  const btnSplit = createButton({ label: 'Split', pressed: mode === 'split', onClick: () => applyMode('split') });
  const btnOn = createButton({ label: 'Cloak ON', pressed: mode === 'on', onClick: () => applyMode('on') });
  const btnOff = createButton({ label: 'Cloak OFF', pressed: mode === 'off', onClick: () => applyMode('off') });
  modeSeg.append(btnSplit, btnOn, btnOff);

  const detuneSlider = createSlider({
    label: 'Freq',
    min: 0.6,
    max: 1.5,
    step: 0.02,
    value: detune,
    format: (v) => (Math.abs(v - 1) < 0.015 ? '1.00 f₀' : `${v.toFixed(2)} f₀`),
    onInput: (v) => {
      detune = Math.abs(v - 1) < 0.03 ? 1.0 : v;
      if (detune === 1.0) detuneSlider.setValue(1.0);
      params = makeCloakParams(grid, grid, { mode, detune });
      backend.setSourceOmega(omegaFromCellsPerLambda(params.sourceLambda));
      syncUi();
    },
  });

  const viewSeg = document.createElement('div');
  viewSeg.className = 'hd-seg';
  viewSeg.setAttribute('role', 'group');
  viewSeg.setAttribute('aria-label', 'Field view');

  const btnWave = createButton({
    label: 'Wave',
    pressed: viewMode === 'ez',
    onClick: () => {
      viewMode = 'ez';
      syncUi();
    },
  });
  const btnInt = createButton({
    label: 'Intensity',
    pressed: viewMode === 'energy',
    onClick: () => {
      viewMode = 'energy';
      syncUi();
    },
  });
  viewSeg.append(btnWave, btnInt);

  stage.dock.append(modeSeg, detuneSlider.el, viewSeg);

  const updateCaption = () => {
    const detuned = Math.abs(detune - 1) > 0.08;
    if (mode === 'split') {
      stage.setCaption(
        detuned
          ? `Detuned (${detune.toFixed(2)} f₀): the narrowband metamaterial cloak loses phase match and casts a shadow.`
          : 'Same metal cylinder, same wave — top casts a dark shadow; bottom cloak bends the wave around it.',
      );
    } else if (mode === 'on') {
      stage.setCaption(
        detuned
          ? `Detuned (${detune.toFixed(2)} f₀): metamaterial cloaks only work near one design frequency.`
          : 'Cloak ON — the graded metamaterial shell guides the wave around the metal cylinder and reforms it downstream.',
      );
    } else {
      stage.setCaption('Cloak OFF — the bare metal cylinder scatters ripples backward and leaves a dark shadow behind it.');
    }
  };

  const syncUi = () => {
    btnSplit.setAttribute('aria-pressed', String(mode === 'split'));
    btnOn.setAttribute('aria-pressed', String(mode === 'on'));
    btnOff.setAttribute('aria-pressed', String(mode === 'off'));
    btnWave.setAttribute('aria-pressed', String(viewMode === 'ez'));
    btnInt.setAttribute('aria-pressed', String(viewMode === 'energy'));
    updateCaption();
  };

  const applyMode = (nextMode: CloakMode) => {
    const wasSplit = mode === 'split';
    const isSplit = nextMode === 'split';
    mode = nextMode;
    smoothOff = 0;
    smoothOn = 0;
    params = makeCloakParams(grid, grid, { mode, detune });
    backend.setParams(params, wasSplit !== isSplit);
    if (wasSplit !== isSplit && !isCapture) {
      backend.step(Math.round(grid * 1.85));
    }
    syncUi();
    drawOverlay();
    if (!isCapture) void measureLive();
  };

  const onCanvasTap = (e: PointerEvent) => {
    if (e.button !== 0 || mode === 'split') return;
    applyMode(mode === 'on' ? 'off' : 'on');
  };
  canvas.addEventListener('pointerdown', onCanvasTap);

  const drawOverlay = () => {
    const box = stage.layout(1);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const ctx = stage.overlay.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, box.width, box.height);

    const pml = params.pml;
    const span = grid - 2 * pml - 1;
    const toScreen = (cx: number, cy: number) => ({
      x: ((cx - pml) / span) * box.width,
      y: ((cy - pml) / span) * box.height,
    });

    const pill = (text: string, x: number, y: number, accent = false) => {
      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      const padX = 9;
      const tw = ctx.measureText(text).width;
      const w = tw + padX * 2;
      const h = 22;
      ctx.fillStyle = accent ? 'rgba(56, 189, 248, 0.18)' : 'rgba(9, 13, 20, 0.72)';
      ctx.strokeStyle = accent ? 'rgba(56, 189, 248, 0.55)' : 'rgba(255, 255, 255, 0.16)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = accent ? '#7dd3fc' : '#d5deec';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, x + padX, y + h / 2 + 0.5);
    };

    if (mode === 'split') {
      const midY = toScreen(0, params.dividerY ?? grid / 2).y;
      pill('CLOAK OFF · BARE METAL', 16, Math.max(66, midY * 0.16), false);
      pill('CLOAK ON · PENDRY SHELL', 16, midY + 14, true);
    } else {
      const obj = params.objects[0];
      const c = toScreen(obj.cx, obj.cy);
      const r2px = (obj.r2 / span) * box.width;
      ctx.font = '500 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = 'rgba(226, 234, 245, 0.72)';
      ctx.textAlign = 'center';
      ctx.fillText(
        mode === 'on' ? 'TRANSFORMED SHELL (R₁ → R₂)' : 'BARE PEC CYLINDER (TAP TO CLOAK)',
        c.x,
        c.y - r2px - 12,
      );
      ctx.textAlign = 'left';

      const arrowX = Math.max(18, toScreen(params.pml + 14, grid / 2).x);
      const arrowY = box.height * 0.5;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(arrowX, arrowY);
      ctx.lineTo(arrowX + 26, arrowY);
      ctx.lineTo(arrowX + 20, arrowY - 5);
      ctx.moveTo(arrowX + 26, arrowY);
      ctx.lineTo(arrowX + 20, arrowY + 5);
      ctx.stroke();
    }
  };

  let measuring = false;
  let smoothOff = 0;
  let smoothOn = 0;

  const measureLive = async () => {
    if (measuring || disposed) return;
    measuring = true;
    try {
      const ez = await backend.readEz();
      const rmsBox = (x0: number, x1: number, y0: number, y1: number) => {
        let s = 0;
        let c = 0;
        const ix0 = Math.max(params.pml, Math.floor(x0));
        const ix1 = Math.min(grid - params.pml - 1, Math.ceil(x1));
        const iy0 = Math.max(params.pml, Math.floor(y0));
        const iy1 = Math.min(grid - params.pml - 1, Math.ceil(y1));
        for (let y = iy0; y <= iy1; y++) {
          const row = y * grid;
          for (let x = ix0; x <= ix1; x++) {
            const v = ez[row + x];
            s += v * v;
            c++;
          }
        }
        return c > 0 ? Math.sqrt(s / c) : 0;
      };

      const sourceX = Math.max(params.pml + 8, Math.round(grid * 0.14));
      const shadowRms = (obj: CloakGeometry) => {
        const dx0 = obj.cx + obj.r2 + 4;
        const dx1 = Math.min(grid - params.pml - 8, obj.cx + obj.r2 + Math.max(24, params.sourceLambda * 2.4));
        return rmsBox(dx0, dx1, obj.cy - obj.r1 * 1.1, obj.cy + obj.r1 * 1.1);
      };

      if (mode === 'split' && params.objects.length === 2) {
        const offRms = shadowRms(params.objects[0]);
        const onRms = shadowRms(params.objects[1]);
        // Reference amplitude from the clean incident wave just ahead of the cloaked cylinder
        const refRms = rmsBox(
          sourceX + 10,
          Math.max(sourceX + 24, params.objects[1].cx - params.objects[1].r2 - 6),
          params.objects[1].cy - params.objects[1].r1,
          params.objects[1].cy + params.objects[1].r1,
        );
        if (refRms < 0.015 || onRms < 0.005) return;
        const offFill = Math.min(1.15, offRms / refRms);
        const onFill = Math.min(1.15, onRms / refRms);
        smoothOff = smoothOff === 0 ? offFill : smoothOff * 0.65 + offFill * 0.35;
        smoothOn = smoothOn === 0 ? onFill : smoothOn * 0.65 + onFill * 0.35;
        const gainDb = 20 * Math.log10(Math.max(smoothOn, 0.02) / Math.max(smoothOff, 0.02));
        telLabel.textContent = 'Shadow recovery';
        telValue.textContent = `${gainDb >= 0 ? '+' : ''}${gainDb.toFixed(1)} dB`;
        telValue.style.color = gainDb > 2.5 ? 'var(--status-live)' : 'var(--accent-warm)';
        telSub.textContent = `Cloaked ${Math.round(smoothOn * 100)}% vs Bare ${Math.round(smoothOff * 100)}%`;
      } else {
        const obj = params.objects[0];
        const behind = shadowRms(obj);
        const refTop = rmsBox(
          obj.cx + obj.r2 + 4,
          Math.min(grid - params.pml - 8, obj.cx + obj.r2 + Math.max(24, params.sourceLambda * 2.4)),
          params.pml + 10,
          Math.max(params.pml + 16, obj.cy - obj.r2 - 8),
        );
        const refBot = rmsBox(
          obj.cx + obj.r2 + 4,
          Math.min(grid - params.pml - 8, obj.cx + obj.r2 + Math.max(24, params.sourceLambda * 2.4)),
          Math.min(grid - params.pml - 16, obj.cy + obj.r2 + 8),
          grid - params.pml - 10,
        );
        const ref = Math.max(refTop, refBot);
        if (ref < 0.015) return;
        const fill = Math.min(1.15, behind / ref);
        telLabel.textContent = mode === 'on' ? 'Downstream wave' : 'Shadow behind metal';
        telValue.textContent = `${Math.round(fill * 100)}%`;
        telValue.style.color =
          fill > 0.62 ? 'var(--status-live)' : fill > 0.45 ? 'var(--accent-warm)' : '#f87171';
        telSub.textContent =
          mode === 'on'
            ? Math.abs(detune - 1) > 0.08
              ? `Detuned (${detune.toFixed(2)} f₀) · narrowband loss`
              : 'Wavefronts reformed · minimal shadow'
            : 'Bare PEC cylinder · strong backscatter';
      }
    } catch {
      /* disposed mid-read */
    } finally {
      measuring = false;
    }
  };

  syncUi();
  const onResize = () => {
    stage.layout(1);
    backend.resize();
    drawOverlay();
  };
  window.addEventListener('resize', onResize);
  onResize();

  const stepsPerFrame = defaultStepsPerFrame('cloak', backend.kind, grid);
  const gridBadge = `${grid}² ${backend.kind}`;

  if (isCapture) {
    document.body.dataset.capture = '1';
    const api = {
      async warm(steps: number) {
        backend.step(steps);
        await measureLive();
        drawOverlay();
      },
      async setMode(next: CloakMode) {
        applyMode(next);
        drawOverlay();
      },
      async setDetune(d: number) {
        detune = d;
        detuneSlider.setValue(d);
        params = makeCloakParams(grid, grid, { mode, detune });
        backend.setSourceOmega(omegaFromCellsPerLambda(params.sourceLambda));
        syncUi();
      },
      async step(n: number) {
        backend.step(n);
        await measureLive();
        drawOverlay();
      },
    };
    (window as unknown as { __heroDemo: typeof api }).__heroDemo = api;
    drawOverlay();
    document.body.dataset.ready = '1';
    return {
      isPaused: () => paused,
      togglePause: () => {
        paused = !paused;
        chrome?.syncPaused(paused);
        return paused;
      },
      setChrome: (c) => {
        chrome = c;
        c.setStatus(gridBadge);
      },
      dispose() {
        disposed = true;
        window.removeEventListener('resize', onResize);
        canvas.removeEventListener('pointerdown', onCanvasTap);
        backend.dispose();
        stage.dispose();
      },
    };
  }

  let raf = 0;
  let frames = 0;
  let lastT = performance.now();
  let tickN = 0;
  let liveSteps = stepsPerFrame;

  const loop = (now: number) => {
    if (disposed) return;
    frames++;
    if (now - lastT > 500) {
      const fps = (frames * 1000) / (now - lastT);
      frames = 0;
      lastT = now;
      document.body.dataset.fps = fps.toFixed(1);
      chrome?.setStatus(`${fps.toFixed(0)} fps · ${gridBadge}`);
      if (fps < 22 && liveSteps > 2) liveSteps--;
      else if (fps > 52 && liveSteps < stepsPerFrame) liveSteps++;
    }
    if (!paused) {
      backend.step(liveSteps);
    }
    backend.render({ mode: viewMode, showShell: true, hi: 0.115 });
    tickN++;
    if (tickN === 1 || tickN % 10 === 0) void measureLive();
    if (!document.body.dataset.ready) document.body.dataset.ready = '1';
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);

  return {
    isPaused: () => paused,
    togglePause: () => {
      paused = !paused;
      chrome?.syncPaused(paused);
      return paused;
    },
    setChrome(c) {
      chrome = c;
      c.setStatus(gridBadge);
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      canvas.removeEventListener('pointerdown', onCanvasTap);
      backend.dispose();
      stage.dispose();
    },
  };
}
