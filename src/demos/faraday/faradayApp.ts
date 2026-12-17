import { createMaxwellBackend, detectBackendKind } from '../../sim/create';
import type { MaxwellBackend } from '../../sim/types';
import { showWebGPUNotice } from '../../ui';
import { createButton, createSlider } from '../../ui-kit';
import type { CustomDemoHandle } from '../registry';
import { createDemoStage } from '../shared/demoLayout';
import { chooseDemoGrid, defaultStepsPerFrame } from '../shared/grid';
import {
  defaultFaradayPositions,
  evaluateFaradayProbe,
  faradaySources,
  FREQUENCY_BANDS,
  makeFaradayConfig,
  rasterizeFaradayCage,
  type FaradayConfig,
  type FaradayPlacement,
  type FrequencyBand,
} from './faradayPhysics';

export async function mountFaradayDemo(
  root: HTMLElement,
  canvas: HTMLCanvasElement,
): Promise<CustomDemoHandle> {
  const q = new URLSearchParams(location.search);
  const backendKind = await detectBackendKind();
  const grid = chooseDemoGrid('faraday', backendKind);
  const isCapture = q.get('capture') === '1';

  let activeBand: FrequencyBand = FREQUENCY_BANDS[1]; // Wi-Fi 2.4 GHz default
  let cfg: FaradayConfig = makeFaradayConfig(grid, grid, {
    gapRatio: Number(q.get('gap')) >= 0 && q.has('gap') ? Number(q.get('gap')) : 0.16,
    cellsPerLambda: Math.max(18, Math.round(grid * (activeBand.cellsPerLambda / 512))),
    placement: q.get('placement') === 'inside' ? 'inside' : 'outside',
  });
  let viewMode: 'energy' | 'ez' = q.get('view') === 'ez' ? 'ez' : 'energy';
  let paused = false;
  let disposed = false;
  let chrome: { setStatus: (text: string) => void; syncPaused: (paused: boolean) => void } | null = null;

  let backend: MaxwellBackend;
  try {
    backend = await createMaxwellBackend(canvas, {
      width: cfg.width,
      height: cfg.height,
      pml: cfg.pml,
    });
  } catch (err) {
    showWebGPUNotice(root, 'Faraday cage solver could not start.', err instanceof Error ? err.message : String(err));
    return { dispose() {} };
  }

  document.body.dataset.backend = backend.kind;
  document.body.dataset.grid = String(grid);
  const named = backend as MaxwellBackend & { deviceName?: string };
  if (named.deviceName) document.body.dataset.gpu = named.deviceName;

  const applyCage = (resetFields: boolean) => {
    backend.setMaterials(rasterizeFaradayCage(cfg));
    backend.setSources(faradaySources(cfg));
    if (resetFields) backend.resetFields();
  };

  applyCage(true);
  if (!isCapture) {
    backend.step(Math.round(grid * 0.65));
  }

  const stage = createDemoStage(root, canvas);

  // Live phone signal bars + dB telemetry card
  stage.telemetry.innerHTML = `
    <div class="hd-tel-label">Probe signal</div>
    <div class="hd-bars-row">
      <div class="hd-tel-value">— dB</div>
      <div class="hd-bars" aria-label="Signal bars">
        <span class="hd-bar" style="height:26%"></span>
        <span class="hd-bar" style="height:44%"></span>
        <span class="hd-bar" style="height:62%"></span>
        <span class="hd-bar" style="height:80%"></span>
        <span class="hd-bar" style="height:100%"></span>
      </div>
    </div>
    <div class="hd-tel-sub">measuring…</div>
  `;
  const telVal = stage.telemetry.querySelector<HTMLElement>('.hd-tel-value')!;
  const telSub = stage.telemetry.querySelector<HTMLElement>('.hd-tel-sub')!;
  const barEls = [...stage.telemetry.querySelectorAll<HTMLElement>('.hd-bar')];

  const gapRatioNow = () => cfg.gapCells / Math.max(1, cfg.cellsPerLambda);

  const gapSlider = createSlider({
    label: 'Gap',
    min: 0,
    max: 1.6,
    step: 0.02,
    value: gapRatioNow(),
    format: (v) => (v < 0.02 ? 'solid' : `${v.toFixed(2)} λ`),
    onInput: (ratio) => {
      cfg.gapCells = ratio * cfg.cellsPerLambda;
      applyCage(false);
      syncUi();
    },
  });

  const bandSeg = document.createElement('div');
  bandSeg.className = 'hd-seg';
  bandSeg.setAttribute('role', 'group');
  bandSeg.setAttribute('aria-label', 'Frequency band');
  const bandBtns = FREQUENCY_BANDS.map((band) => {
    const b = createButton({
      label: band.label,
      pressed: band.id === activeBand.id,
      onClick: () => {
        activeBand = band;
        const newLambda = Math.max(14, Math.min(72, Math.round(grid * (band.cellsPerLambda / 512))));
        cfg.cellsPerLambda = newLambda;
        if (band.suggestedGapRatio !== undefined) {
          cfg.gapCells = band.suggestedGapRatio * newLambda;
          if (band.id === 'microwave') {
            cfg.placement = 'inside';
            cfg.sourcePos = undefined;
            cfg.probePos = undefined;
          }
        }
        applyCage(false);
        syncUi();
        drawOverlay();
      },
    });
    b.dataset.band = band.id;
    bandSeg.appendChild(b);
    return b;
  });

  const placeSeg = document.createElement('div');
  placeSeg.className = 'hd-seg';
  placeSeg.setAttribute('role', 'group');
  placeSeg.setAttribute('aria-label', 'Source placement');
  const setPlacement = (next: FaradayPlacement) => {
    cfg.placement = next;
    cfg.sourcePos = undefined;
    cfg.probePos = undefined;
    applyCage(true);
    if (!isCapture) backend.step(Math.round(grid * 0.45));
    syncUi();
    drawOverlay();
  };
  const btnOut = createButton({
    label: 'Outside',
    pressed: cfg.placement === 'outside',
    onClick: () => setPlacement('outside'),
  });
  const btnIn = createButton({
    label: 'Inside',
    pressed: cfg.placement === 'inside',
    onClick: () => setPlacement('inside'),
  });
  placeSeg.append(btnOut, btnIn);

  const viewSeg = document.createElement('div');
  viewSeg.className = 'hd-seg';
  viewSeg.setAttribute('role', 'group');
  viewSeg.setAttribute('aria-label', 'Field view');
  const btnInt = createButton({
    label: 'Intensity',
    pressed: viewMode === 'energy',
    onClick: () => {
      viewMode = 'energy';
      syncUi();
    },
  });
  const btnWave = createButton({
    label: 'Wave',
    pressed: viewMode === 'ez',
    onClick: () => {
      viewMode = 'ez';
      syncUi();
    },
  });
  viewSeg.append(btnInt, btnWave);

  stage.dock.append(gapSlider.el, bandSeg, placeSeg, viewSeg);

  let lastProbe = { transmissionDb: -30, signalBars: 0 as 0 | 1 | 2 | 3 | 4 | 5, statusLabel: 'MEASURING' };

  const updateCaption = () => {
    const r = gapRatioNow();
    const physCm = r * activeBand.wavelengthCm;
    const physStr =
      physCm >= 100
        ? `${(physCm / 100).toFixed(2)} m`
        : physCm >= 1
          ? `${physCm.toFixed(1)} cm`
          : `${(physCm * 10).toFixed(1)} mm`;
    if (r < 0.03) {
      stage.setCaption(`Solid metal cage (${activeBand.label}): completely blocks electromagnetic waves — drag probe or open gaps.`);
    } else if (r < 0.32) {
      stage.setCaption(`Gap = ${r.toFixed(2)} λ (≈ ${physStr} at ${activeBand.label}) — much smaller than λ, so the wave dies out across the mesh.`);
    } else if (r < 0.65) {
      stage.setCaption(`Gap = ${r.toFixed(2)} λ (≈ ${physStr}) — near the λ/2 cutoff threshold; energy starts squeezing through the bars.`);
    } else {
      stage.setCaption(`Gap = ${r.toFixed(2)} λ (≈ ${physStr} at ${activeBand.label}) — wider than λ/2, so waves pour right through the cage.`);
    }
  };

  const syncUi = () => {
    const r = Math.min(1.6, Math.max(0, gapRatioNow()));
    gapSlider.setValue(r);
    for (const b of bandBtns) b.setAttribute('aria-pressed', String(b.dataset.band === activeBand.id));
    btnOut.setAttribute('aria-pressed', String(cfg.placement === 'outside'));
    btnIn.setAttribute('aria-pressed', String(cfg.placement === 'inside'));
    btnInt.setAttribute('aria-pressed', String(viewMode === 'energy'));
    btnWave.setAttribute('aria-pressed', String(viewMode === 'ez'));
    updateCaption();
  };

  // Draggable source and probe (trackpad + touch)
  let dragging: 'source' | 'probe' | null = null;
  const cellOfEvent = (e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * cfg.width;
    const y = ((e.clientY - rect.top) / rect.height) * cfg.height;
    const m = cfg.pml + 6;
    return {
      x: Math.max(m, Math.min(cfg.width - m, x)),
      y: Math.max(m, Math.min(cfg.height - m, y)),
    };
  };

  canvas.style.cursor = 'grab';
  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const p = cellOfEvent(e);
    const def = defaultFaradayPositions(cfg);
    const src = cfg.sourcePos ?? def.source;
    const prb = cfg.probePos ?? def.probe;
    const dSrc = Math.hypot(p.x - src.x, p.y - src.y);
    const dPrb = Math.hypot(p.x - prb.x, p.y - prb.y);
    const grabR = Math.max(24, cfg.width * 0.065);
    if (dPrb <= grabR && dPrb <= dSrc) {
      dragging = 'probe';
    } else if (dSrc <= grabR) {
      dragging = 'source';
    } else {
      cfg.probePos = p;
      dragging = 'probe';
      drawOverlay();
    }
    canvas.setPointerCapture(e.pointerId);
    canvas.style.cursor = 'grabbing';
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!dragging || !canvas.hasPointerCapture(e.pointerId)) return;
    const p = cellOfEvent(e);
    if (dragging === 'source') {
      cfg.sourcePos = p;
      backend.setSources(faradaySources(cfg));
    } else {
      cfg.probePos = p;
    }
    drawOverlay();
  };
  const endDrag = (e: PointerEvent) => {
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    dragging = null;
    canvas.style.cursor = 'grab';
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  const drawOverlay = () => {
    const box = stage.layout(1);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const ctx = stage.overlay.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, box.width, box.height);

    const toPx = (x: number, y: number) => ({
      x: (x / cfg.width) * box.width,
      y: (y / cfg.height) * box.height,
    });
    const def = defaultFaradayPositions(cfg);
    const src = toPx((cfg.sourcePos ?? def.source).x, (cfg.sourcePos ?? def.source).y);
    const prb = toPx((cfg.probePos ?? def.probe).x, (cfg.probePos ?? def.probe).y);

    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
    ctx.lineWidth = 1.6;
    for (const r of [8, 15]) {
      ctx.beginPath();
      ctx.arc(src.x, src.y, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.fillStyle = '#e0f2fe';
    ctx.beginPath();
    ctx.arc(src.x, src.y, 4, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = 'rgba(7, 10, 16, 0.78)';
    ctx.beginPath();
    ctx.roundRect(src.x - 36, src.y + 19, 72, 18, 5);
    ctx.fill();
    ctx.fillStyle = '#7dd3fc';
    ctx.fillText(cfg.placement === 'inside' && activeBand.id === 'microwave' ? 'MAGNETRON' : 'TX SOURCE', src.x, src.y + 22);

    const sigColor =
      lastProbe.signalBars >= 4 ? '#34d399' : lastProbe.signalBars >= 2 ? '#fb923c' : '#f87171';
    ctx.strokeStyle = sigColor;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(prb.x, prb.y, 13, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = '#0b1018';
    ctx.strokeStyle = '#eef2f8';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(prb.x - 5.5, prb.y - 8, 11, 16, 2.5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = sigColor;
    ctx.fillRect(prb.x - 3.2, prb.y - 4.8, 6.4, 8.2);

    const dbText = `${lastProbe.transmissionDb >= 0 ? '+' : ''}${lastProbe.transmissionDb.toFixed(0)} dB`;
    ctx.fillStyle = 'rgba(7, 10, 16, 0.82)';
    ctx.beginPath();
    ctx.roundRect(prb.x - 34, prb.y + 17, 68, 18, 5);
    ctx.fill();
    ctx.fillStyle = sigColor;
    ctx.fillText(`RX ${dbText}`, prb.x, prb.y + 20);
    ctx.restore();
  };

  let measuring = false;
  const sampleProbe = async () => {
    if (measuring || disposed) return;
    measuring = true;
    try {
      const energy = await backend.readEnergy();
      const res = evaluateFaradayProbe(energy, cfg);
      lastProbe = res;
      const sign = res.transmissionDb >= 0 ? '+' : '';
      telVal.textContent = `${sign}${res.transmissionDb.toFixed(1)} dB`;
      telVal.style.color =
        res.signalBars >= 4 ? 'var(--status-live)' : res.signalBars >= 2 ? 'var(--accent-warm)' : '#f87171';
      telSub.textContent = `${res.statusLabel} · ${activeBand.freqLabel}`;
      barEls.forEach((el, idx) => {
        el.className = 'hd-bar';
        if (idx < res.signalBars) {
          el.classList.add(res.signalBars >= 4 ? 'on-good' : res.signalBars >= 2 ? 'on-warn' : 'on-bad');
        }
      });
      drawOverlay();
    } catch {
      /* disposed */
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

  const renderNow = () => {
    backend.render({
      mode: viewMode,
      gain: 2.2,
      showMaterials: true,
      cmap: 0,
      lo: -40,
      hi: -9,
    });
  };

  const stepsPerFrame = defaultStepsPerFrame('faraday', backend.kind, grid);
  const gridBadge = `${grid}² ${backend.kind}`;

  if (isCapture) {
    document.body.dataset.capture = '1';
    const api = {
      async warm(steps: number) {
        backend.step(steps);
        await sampleProbe();
      },
      async setGapRatio(r: number) {
        cfg.gapCells = r * cfg.cellsPerLambda;
        applyCage(false);
        syncUi();
      },
      async setView(v: 'energy' | 'ez') {
        viewMode = v;
        syncUi();
      },
      async step(n: number) {
        backend.step(n);
        await sampleProbe();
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
        canvas.removeEventListener('pointerdown', onPointerDown);
        canvas.removeEventListener('pointermove', onPointerMove);
        canvas.removeEventListener('pointerup', endDrag);
        canvas.removeEventListener('pointercancel', endDrag);
        canvas.style.cursor = '';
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
    renderNow();
    tickN++;
    if (tickN % 16 === 0) void sampleProbe();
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
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', endDrag);
      canvas.removeEventListener('pointercancel', endDrag);
      canvas.style.cursor = '';
      backend.dispose();
      stage.dispose();
    },
  };
}
