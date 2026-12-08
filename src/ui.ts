import { decodeScene, encodeScene, normalizeTiming } from './codec';
import { startDemo } from './demo';
import {
  PRESETS,
  materialWord,
  pmlFor,
  presetBlurb,
  presetById,
  rasterize,
  sourcesFromScene,
  type MaterialName,
  type Scene,
  type SceneSource,
  type SlitRect,
} from './scene';
import { DEFAULT_GAIN } from './sim/constants';
import { distToSeg } from './sim/cpu';
import { createMaxwellBackend } from './sim/create';
import { WebGPUUnavailableError } from './sim/types';
import type { MaxwellBackend } from './sim/types';

type Tool = 'air' | 'pec' | 'dielectric' | 'sine' | 'gaussian' | 'line';

const PAINT: Tool[] = ['air', 'pec', 'dielectric'];

export async function startApp(root: HTMLElement, canvas: HTMLCanvasElement) {
  const q = new URLSearchParams(location.search);
  const gridN = Number(canvas.dataset.grid);
  const grid = { width: gridN, height: gridN, pml: pmlFor(gridN) };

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

  let scene = await initialScene(grid.width, grid.height);
  normalizeTiming(scene);
  if (q.get('view') === 'energy') scene.params.view = 'energy';
  const steerQ = Number(q.get('steer'));
  if (Number.isFinite(steerQ)) scene.params.steerDeg = Math.max(-60, Math.min(60, steerQ));
  const stepsQ = Number(q.get('steps'));
  if (Number.isFinite(stepsQ) && stepsQ >= 1) scene.params.stepsPerFrame = Math.min(16, Math.round(stepsQ));

  const ui = buildChrome(root, scene);
  let tool: Tool = 'pec';
  let paused = false;
  let nextId = 1;
  let stroke: Scene['shapes'][number] | null = null;
  let drag: { index: number; dx: number; dy: number; line: boolean } | null = null;
  let placingLine = false;
  let demoCancelled = false;
  let hashTimer = 0;

  const host = {
    grid: { width: grid.width, height: grid.height },
    get demoCancelled() {
      return demoCancelled;
    },
    loadScene(next: Scene) {
      scene = next;
      normalizeTiming(scene);
      applyScene(true);
    },
    revealSlits(slits: SlitRect[], u: number) {
      const word = materialWord('air');
      for (const s of slits) {
        const h = Math.max(1, s.h * Math.max(0, Math.min(1, u)));
        const y = s.y + (s.h - h) / 2;
        backend.stampRect(s.x, y, s.w, h, word);
      }
      if (u >= 1) ensureSlitShapes(scene, slits);
    },
    setSteer(deg: number) {
      scene.params.steerDeg = Math.max(-60, Math.min(60, deg));
      ui.steer.value = String(Math.round(scene.params.steerDeg));
      ui.steerLabel.textContent = `${Math.round(scene.params.steerDeg)}°`;
      backend.setSources(sourcesFromScene(scene));
    },
  };

  const applyScene = (reset: boolean) => {
    backend.setMaterials(rasterize(scene));
    backend.setSources(sourcesFromScene(scene));
    if (reset) backend.resetFields();
    ui.preset.value = PRESETS.some((p) => p.id === scene.params.preset) ? scene.params.preset : 'double-slit';
    ui.freq.value = String(scene.params.cellsPerLambda);
    ui.freqLabel.textContent = `${Math.round(scene.params.cellsPerLambda)} / λ`;
    ui.eps.value = String(scene.params.epsR);
    ui.epsLabel.textContent = scene.params.epsR.toFixed(1);
    ui.steer.value = String(Math.round(scene.params.steerDeg));
    ui.steerLabel.textContent = `${Math.round(scene.params.steerDeg)}°`;
    ui.view.textContent = scene.params.view === 'energy' ? '|E|' : 'Ez';
    ui.view.setAttribute('aria-pressed', scene.params.view === 'energy' ? 'true' : 'false');
    ui.blurb.textContent = presetBlurb(scene.params.preset);
    ui.steerWrap.hidden = scene.params.preset !== 'phased-array';
    scheduleHash();
  };

  const scheduleHash = () => {
    window.clearTimeout(hashTimer);
    hashTimer = window.setTimeout(() => {
      scene.params.simTime = backend.time;
      encodeScene(scene)
        .then((payload) => {
          history.replaceState(null, '', shareHref(payload));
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
    if (!PAINT.includes(tool)) return;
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

  const pushSources = () => {
    backend.setSources(sourcesFromScene(scene));
    scheduleHash();
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    demoCancelled = true;
    canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
    const p = cellOf(e);
    if (PAINT.includes(tool)) {
      const material = tool as MaterialName;
      const radius = brushRadius(e.pointerType);
      const shape = {
        kind: 'polyline' as const,
        material,
        epsR: scene.params.epsR,
        x: p.x,
        y: p.y,
        radius,
        points: [[p.x, p.y] as [number, number]],
      };
      scene.shapes.push(shape);
      stroke = shape;
      backend.stampDisk(p.x, p.y, radius, materialWord(material, scene.params.epsR));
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
    if (!canvas.hasPointerCapture(e.pointerId)) return;
    const events = e.getCoalescedEvents?.() ?? [e];
    const last = events[events.length - 1] ?? e;
    const p = cellOf(last);
    if (stroke) {
      const radius = stroke.radius ?? brushRadius(e.pointerType);
      const pts = stroke.points ?? [];
      const prev = pts[pts.length - 1];
      if (!prev || Math.hypot(p.x - prev[0], p.y - prev[1]) > radius * 0.35) {
        if (pts.length < 8000) pts.push([p.x, p.y]);
        backend.stampDisk(p.x, p.y, radius, materialWord(stroke.material, stroke.epsR));
      }
      return;
    }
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
  setTool('pec');

  ui.preset.addEventListener('change', () => {
    demoCancelled = true;
    scene = presetById(ui.preset.value, grid.width, grid.height);
    applyScene(true);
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
    scene.params.view = scene.params.view === 'energy' ? 'ez' : 'energy';
    ui.view.textContent = scene.params.view === 'energy' ? '|E|' : 'Ez';
    ui.view.setAttribute('aria-pressed', scene.params.view === 'energy' ? 'true' : 'false');
    scheduleHash();
  });
  ui.pause.addEventListener('click', () => {
    paused = !paused;
    ui.pause.textContent = paused ? 'Play' : 'Pause';
    ui.pause.setAttribute('aria-pressed', paused ? 'true' : 'false');
  });
  ui.clear.addEventListener('click', () => {
    backend.resetFields();
    for (const src of scene.sources) {
      if (src.kind === 'gaussian') {
        const tau = src.tau ?? scene.params.cellsPerLambda * 0.45;
        src.t0 = 3 * tau;
      }
    }
    pushSources();
    toast(ui, 'Fields cleared');
  });
  ui.copy.addEventListener('click', async () => {
    scene.params.simTime = backend.time;
    try {
      const payload = await encodeScene(scene);
      const url = shareHref(payload);
      history.replaceState(null, '', url);
      await navigator.clipboard.writeText(url);
      toast(ui, 'Link copied');
    } catch {
      toast(ui, 'Link is in the address bar');
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && e.target === document.body) {
      e.preventDefault();
      ui.pause.click();
    }
  });
  window.addEventListener('resize', () => backend.resize());

  applyScene(true);
  ui.gridLabel.textContent = `${grid.width}²`;

  if (q.get('demo') === '1') startDemo(host);

  let frames = 0;
  let last = performance.now();
  let fps = 0;
  const loop = (now: number) => {
    frames++;
    if (now - last > 500) {
      fps = (frames * 1000) / (now - last);
      frames = 0;
      last = now;
      ui.fps.textContent = `${fps.toFixed(0)} fps`;
      document.body.dataset.fps = fps.toFixed(1);
    }
    if (!paused) backend.step(scene.params.stepsPerFrame);
    backend.render({
      mode: scene.params.view,
      gain: scene.params.gain ?? DEFAULT_GAIN,
      showMaterials: true,
    });
    if (!document.body.dataset.ready) document.body.dataset.ready = '1';
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);

  backendReadout(backend);
}

async function initialScene(w: number, h: number): Promise<Scene> {
  const hash = location.hash.startsWith('#s=') ? location.hash.slice(3) : '';
  if (hash && !new URLSearchParams(location.search).has('demo')) {
    try {
      const scene = await decodeScene(hash);
      if (scene.grid.width !== w || scene.grid.height !== h) return scaleScene(scene, w, h);
      return scene;
    } catch {
      /* fall through to a preset */
    }
  }
  const preset = new URLSearchParams(location.search).get('preset') ?? 'double-slit';
  return presetById(preset, w, h);
}

function scaleScene(scene: Scene, w: number, h: number): Scene {
  const sx = w / scene.grid.width;
  const sy = h / scene.grid.height;
  const map = (x: number, y: number): [number, number] => [x * sx, y * sy];
  return {
    ...scene,
    grid: { width: w, height: h },
    shapes: scene.shapes.map((shape) => ({
      ...shape,
      x: shape.x * sx,
      y: shape.y * sy,
      w: shape.w !== undefined ? shape.w * sx : undefined,
      h: shape.h !== undefined ? shape.h * sy : undefined,
      r: shape.r !== undefined ? shape.r * Math.min(sx, sy) : undefined,
      radius: shape.radius !== undefined ? shape.radius * Math.min(sx, sy) : undefined,
      points: shape.points?.map(([x, y]) => map(x, y)),
    })),
    sources: scene.sources.map((s) => ({
      ...s,
      x: s.x * sx,
      y: s.y * sy,
      x2: s.x2 !== undefined ? s.x2 * sx : undefined,
      y2: s.y2 !== undefined ? s.y2 * sy : undefined,
    })),
  };
}

function ensureSlitShapes(scene: Scene, slits: SlitRect[]) {
  const has = scene.shapes.some((s) => s.material === 'air' && s.kind === 'rect');
  if (has) return;
  for (const s of slits) {
    scene.shapes.push({ kind: 'rect', material: 'air', x: s.x, y: s.y, w: s.w, h: s.h });
  }
}

function buildChrome(root: HTMLElement, scene: Scene) {
  root.insertAdjacentHTML(
    'beforeend',
    `
    <header class="hud">
      <h1 class="mark">Maxwell <span>sandbox</span></h1>
      <p class="sub">2D FDTD · TMz · Yee grid · CPML</p>
      <p class="blurb"></p>
    </header>
    <div class="stats"><strong class="fps">— fps</strong><div class="grid"></div></div>
    <div class="legend"><span class="neg"><i></i>−Ez</span><span class="pos"><i></i>+Ez</span></div>
    <div id="ring" hidden></div>
    <div class="toolbar" role="toolbar" aria-label="Simulation controls">
      <select class="preset" aria-label="Preset"></select>
      <div class="group" role="group" aria-label="Brush">
        <button class="tool" data-tool="air" type="button">Air</button>
        <button class="tool" data-tool="pec" type="button">Metal</button>
        <button class="tool" data-tool="dielectric" type="button">Glass</button>
      </div>
      <label class="slider">ε<sub>r</sub> <b class="eps-label">4.0</b>
        <input class="eps" type="range" min="1" max="10" step="0.1" value="${scene.params.epsR}" aria-label="Relative permittivity" />
      </label>
      <div class="group" role="group" aria-label="Source">
        <button class="tool" data-tool="sine" type="button">Point</button>
        <button class="tool" data-tool="gaussian" type="button">Pulse</button>
        <button class="tool" data-tool="line" type="button">Line</button>
      </div>
      <label class="slider"><b class="freq-label">32 / λ</b>
        <input class="freq" type="range" min="12" max="80" step="1" value="${scene.params.cellsPerLambda}" aria-label="Cells per wavelength" />
      </label>
      <label class="slider steer-wrap">steer <b class="steer-label">0°</b>
        <input class="steer" type="range" min="-60" max="60" step="1" value="${scene.params.steerDeg}" aria-label="Array steering angle" />
      </label>
      <button class="act view" type="button" aria-pressed="false">Ez</button>
      <button class="act pause" type="button" aria-pressed="false">Pause</button>
      <button class="act clear" type="button">Clear</button>
      <button class="act copy" type="button">Copy link</button>
    </div>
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
    tools: [...root.querySelectorAll<HTMLButtonElement>('button.tool')],
    freq: root.querySelector<HTMLInputElement>('.freq')!,
    freqLabel: root.querySelector<HTMLElement>('.freq-label')!,
    eps: root.querySelector<HTMLInputElement>('.eps')!,
    epsLabel: root.querySelector<HTMLElement>('.eps-label')!,
    steer: root.querySelector<HTMLInputElement>('.steer')!,
    steerLabel: root.querySelector<HTMLElement>('.steer-label')!,
    steerWrap: root.querySelector<HTMLElement>('.steer-wrap')!,
    view: root.querySelector<HTMLButtonElement>('.view')!,
    pause: root.querySelector<HTMLButtonElement>('.pause')!,
    clear: root.querySelector<HTMLButtonElement>('.clear')!,
    copy: root.querySelector<HTMLButtonElement>('.copy')!,
    blurb: root.querySelector<HTMLElement>('.blurb')!,
    fps: root.querySelector<HTMLElement>('.fps')!,
    gridLabel: root.querySelector<HTMLElement>('.grid')!,
    ring: root.querySelector<HTMLElement>('#ring')!,
    toast: root.querySelector<HTMLElement>('.toast')!,
  };
}

/** Full URL of this scene on whatever host and base the page was actually opened at. */
function shareHref(payload: string): string {
  const url = new URL(location.href);
  url.hash = `s=${payload}`;
  return url.href;
}

function toast(ui: { toast: HTMLElement }, text: string) {
  ui.toast.textContent = text;
  ui.toast.classList.add('show');
  window.setTimeout(() => ui.toast.classList.remove('show'), 1600);
}

function backendReadout(backend: MaxwellBackend) {
  const gpu = navigator.gpu;
  document.body.dataset.backend = backend.kind;
  document.body.dataset.grid = String(backend.width);
  if (!gpu) return;
  gpu.requestAdapter().then((adapter) => {
    if (!adapter) return;
    const info = adapter.info;
    document.body.dataset.gpu = [info.vendor, info.architecture, info.device].filter(Boolean).join(' ');
  }).catch(() => {});
}

export function showWebGPUNotice(root: HTMLElement, detail?: string, extra?: string) {
  document.body.dataset.webgpu = 'unavailable';
  root.innerHTML = `
    <div class="notice">
      <article>
        <h1>Maxwell <span>sandbox</span></h1>
        <p>This page runs a real-time FDTD solver on <strong>WebGPU</strong>. Open it in Chrome, Edge, or Safari 18 or newer. In-app browsers, including the one inside X on many phones, often ship without WebGPU.</p>
        <p><a href="https://caniuse.com/webgpu">Where WebGPU works</a>. A short clip of the double slit and the phased array lives with the source: <a href="https://github.com/aayanrahman/maxwell-sandbox">github.com/aayanrahman/maxwell-sandbox</a>.</p>
        ${detail ? `<p><code>${escapeHtml(detail)}</code></p>` : ''}
        ${extra ? `<p><code>${escapeHtml(extra)}</code></p>` : ''}
      </article>
    </div>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
