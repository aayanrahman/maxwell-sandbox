import { detectBackendKind } from '../../sim/create';
import { showWebGPUNotice } from '../../ui';
import { createButton, createSlider } from '../../ui-kit';
import type { CustomDemoHandle } from '../registry';
import { createDemoStage } from '../shared/demoLayout';
import { chooseDemoGrid, defaultStepsPerFrame } from '../shared/grid';
import { createStealthBackend, type StealthBackend } from './stealthBackend';
import { makeStealthConfig, type RcsSummary, type StealthSceneConfig } from './stealthPhysics';
import type { TargetKind } from './stealthShapes';

type TargetMode = 'auto' | 'stealth' | 'cow';

export async function mountStealthDemo(
  root: HTMLElement,
  canvas: HTMLCanvasElement,
): Promise<CustomDemoHandle> {
  const q = new URLSearchParams(location.search);
  const backendKind = await detectBackendKind();
  const grid = chooseDemoGrid('stealth', backendKind);
  const isCapture = q.get('capture') === '1';

  let mode: TargetMode =
    q.get('target') === 'cow' ? 'cow' : q.get('target') === 'stealth' ? 'stealth' : 'auto';
  let activeTarget: TargetKind = mode === 'cow' ? 'cow' : 'stealth';
  let yawDeg = Number.isFinite(Number(q.get('yaw'))) ? Math.max(-60, Math.min(90, Number(q.get('yaw')))) : 0;
  let viewMode: 'scattered' | 'total' = q.get('view') === 'total' ? 'total' : 'scattered';
  let paused = false;
  let disposed = false;
  let chrome: { setStatus: (text: string) => void; syncPaused: (paused: boolean) => void } | null = null;

  let cfg: StealthSceneConfig = makeStealthConfig(grid, grid, { target: activeTarget, yawDeg });
  let backend: StealthBackend;
  try {
    backend = await createStealthBackend(canvas, cfg);
  } catch (err) {
    showWebGPUNotice(root, 'Radar cross-section solver could not start.', err instanceof Error ? err.message : String(err));
    return { dispose() {} };
  }

  document.body.dataset.backend = backend.kind;
  document.body.dataset.grid = String(grid);
  if (backend.deviceName) document.body.dataset.gpu = backend.deviceName;

  const stage = createDemoStage(root, canvas);
  stage.telemetry.classList.add('hd-polar-card');
  stage.telemetry.innerHTML = `
    <div class="hd-tel-label">Live Bistatic RCS (dBλ)</div>
    <canvas class="hd-polar-canvas" width="220" height="220" aria-label="Bistatic radar cross-section polar plot"></canvas>
    <div class="hd-rcs-compare">
      <div class="hd-rcs-row">
        <span><span class="hd-dot" style="background:#38bdf8"></span>Stealth (180°)</span>
        <strong class="hd-rcs-jet">—</strong>
      </div>
      <div class="hd-rcs-row">
        <span><span class="hd-dot" style="background:#fb923c"></span>Cow (180°)</span>
        <strong class="hd-rcs-cow">—</strong>
      </div>
      <div class="hd-rcs-verdict" hidden></div>
    </div>
  `;
  const polarCanvas = stage.telemetry.querySelector<HTMLCanvasElement>('.hd-polar-canvas')!;
  const jetValEl = stage.telemetry.querySelector<HTMLElement>('.hd-rcs-jet')!;
  const cowValEl = stage.telemetry.querySelector<HTMLElement>('.hd-rcs-cow')!;
  const verdictEl = stage.telemetry.querySelector<HTMLElement>('.hd-rcs-verdict')!;

  // Saved curves for side-by-side overlay on the polar plot
  let jetSummary: RcsSummary | null = null;
  let cowSummary: RcsSummary | null = null;

  // Build ui-kit controls dock
  const targetSeg = document.createElement('div');
  targetSeg.className = 'hd-seg';
  targetSeg.setAttribute('role', 'group');
  targetSeg.setAttribute('aria-label', 'Radar target');

  const btnAuto = createButton({ label: 'Auto A/B', pressed: mode === 'auto', onClick: () => selectMode('auto') });
  const btnJet = createButton({ label: 'Stealth Jet', pressed: mode === 'stealth', onClick: () => selectMode('stealth') });
  const btnCow = createButton({ label: 'Cow', pressed: mode === 'cow', onClick: () => selectMode('cow') });
  targetSeg.append(btnAuto, btnJet, btnCow);

  const yawSlider = createSlider({
    label: 'Yaw',
    min: -60,
    max: 90,
    step: 1,
    value: yawDeg,
    format: (v) => `${Math.round(v)}°`,
    onInput: (v) => {
      yawDeg = Math.round(v);
      if (mode === 'auto') mode = activeTarget;
      applyTarget(activeTarget, true);
      syncUi();
    },
  });

  const viewSeg = document.createElement('div');
  viewSeg.className = 'hd-seg';
  viewSeg.setAttribute('role', 'group');
  viewSeg.setAttribute('aria-label', 'Field view');
  const btnScat = createButton({
    label: 'Scattered',
    pressed: viewMode === 'scattered',
    onClick: () => {
      viewMode = 'scattered';
      syncUi();
    },
  });
  const btnTot = createButton({
    label: 'Total',
    pressed: viewMode === 'total',
    onClick: () => {
      viewMode = 'total';
      syncUi();
    },
  });
  viewSeg.append(btnScat, btnTot);

  const fireBtn = createButton({
    label: 'Fire Pulse',
    variant: 'accent',
    onClick: () => {
      backend.triggerPulse();
      stepsSincePulse = 0;
    },
  });

  const link3dBtn = createButton({
    label: '3D View →',
    title: 'Open the 3D FDTD EM wind tunnel (?mode=cow)',
    onClick: () => {
      const t = activeTarget === 'stealth' ? 'jet' : 'cow';
      window.location.href = `?mode=cow&target=${t}`;
    },
  });

  stage.dock.append(targetSeg, yawSlider.el, viewSeg, fireBtn, link3dBtn);

  let stepsSincePulse = 0;
  // Enough steps for pulse to hit target, scatter across probe ring, and clear cleanly
  const pulseCycleSteps = Math.round(grid * 2.55);

  const applyTarget = (target: TargetKind, clearOpposite = false) => {
    activeTarget = target;
    cfg = makeStealthConfig(grid, grid, { target, yawDeg });
    backend.setConfig(cfg, true);
    stepsSincePulse = 0;
    if (!isCapture) {
      const jump = Math.round(grid * 0.42);
      backend.step(jump);
      stepsSincePulse = jump;
    }
    if (clearOpposite && target === 'stealth') jetSummary = null;
    if (clearOpposite && target === 'cow') cowSummary = null;
    drawOverlay();
  };

  const selectMode = (next: TargetMode) => {
    mode = next;
    if (next === 'stealth') applyTarget('stealth');
    else if (next === 'cow') applyTarget('cow');
    else applyTarget('stealth');
    syncUi();
  };

  const updateCaption = () => {
    if (activeTarget === 'stealth') {
      if (Math.abs(yawDeg) <= 10) {
        stage.setCaption(
          'Stealth jet (nose-on): flat swept facets bounce the radar pulse sideways — leaving a dark null back at the receiver.',
        );
      } else {
        stage.setCaption(
          `Stealth jet rotated ${yawDeg}°: watch the specular reflection lobes swing as each flat facet aligns with the radar.`,
        );
      }
    } else {
      stage.setCaption(
        'Holstein cow: curved hydrated tissue reflects the radar pulse straight back to the receiver.',
      );
    }
  };

  const syncUi = () => {
    btnAuto.setAttribute('aria-pressed', String(mode === 'auto'));
    btnJet.setAttribute('aria-pressed', String(mode === 'stealth'));
    btnCow.setAttribute('aria-pressed', String(mode === 'cow'));
    btnScat.setAttribute('aria-pressed', String(viewMode === 'scattered'));
    btnTot.setAttribute('aria-pressed', String(viewMode === 'total'));
    yawSlider.setValue(yawDeg);
    updateCaption();
  };

  const drawPolar = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = polarCanvas.clientWidth || 220;
    const cssH = polarCanvas.clientHeight || 220;
    const pw = Math.max(2, Math.floor(cssW * dpr));
    const ph = Math.max(2, Math.floor(cssH * dpr));
    if (polarCanvas.width !== pw || polarCanvas.height !== ph) {
      polarCanvas.width = pw;
      polarCanvas.height = ph;
    }
    const ctx = polarCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const cx = cssW / 2;
    const cy = cssH / 2;
    const maxR = Math.min(cx, cy) - 20;
    const dbMin = -25;
    const dbMax = 15;
    const dbToR = (db: number) => {
      const t = Math.max(0, Math.min(1, (db - dbMin) / (dbMax - dbMin)));
      return t * maxR;
    };

    // Concentric dB rings
    ctx.lineWidth = 1;
    ctx.font = '500 9px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const db of [-15, -5, 5, 15]) {
      const r = dbToR(db);
      ctx.strokeStyle = db === 15 ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.08)';
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      if (db !== 15) {
        ctx.fillStyle = 'rgba(148,163,184,0.55)';
        ctx.fillText(`${db > 0 ? '+' : ''}${db}`, cx, cy - r + 7);
      }
    }

    // Radial spokes
    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    for (let deg = 0; deg < 360; deg += 45) {
      const rad = (deg * Math.PI) / 180;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + maxR * Math.cos(rad), cy + maxR * Math.sin(rad));
      ctx.stroke();
    }

    // Highlight the monostatic backscatter axis (180 deg, left = back to radar)
    ctx.strokeStyle = 'rgba(248, 113, 113, 0.45)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx - maxR - 4, cy);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = '#fca5a5';
    ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.fillText('RX', 2, cy - 8);
    ctx.fillStyle = 'rgba(148,163,184,0.65)';
    ctx.textAlign = 'right';
    ctx.fillText('FWD', cssW - 2, cy - 8);

    const plotCurve = (sum: RcsSummary | null, stroke: string, fill: string, active: boolean) => {
      if (!sum || sum.totalScattered <= 1e-9) return;
      const n = sum.sigmaByAngle.length;
      ctx.beginPath();
      for (let k = 0; k <= n; k++) {
        const idx = k % n;
        const phi = (2 * Math.PI * idx) / n;
        const db = 10 * Math.log10(Math.max(1e-5, sum.sigmaByAngle[idx]));
        const r = dbToR(db);
        const x = cx + r * Math.cos(phi);
        const y = cy + r * Math.sin(phi);
        if (k === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = active ? 2.1 : 1.5;
      ctx.stroke();

      // Monostatic dot at 180 deg
      const monoR = dbToR(sum.monostaticDbLambda);
      ctx.fillStyle = stroke;
      ctx.beginPath();
      ctx.arc(cx - monoR, cy, active ? 3.8 : 3, 0, Math.PI * 2);
      ctx.fill();
    };

    plotCurve(cowSummary, '#fb923c', 'rgba(251, 146, 60, 0.16)', activeTarget === 'cow');
    plotCurve(jetSummary, '#38bdf8', 'rgba(56, 189, 248, 0.18)', activeTarget === 'stealth');
  };

  const updateRcsCards = () => {
    const fmt = (s: RcsSummary | null) => {
      if (!s || s.incidentEnergy < 0.05) return '—';
      const sign = s.monostaticDbLambda >= 0 ? '+' : '';
      return `${sign}${s.monostaticDbLambda.toFixed(1)} dBλ`;
    };
    jetValEl.textContent = fmt(jetSummary);
    cowValEl.textContent = fmt(cowSummary);

    if (jetSummary && cowSummary && jetSummary.incidentEnergy > 0.2 && cowSummary.incidentEnergy > 0.2) {
      const ratio = cowSummary.monostaticLambda / Math.max(jetSummary.monostaticLambda, 1e-5);
      const diffDb = cowSummary.monostaticDbLambda - jetSummary.monostaticDbLambda;
      verdictEl.hidden = false;
      if (ratio >= 1.15) {
        verdictEl.textContent = `Cow is ${ratio >= 10 ? ratio.toFixed(0) : ratio.toFixed(1)}× louder (+${diffDb.toFixed(1)} dB) on radar`;
      } else if (ratio <= 0.85) {
        verdictEl.textContent = `Rotated jet flashes ${(1 / ratio).toFixed(1)}× louder (+${(-diffDb).toFixed(1)} dB)`;
      } else {
        verdictEl.textContent = `Comparable backscatter (${diffDb >= 0 ? '+' : ''}${diffDb.toFixed(1)} dB)`;
      }
    } else {
      verdictEl.hidden = true;
    }
    drawPolar();
  };

  const drawOverlay = () => {
    const box = stage.layout(1);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const ctx = stage.overlay.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, box.width, box.height);

    const pml = cfg.pml;
    const span = grid - 2 * pml - 1;
    const toPx = (x: number, y: number) => ({
      x: ((x - pml) / span) * box.width,
      y: ((y - pml) / span) * box.height,
    });

    const center = toPx(cfg.cx, cfg.cy);
    const ringR = (cfg.probeRadius / span) * box.width;

    // Subtle probe ring circle showing where bistatic RCS is sampled in the SF zone
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 5]);
    ctx.beginPath();
    ctx.arc(center.x, center.y, ringR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Radar transmitter/receiver badge on the left (180 deg monostatic axis)
    const rxX = Math.max(18, center.x - ringR - 6);
    ctx.strokeStyle = 'rgba(248, 113, 113, 0.72)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(rxX, center.y);
    ctx.lineTo(rxX + 22, center.y);
    ctx.lineTo(rxX + 16, center.y - 5);
    ctx.moveTo(rxX + 22, center.y);
    ctx.lineTo(rxX + 16, center.y + 5);
    ctx.stroke();

    ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = 'rgba(7, 10, 16, 0.76)';
    ctx.beginPath();
    ctx.roundRect(12, center.y - 26, 86, 18, 5);
    ctx.fill();
    ctx.fillStyle = '#fca5a5';
    ctx.textBaseline = 'middle';
    ctx.fillText('RADAR TX/RX', 18, center.y - 17);

    // Active target label right below the target
    const tag = activeTarget === 'stealth' ? `STEALTH JET · YAW ${yawDeg}°` : 'HOLSTEIN COW · LOSSY TISSUE';
    const tagColor = activeTarget === 'stealth' ? '#7dd3fc' : '#fdba74';
    const tw = ctx.measureText(tag).width;
    const tagY = Math.min(box.height - 96, center.y + (cfg.halfSpan / span) * box.height + 20);
    ctx.fillStyle = 'rgba(7, 10, 16, 0.78)';
    ctx.beginPath();
    ctx.roundRect(center.x - tw / 2 - 9, tagY - 10, tw + 18, 20, 6);
    ctx.fill();
    ctx.fillStyle = tagColor;
    ctx.textAlign = 'center';
    ctx.fillText(tag, center.x, tagY);
    ctx.restore();
  };

  let readingRcs = false;
  const pollRcs = async () => {
    if (readingRcs || disposed) return;
    readingRcs = true;
    try {
      const sum = await backend.readRcsSummary();
      if (activeTarget === 'stealth') jetSummary = sum;
      else cowSummary = sum;
      updateRcsCards();
    } catch {
      /* disposed mid-read */
    } finally {
      readingRcs = false;
    }
  };

  syncUi();
  const onResize = () => {
    stage.layout(1);
    backend.resize();
    drawOverlay();
    drawPolar();
  };
  window.addEventListener('resize', onResize);
  onResize();

  // Pre-step just enough so the radar pulse is already hitting the target on first painted frame!
  if (!isCapture) {
    const preWarm = Math.round(grid * 0.72);
    backend.step(preWarm);
    stepsSincePulse = preWarm;
  }

  const stepsPerFrame = defaultStepsPerFrame('stealth', backend.kind, grid);
  const gridBadge = `${grid}² ${backend.kind}`;

  if (isCapture) {
    document.body.dataset.capture = '1';
    const api = {
      async setTarget(t: TargetKind, yaw = 0) {
        mode = t;
        yawDeg = yaw;
        applyTarget(t);
        syncUi();
      },
      async warm(steps: number) {
        backend.step(steps);
        await pollRcs();
        drawOverlay();
      },
      async step(n: number) {
        backend.step(n);
        await pollRcs();
        drawOverlay();
      },
    };
    (window as unknown as { __heroDemo: typeof api }).__heroDemo = api;
    drawOverlay();
    drawPolar();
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
      stepsSincePulse += liveSteps;
      if (stepsSincePulse >= pulseCycleSteps) {
        // Save final RCS of this completed pulse, then launch next pulse (or alternate Jet <-> Cow in Auto A/B!)
        void pollRcs().then(() => {
          if (disposed) return;
          if (mode === 'auto') {
            applyTarget(activeTarget === 'stealth' ? 'cow' : 'stealth');
            syncUi();
          } else {
            backend.triggerPulse();
            const jump = Math.round(grid * 0.42);
            backend.step(jump);
            stepsSincePulse = jump;
          }
        });
        stepsSincePulse = -999999; // prevent re-entry while pollRcs resolves
      }
    }

    backend.render({ mode: viewMode, hi: 0.34 });
    tickN++;
    if (tickN % 10 === 0 && stepsSincePulse >= 0) void pollRcs();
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
      backend.dispose();
      stage.dispose();
    },
  };
}
