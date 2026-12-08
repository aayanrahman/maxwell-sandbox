import './style.css';
import { Cow5gFdtd2D } from './cow5gSim';

export interface Cow5gCaptureHandle {
  stepAndRender: (steps: number) => Promise<void>;
  setCowPresent: (present: boolean) => void;
  getDropDb: () => number;
}

declare global {
  interface Window {
    __cow5g?: Cow5gCaptureHandle;
  }
}

function infernoRgb(tIn: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, tIn));
  const stops: [number, number, number][] = [
    [10, 12, 22],
    [56, 16, 108],
    [176, 42, 104],
    [244, 114, 34],
    [253, 212, 74],
    [255, 252, 224],
  ];
  const s = t * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(s));
  const f = s - idx;
  const a = stops[idx];
  const b = stops[idx + 1];
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
  ];
}

export async function startCow5gApp(root: HTMLElement): Promise<void> {
  root.innerHTML = '';
  const container = document.createElement('div');
  container.className = 'cow-root';
  container.style.background = '#0a0c16';
  container.style.color = '#edf1f7';

  const canvas = document.createElement('canvas');
  canvas.className = 'cow-canvas';
  canvas.style.cursor = 'default';
  container.append(canvas);

  const header = document.createElement('div');
  header.className = 'cow-header';
  header.innerHTML = `
    <h1 class="cow-title" style="color:#fff;text-shadow:0 2px 12px rgba(0,0,0,0.75)">Does a Cow Block 5G?</h1>
    <p class="cow-subtitle" style="color:rgba(237,241,247,0.8)">3.5 GHz 5G NR n78 (λ = 8.6 cm) · 2D TMz FDTD · Full-size 2.4 m cow (εr = 40, σ = 2.0 S/m)</p>
    <div class="cow-rcs" id="c5g-readout" style="background:rgba(15,23,42,0.88);color:#fde047;border-color:rgba(250,204,21,0.35)">Signal at phone: measuring...</div>
    <div style="margin-top:8px;display:flex;gap:12px;pointer-events:auto">
      <a class="cow-back" style="margin-top:0;color:#93c5fd" href="?mode=cow">Radar Cow</a>
      <a class="cow-back" style="margin-top:0;color:#93c5fd" href="?mode=grapes">Microwave Grapes</a>
      <a class="cow-back" style="margin-top:0;color:#94a3b8" href="./">← 2D Sandbox</a>
    </div>
  `;
  container.append(header);

  const panel = document.createElement('div');
  panel.className = 'cow-panel';
  panel.style.background = 'rgba(15, 23, 42, 0.88)';
  panel.style.color = '#edf1f7';
  panel.style.borderColor = 'rgba(255,255,255,0.14)';
  panel.innerHTML = `
    <div class="cow-btn-row">
      <button class="cow-btn" id="c5g-toggle-cow" style="background:#ef4444;border-color:#f87171;color:#fff">Remove Cow</button>
      <button class="cow-btn" id="c5g-reset" style="background:rgba(255,255,255,0.08);border-color:rgba(255,255,255,0.16);color:#fff">Reset</button>
    </div>
    <div class="cow-section">
      <div class="cow-label" style="color:#94a3b8"><span>5G Reception</span><span id="c5g-bars-text">1 / 4 bars</span></div>
      <div id="c5g-bars" style="display:flex;align-items:flex-end;gap:4px;height:24px;padding:2px 0"></div>
    </div>
    <div class="cow-stats" style="color:#94a3b8;border-top-color:rgba(255,255,255,0.1)">
      <span>320×200 (2D FDTD)</span>
      <span id="c5g-fps">-- FPS</span>
    </div>
  `;
  container.append(panel);

  const hint = document.createElement('div');
  hint.className = 'cow-hint';
  hint.style.color = 'rgba(237,241,247,0.65)';
  hint.textContent = 'Toggle the cow in/out of the 3.5 GHz path to compare line-of-sight vs. bovine radio shadow';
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

  const ctx = canvas.getContext('2d')!;
  const sim = new Cow5gFdtd2D(320, 200, 0.015);

  // Measure clean free-space baseline (no cow) once for accurate dB drop comparison
  const refSim = new Cow5gFdtd2D(320, 200, 0.015);
  refSim.setCowPresent(false);
  refSim.step(750);
  const refPower = Math.max(1e-9, refSim.phonePower());

  const offCanvas = document.createElement('canvas');
  offCanvas.width = sim.nx;
  offCanvas.height = sim.ny;
  const offCtx = offCanvas.getContext('2d')!;
  const imgData = offCtx.createImageData(sim.nx, sim.ny);

  const readoutEl = header.querySelector<HTMLElement>('#c5g-readout')!;
  const toggleBtn = panel.querySelector<HTMLButtonElement>('#c5g-toggle-cow')!;
  const resetBtn = panel.querySelector<HTMLButtonElement>('#c5g-reset')!;
  const barsEl = panel.querySelector<HTMLElement>('#c5g-bars')!;
  const barsText = panel.querySelector<HTMLElement>('#c5g-bars-text')!;
  const fpsEl = panel.querySelector<HTMLElement>('#c5g-fps')!;

  const computeDropDb = (): number => {
    const p = sim.phonePower();
    if (p <= 1e-10) return 0;
    return 10 * Math.log10(p / refPower);
  };

  const syncUi = () => {
    toggleBtn.textContent = sim.cowPresent ? 'Remove Cow' : 'Insert Cow';
    toggleBtn.style.background = sim.cowPresent ? '#ef4444' : '#16a34a';
    toggleBtn.style.borderColor = sim.cowPresent ? '#f87171' : '#22c55e';

    const db = computeDropDb();
    const bars = !sim.cowPresent ? 4 : db < -10 ? 1 : db < -5 ? 2 : 3;
    barsText.textContent = `${bars} / 4 bars`;
    barsEl.innerHTML = [1, 2, 3, 4]
      .map(
        (b) =>
          `<div style="width:10px;height:${b * 5 + 3}px;border-radius:2px;background:${
            b <= bars ? (bars >= 3 ? '#22c55e' : '#f59e0b') : 'rgba(255,255,255,0.16)'
          }"></div>`,
      )
      .join('');

    if (sim.stepCount < 100) {
      readoutEl.textContent = 'Signal at phone: wave propagating...';
    } else if (sim.cowPresent) {
      readoutEl.textContent = `Signal at phone: ${db.toFixed(1)} dB (bovine radio shadow · 4 bars → ${bars} bar)`;
    } else {
      readoutEl.textContent = `Signal at phone: ${db >= 0 ? '+' : ''}${db.toFixed(1)} dB (clear 3.5 GHz line-of-sight · 4 bars)`;
    }
  };

  toggleBtn.addEventListener('click', () => {
    sim.setCowPresent(!sim.cowPresent);
    syncUi();
  });

  resetBtn.addEventListener('click', () => {
    sim.reset();
    syncUi();
  });

  const renderOnce = () => {
    const { nx, ny, ez, env, cowMask } = sim;
    const data = imgData.data;

    for (let j = 0; j < ny; j++) {
      const py = ny - 1 - j;
      for (let i = 0; i < nx; i++) {
        const idx = j * nx + i;
        const o = (py * nx + i) * 4;
        const isCow = cowMask[idx] === 1;

        const envNorm = Math.min(1, Math.log10(1 + env[idx] * 260) / 2.2);
        const wave = Math.tanh(ez[idx] * 2.4);
        const [r, g, b] = infernoRgb(Math.min(1, envNorm * 0.82 + Math.abs(wave) * 0.25));

        if (isCow) {
          // Highlight cow edge sharply so silhouette reads unmistakably
          const isEdge =
            cowMask[idx - 1] === 0 ||
            cowMask[idx + 1] === 0 ||
            cowMask[idx - nx] === 0 ||
            cowMask[idx + nx] === 0;
          if (isEdge) {
            data[o] = 255;
            data[o + 1] = 255;
            data[o + 2] = 255;
          } else {
            data[o] = Math.round(r * 0.35 + 26);
            data[o + 1] = Math.round(g * 0.35 + 32);
            data[o + 2] = Math.round(b * 0.35 + 42);
          }
        } else {
          data[o] = r;
          data[o + 1] = g;
          data[o + 2] = b;
        }
        data[o + 3] = 255;
      }
    }
    offCtx.putImageData(imgData, 0, 0);

    ctx.fillStyle = '#0a0c16';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const padX = 36;
    const padTop = 148;
    const padBot = 52;
    const availW = canvas.width - padX * 2;
    const availH = canvas.height - padTop - padBot;
    const scale = Math.min(availW / nx, availH / ny);
    const dw = Math.round(nx * scale);
    const dh = Math.round(ny * scale);
    const dx = Math.round((canvas.width - dw) * 0.5);
    const dy = Math.round(padTop + (availH - dh) * 0.5);

    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(offCanvas, dx, dy, dw, dh);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
    ctx.lineWidth = 2;
    ctx.strokeRect(dx, dy, dw, dh);

    // Draw 5G tower marker on left
    const tx = dx + (sim.towerX / nx) * dw;
    const ty = dy + ((ny - 1 - sim.towerY) / ny) * dh;
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(tx, dy + dh - 8);
    ctx.lineTo(tx, ty - 16);
    ctx.stroke();
    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.arc(tx, ty - 18, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = 'bold 13px ui-monospace, monospace';
    ctx.fillStyle = '#e0f2fe';
    ctx.textAlign = 'center';
    ctx.fillText('5G 3.5 GHz', tx, ty - 30);

    // Draw Phone marker on right
    const px = dx + (sim.phoneX / nx) * dw;
    const py = dy + ((ny - 1 - sim.phoneY) / ny) * dh;
    ctx.fillStyle = '#0f172a';
    ctx.strokeStyle = '#fde047';
    ctx.lineWidth = 2.5;
    ctx.fillRect(px - 10, py - 18, 20, 36);
    ctx.strokeRect(px - 10, py - 18, 20, 36);
    ctx.fillStyle = '#fef08a';
    ctx.fillText('PHONE', px, py - 26);

    // Label cow if present
    if (sim.cowPresent) {
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.font = 'bold 14px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText('COW (2.4 m)', dx + dw * 0.5, dy + dh * 0.52);
    }
  };

  syncUi();
  renderOnce();

  window.__cow5g = {
    stepAndRender: async (steps: number) => {
      if (steps > 0) sim.step(steps);
      syncUi();
      renderOnce();
      await new Promise((r) => requestAnimationFrame(r));
    },
    setCowPresent: (present: boolean) => {
      sim.setCowPresent(present);
      syncUi();
    },
    getDropDb: () => computeDropDb(),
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

    sim.step(6);
    syncUi();
    renderOnce();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
