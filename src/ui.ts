import { decodeScene, encodeScene, normalizeTiming } from './codec';
import { DEMO_GAIN, applyDemoTime, startDemo, type DemoHost } from './demo';
import { maskFromMaterials, rasterizePlanImage, type WallKind } from './floorplan';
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
import { CONCRETE, DRYWALL, DEFAULT_GAIN } from './sim/constants';
import { distToSeg } from './sim/cpu';
import { createMaxwellBackend } from './sim/create';
import { WebGPUUnavailableError } from './sim/types';
import type { MaxwellBackend } from './sim/types';

type Tool = 'air' | 'pec' | 'dielectric' | 'drywall' | 'concrete' | 'sine' | 'gaussian' | 'line';

const PAINT: Tool[] = ['air', 'pec', 'dielectric', 'drywall', 'concrete'];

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
    setView(mode: 'ez' | 'energy') {
      scene.params.view = mode;
      ui.view.textContent = mode === 'energy' ? 'heat' : 'trace';
      ui.view.setAttribute('aria-pressed', mode === 'energy' ? 'true' : 'false');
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
    ui.preset.value = PRESETS.some((p) => p.id === scene.params.preset) ? scene.params.preset : 'wifi';
    ui.freq.value = String(scene.params.cellsPerLambda);
    ui.freqLabel.textContent = `${Math.round(scene.params.cellsPerLambda)} / λ`;
    ui.eps.value = String(scene.params.epsR);
    ui.epsLabel.textContent = scene.params.epsR.toFixed(1);
    ui.steer.value = String(Math.round(scene.params.steerDeg));
    ui.steerLabel.textContent = `${Math.round(scene.params.steerDeg)}°`;
    ui.view.textContent = scene.params.view === 'energy' ? 'heat' : 'trace';
    ui.view.setAttribute('aria-pressed', scene.params.view === 'energy' ? 'true' : 'false');
    ui.blurb.textContent = presetBlurb(scene.params.preset);
    ui.sub.textContent = scene.params.preset === 'text' ? 'type a name. copy the link.' : 'where does your wi-fi die?';
    ui.legend.textContent = scene.params.preset === 'text' ? 'the shadow is the name' : 'dark = dead zone';
    ui.steerWrap.hidden = scene.params.preset !== 'phased-array';
    ui.nameWrap.hidden = scene.params.preset !== 'text';
    if (document.activeElement !== ui.name) ui.name.value = scene.params.text ?? '';
    scheduleHash();
  };

  const scheduleHash = () => {
    window.clearTimeout(hashTimer);
    hashTimer = window.setTimeout(() => {
      scene.params.simTime = backend.time;
      encodeScene(scene)
        .then((payload) => {
          const url = new URL(shareHref(payload));
          if (scene.params.preset === 'text') {
            url.searchParams.set('preset', 'text');
            url.searchParams.set('t', scene.params.text ?? '');
          } else {
            url.searchParams.delete('t');
            if (url.searchParams.get('preset') === 'text') url.searchParams.delete('preset');
          }
          history.replaceState(null, '', url.href);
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

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    demoCancelled = true;
    canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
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
        backend.stampDisk(p.x, p.y, radius, materialWord(stroke.material, stroke.epsR, stroke.sigma));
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
  setTool('sine');

  ui.preset.addEventListener('change', () => {
    demoCancelled = true;
    scene = presetById(ui.preset.value, grid.width, grid.height);
    applyScene(true);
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
  ui.pause.addEventListener('click', () => {
    paused = !paused;
    ui.pause.textContent = paused ? 'Play' : 'Pause';
    ui.pause.setAttribute('aria-pressed', paused ? 'true' : 'false');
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
    const kind: WallKind = tool === 'concrete' ? 'concrete' : 'drywall';
    rasterizePlanImage(file, grid.width, grid.height, kind)
      .then((words) => {
        backend.setMaterials(words);
        scene.shapes = [maskFromMaterials(words, kind)];
        scene.params.preset = 'wifi';
        scene.params.view = 'energy';
        host.setView('energy');
        scheduleHash();
        toast(ui, kind === 'concrete' ? 'plan → concrete' : 'plan → drywall');
      })
      .catch(() => toast(ui, 'plan failed'));
  });
  ui.copy.addEventListener('click', () => {
    scene.params.simTime = backend.time;
    const pending = encodeScene(scene).then((payload) => {
      const url = shareHref(payload);
      history.replaceState(null, '', url);
      return url;
    });
    // ClipboardItem takes the promise so iOS still counts this click as the
    // user gesture after deflate finishes. execCommand covers older WebViews.
    void copyPending(pending).then((ok) => {
      toast(ui, ok ? 'Link copied' : 'Link is in the address bar');
    });
  });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && e.target === document.body) {
      e.preventDefault();
      ui.pause.click();
    }
  });
  window.addEventListener('resize', () => backend.resize());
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

  applyScene(true);
  ui.gridLabel.textContent = `${grid.width}² ${backend.kind}`;

  const paint = () => {
    backend.render({
      mode: scene.params.view,
      gain: scene.params.gain ?? DEFAULT_GAIN,
      showMaterials: true,
    });
  };

  backendReadout(backend);

  if (q.get('capture') === '1') {
    await installCapture(q, backend, host, () => scene);
    return;
  }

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
    if (!paused) {
      const n = scene.params.stepsPerFrame;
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
    paint();
    if (!document.body.dataset.ready) document.body.dataset.ready = '1';
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

async function initialScene(w: number, h: number): Promise<Scene> {
  const search = new URLSearchParams(location.search);
  if (search.get('demo') === '1') {
    const scene = presetWifi(w, h);
    scene.params.view = 'ez';
    scene.params.stepsPerFrame = 1;
    scene.params.gain = DEMO_GAIN;
    const router = scene.sources[0];
    if (router) router.amplitude = 1.85;
    return scene;
  }
  const hash = location.hash.startsWith('#s=') ? location.hash.slice(3) : '';
  if (hash && !search.has('demo')) {
    try {
      const scene = await decodeScene(hash);
      if (scene.grid.width !== w || scene.grid.height !== h) return scaleScene(scene, w, h);
      return scene;
    } catch {
      /* fall through to a preset */
    }
  }
  const preset = search.get('preset') ?? 'wifi';
  if (preset === 'text') return presetText(w, h, search.get('t'));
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

function buildChrome(root: HTMLElement, scene: Scene) {
  root.insertAdjacentHTML(
    'beforeend',
    `
    <header class="hud">
      <h1 class="mark">maxwell <span>// wi-fi</span></h1>
      <p class="sub">where does your wi-fi die?</p>
      <p class="blurb"></p>
    </header>
    <div class="stats"><strong class="fps">— fps</strong><div class="grid"></div></div>
    <div class="legend">dark = dead zone</div>
    <div id="ring" hidden></div>
    <div id="pen" hidden></div>
    <div class="toolbar" role="toolbar" aria-label="Simulation controls">
      <select class="preset" aria-label="Preset"></select>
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
      <label class="act plan">plan
        <input class="plan-file" type="file" accept="image/*" />
      </label>
      <button class="act view" type="button" aria-pressed="true">heat</button>
      <button class="act pause" type="button" aria-pressed="false">pause</button>
      <button class="act rewind" type="button" aria-pressed="false">rewind</button>
      <button class="act clear" type="button">clear</button>
      <button class="copy" type="button">copy link</button>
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

/** Full URL of this scene on whatever host and base the page was actually opened at. */
function shareHref(payload: string): string {
  const url = new URL(location.href);
  // The hash is the scene. Drop one-shot recorder flags so the link replays it.
  url.searchParams.delete('demo');
  url.searchParams.delete('capture');
  url.searchParams.delete('selftest');
  url.hash = `s=${payload}`;
  return url.href;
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
    setView(mode: 'ez' | 'energy') {
      host.setView(mode);
    },
    setSteer(deg: number) {
      host.setSteer(deg);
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

function toast(ui: { toast: HTMLElement }, text: string) {
  ui.toast.textContent = text;
  ui.toast.classList.add('show');
  window.setTimeout(() => ui.toast.classList.remove('show'), 1600);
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
        <p>This page runs a real-time FDTD solver on <strong>WebGPU</strong>. Open it in Chrome, Edge, or Safari 18 or newer. In-app browsers, including the one inside X on many phones, often ship without WebGPU.</p>
        <p><a href="https://caniuse.com/webgpu">Where WebGPU works</a>. The floor-plan clip is in the repo: <a href="https://github.com/aayanrahman/maxwell-sandbox/blob/main/media/demo-1080.mp4">media/demo-1080.mp4</a>.</p>
        ${detail ? `<p><code>${escapeHtml(detail)}</code></p>` : ''}
        ${extra ? `<p><code>${escapeHtml(extra)}</code></p>` : ''}
      </article>
    </div>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
