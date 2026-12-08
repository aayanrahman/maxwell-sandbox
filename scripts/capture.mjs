/**
 * Frame-by-frame launch capture.
 *
 * Chrome is headed on the existing DISPLAY (SwiftShader Vulkan / WebGPU).
 * `?capture=1` steps the solver on a virtual 60 Hz clock, then this script
 * screenshots and encodes, so a slow software GPU does not stutter the clip.
 *
 *   node scripts/capture.mjs probe
 *   node scripts/capture.mjs all
 *
 * Expects the dev server at $BASE (default http://127.0.0.1:5173).
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const BASE = process.env.BASE ?? 'http://127.0.0.1:5173';
const PORT = Number(process.env.CDP_PORT ?? 9222);
const CHROME = process.env.CHROME ?? '/opt/google/chrome/chrome';
const MODE = process.argv[2] ?? 'probe';
const GRID = Number(process.env.GRID ?? 320);

const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu-sandbox',
  '--ignore-gpu-blocklist',
  '--enable-unsafe-webgpu',
  '--enable-unsafe-swiftshader',
  '--enable-features=Vulkan',
  '--use-angle=vulkan',
  '--use-vulkan=swiftshader',
  '--use-webgpu-adapter=swiftshader',
  '--disable-vulkan-surface',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--hide-scrollbars',
  '--window-size=1280,1280',
];

function launchChrome(port, extra = []) {
  const dir = `/tmp/chrome-maxwell-${port}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const child = spawn(
    CHROME,
    [...CHROME_ARGS, ...extra, `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, 'about:blank'],
    { stdio: 'ignore', detached: true, env: { ...process.env } },
  );
  child.unref();
  return child;
}

async function waitCdp(port, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch {
      /* chrome still booting */
    }
    await delay(150);
  }
  throw new Error(`chrome debug port ${port} did not open`);
}

class Page {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 800));
    }
    return res.result?.value;
  }

  async goto(url) {
    await this.send('Page.navigate', { url });
    const t0 = Date.now();
    while (Date.now() - t0 < 90000) {
      const state = await this.eval(`({
        ready: document.readyState,
        webgpu: document.body?.dataset?.webgpu || '',
        app: document.body?.dataset?.ready || '',
        capture: typeof window.__maxwell,
        notice: !!document.querySelector('.notice'),
        selftest: !!document.querySelector('#selftest'),
        text: (document.querySelector('.notice')?.innerText || document.querySelector('pre')?.innerText || '').slice(0, 240),
      })`);
      if (state.notice || state.app === '1' || state.capture === 'object' || state.selftest) return state;
      await delay(80);
    }
    throw new Error(`page did not become ready: ${url}`);
  }

  async screenshot(file, width, height) {
    const shot = await this.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      clip: { x: 0, y: 0, width, height, scale: 1 },
    });
    writeFileSync(file, Buffer.from(shot.data, 'base64'));
  }
}

async function connect(port) {
  const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  let tab = list.find((t) => t.type === 'page');
  if (!tab) {
    tab = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
  }
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  const page = new Page(ws);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Console.enable').catch(() => {});
  return page;
}

async function setViewport(page, width, height) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
    screenWidth: width,
    screenHeight: height,
  });
  await page.eval(`(() => {
    const c = document.querySelector('#sim');
    if (!c) return;
    c.style.left = '0px';
    c.style.top = '0px';
    c.style.right = 'auto';
    c.style.bottom = 'auto';
    c.style.width = '${width}px';
    c.style.height = '${height}px';
  })()`);
}

function url(query) {
  return `${BASE}/${query.startsWith('?') ? query : `?${query}`}`;
}

async function openSim(page, query, width, height) {
  await setViewport(page, width, height);
  const state = await page.goto(url(query));
  if (state.notice || state.webgpu === 'unavailable') {
    throw new Error(`webgpu notice instead of the sim: ${state.text}`);
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    const ok = await page.eval(`document.body.dataset.ready === '1' && !!window.__maxwell`);
    if (ok) break;
    await delay(50);
  }
  const armed = await page.eval(`document.body.dataset.ready === '1' && !!window.__maxwell`);
  if (!armed) throw new Error('capture hook missing');
  await page.eval(`(() => {
    const c = document.querySelector('#sim');
    c.style.left = '0px';
    c.style.top = '0px';
    c.style.right = 'auto';
    c.style.bottom = 'auto';
    c.style.width = '${width}px';
    c.style.height = '${height}px';
  })()`);
}

async function warm(page, frames) {
  await page.eval(`window.__maxwell.warm(${frames | 0})`);
}

async function tick(page, n) {
  if (n <= 0) return null;
  return page.eval(`(async () => {
    let last = null;
    const n = ${n | 0};
    for (let i = 0; i < n; i++) last = await window.__maxwell.tick(i === n - 1);
    return last;
  })()`);
}

function pngStats(file) {
  // Average of a downscaled raw frame. ffmpeg is already required for the clip.
  const raw = execFileSync('ffmpeg', [
    '-v', 'error', '-i', file,
    '-vf', 'scale=32:32,format=rgb24',
    '-f', 'rawvideo', 'pipe:1',
  ]);
  let r = 0, g = 0, b = 0, hot = 0;
  const n = raw.length / 3;
  for (let i = 0; i < raw.length; i += 3) {
    r += raw[i];
    g += raw[i + 1];
    b += raw[i + 2];
    if (raw[i + 1] > 40 && raw[i + 1] > raw[i] + 8) hot++;
  }
  return { r: r / n, g: g / n, b: b / n, hot: hot / n, bytes: statSync(file).size };
}

/** Bright-pixel centroid of the steered beam, ignoring the title and the toolbar. */
function beamY(file) {
  const w = 80;
  const h = 80;
  const raw = execFileSync('ffmpeg', [
    '-v', 'error', '-i', file,
    '-vf', `scale=${w}:${h},format=rgb24`,
    '-f', 'rawvideo', 'pipe:1',
  ]);
  let mass = 0;
  let ysum = 0;
  const y0 = Math.floor(h * 0.08);
  const y1 = Math.floor(h * 0.82);
  const x0 = Math.floor(w * 0.42);
  const x1 = w - 3;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 3;
      const g = raw[i + 1];
      const r = raw[i];
      if (g > 14 && g > r + 4) {
        mass += g;
        ysum += y * g;
      }
    }
  }
  return mass > 0 ? ysum / mass / h : null;
}

function composite(screenRgb, frameRgba, width, height) {
  const out = new Uint8Array(width * height * 3);
  const pixels = Math.min(width * height, Math.floor(frameRgba.length / 4), Math.floor(screenRgb.length / 3));
  for (let i = 0; i < pixels; i++) {
    const s = i * 3;
    const f = i * 4;
    const dr = Math.abs(screenRgb[s] - 4);
    const dg = Math.abs(screenRgb[s + 1] - 6);
    const db = Math.abs(screenRgb[s + 2] - 4);
    // Page background is #040604. Anything else is HUD ink (including the toolbar).
    if (dr + dg + db > 3) {
      out[s] = screenRgb[s];
      out[s + 1] = screenRgb[s + 1];
      out[s + 2] = screenRgb[s + 2];
    } else {
      out[s] = frameRgba[f];
      out[s + 1] = frameRgba[f + 1];
      out[s + 2] = frameRgba[f + 2];
    }
  }
  return out;
}

function writePng(file, rgb, width, height) {
  const raw = `/tmp/maxwell-raw-${process.pid}.rgb`;
  writeFileSync(raw, rgb);
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`,
    '-i', raw,
    file,
  ]);
}

async function grabComposite(page, file, width, height, zoom = 1) {
  const packed = await page.eval(`(() => {
    const b64 = window.__maxwell.pixels();
    const [w, h] = (document.body.dataset.shot || '0x0').split('x').map(Number);
    return { b64, w, h };
  })()`);
  if (!packed.b64) throw new Error('empty frame');
  const frame = Buffer.from(packed.b64, 'base64');
  const fw = packed.w;
  const fh = packed.h;
  if (frame.length !== fw * fh * 4) {
    throw new Error(`field is ${frame.length} bytes for ${fw}x${fh}`);
  }
  const shot = await page.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    clip: { x: 0, y: 0, width: fw, height: fh, scale: 1 },
  });
  const shotPath = `/tmp/maxwell-hud-${process.pid}.png`;
  writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
  const screen = execFileSync('ffmpeg', [
    '-v', 'error', '-i', shotPath,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ], { maxBuffer: 64 * 1024 * 1024 });
  if (screen.length !== fw * fh * 3) {
    throw new Error(`hud screenshot is ${screen.length} bytes, expected ${fw * fh * 3}`);
  }
  const rgb = composite(screen, frame, fw, fh);
  const raw = `/tmp/maxwell-comp-${process.pid}.rgb`;
  writeFileSync(raw, rgb);
  const vf = [];
  if (zoom > 1.01) vf.push(`crop=iw/${zoom.toFixed(3)}:ih/${zoom.toFixed(3)}:(iw-ow)/2:(ih-oh)/2`);
  if (fw !== width || fh !== height || zoom > 1.01) vf.push(`scale=${width}:${height}:flags=lanczos`);
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${fw}x${fh}`,
    '-i', raw,
    ...(vf.length ? ['-vf', vf.join(',')] : []),
    file,
  ]);
}

async function recordDemo(page, {
  width,
  height,
  dir,
  frames = 300,
  ticksPerFrame = 2,
  warmFrames = 55,
  tight = false,
  zoom = 1,
  grid = GRID,
  steps = 1,
}) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  await openSim(page, `?demo=1&capture=1&grid=${grid}&steps=${steps}`, width, height);
  if (tight) await page.eval(`document.body.dataset.tight = '1'`);
  const tWarm = Date.now();
  await warm(page, warmFrames);
  console.log(`warm ${warmFrames} frames in ${((Date.now() - tWarm) / 1000).toFixed(1)}s`);
  const t0 = Date.now();
  for (let i = 0; i < frames; i++) {
    const info = await tick(page, ticksPerFrame);
    const file = `${dir}/f${String(i).padStart(4, '0')}.png`;
    await grabComposite(page, file, width, height, zoom);
    if (i === 0 || i === 30 || i === 89 || i === frames - 1) {
      const stats = pngStats(file);
      console.log(`frame ${i} t=${info?.t?.toFixed?.(2)} view=${info?.view} hot=${stats.hot.toFixed(3)} g=${stats.g.toFixed(1)}`);
    }
    if (i > 0 && i % 30 === 0) {
      const elapsed = (Date.now() - t0) / 1000;
      const left = (elapsed / i) * (frames - i);
      console.log(`  ${i}/${frames} ${elapsed.toFixed(0)}s elapsed, ~${left.toFixed(0)}s left`);
    }
  }
  const first = pngStats(`${dir}/f0000.png`);
  if (first.hot < 0.004 && first.g < 4) {
    throw new Error(`frame 0 looks empty (hot=${first.hot} g=${first.g})`);
  }
}

function encodeMp4(dir, out, fps = 30) {
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-framerate', String(fps),
    '-i', `${dir}/f%04d.png`,
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-crf', '20',
    '-preset', 'medium',
    '-movflags', '+faststart',
    '-an',
    out,
  ], { stdio: 'inherit' });
  const mb = statSync(out).size / 1e6;
  console.log(`${out} ${mb.toFixed(2)} MB`);
  if (mb > 10) throw new Error(`${out} is over 10 MB`);
}

function encodeGif(mp4, out) {
  execFileSync('ffmpeg', [
    '-y', '-v', 'error', '-i', mp4,
    '-vf', 'fps=8,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff:max_colors=64[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4',
    out,
  ], { stdio: 'inherit' });
  console.log(`${out} ${(statSync(out).size / 1e6).toFixed(2)} MB`);
}

async function still(page, { query, file, width, height, warmFrames }) {
  await openSim(page, query, width, height);
  const t0 = Date.now();
  await warm(page, warmFrames);
  await grabComposite(page, file, width, height);
  const stats = pngStats(file);
  console.log(`${file} warm ${warmFrames} in ${((Date.now() - t0) / 1000).toFixed(1)}s hot=${stats.hot.toFixed(3)} ${(stats.bytes / 1e3).toFixed(0)} kB`);
  if (stats.hot < 0.005 && stats.g < 6) throw new Error(`${file} looks blank`);
  return stats;
}

async function audit(page) {
  const out = {};

  await setViewport(page, 1100, 800);
  const tLoad = Date.now();
  await page.goto(url('?preset=wifi&grid=512'));
  const appeared = Date.now() - tLoad;
  await delay(2200);
  const live = await page.eval(`({
    fps: document.body.dataset.fps || '',
    gpu: document.body.dataset.gpu || '',
    backend: document.body.dataset.backend || '',
    grid: document.body.dataset.grid || '',
    ready: document.body.dataset.ready || '',
    hash: location.hash.slice(0, 24),
  })`);
  out.a1 = { appearedMs: appeared, ...live };
  console.log('A1', JSON.stringify(out.a1));

  await page.goto(url('?selftest=1'));
  const t0 = Date.now();
  let self = '';
  while (Date.now() - t0 < 60000) {
    self = await page.eval(`document.querySelector('#selftest')?.innerText || ''`);
    if (self.includes('gpu')) break;
    await delay(200);
  }
  out.selftest = self;

  // Share-link round trip on a steered array, same grid both times.
  await page.goto(url('?preset=phased-array&steer=40&grid=256&view=ez'));
  const tHash = Date.now();
  let href = '';
  while (Date.now() - tHash < 8000) {
    href = await page.eval(`location.hash.startsWith('#s=') ? location.href : ''`);
    if (href) break;
    await delay(100);
  }
  if (!href) throw new Error('share hash was not written');
  const before = await page.eval(`({
    preset: document.querySelector('.preset').value,
    steer: document.querySelector('.steer-label').textContent,
    freq: document.querySelector('.freq-label').textContent,
  })`);
  await page.goto(href);
  await delay(400);
  const t2 = Date.now();
  while (Date.now() - t2 < 8000) {
    const ready = await page.eval(`document.body.dataset.ready === '1' && location.hash.startsWith('#s=')`);
    if (ready) break;
    await delay(100);
  }
  const after = await page.eval(`({
    preset: document.querySelector('.preset').value,
    steer: document.querySelector('.steer-label').textContent,
    freq: document.querySelector('.freq-label').textContent,
    href: location.href,
  })`);
  out.a5 = { before, after, hashLen: new URL(href).hash.length, roundTrip: before.preset === after.preset && before.steer === after.steer };

  // Beam centroid at the two ends of the slider.
  for (const steer of [-60, 60]) {
    await openSim(page, `?preset=phased-array&steer=${steer}&capture=1&grid=${GRID}&steps=8`, 1080, 1080);
    await warm(page, 120);
    const file = `/tmp/maxwell-steer-${steer}.png`;
    await grabComposite(page, file, 1080, 1080);
    out[`steer${steer}`] = { y: beamY(file), file };
  }

  writeFileSync('/tmp/maxwell-audit.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

async function auditNoGpu() {
  const port = 9444;
  // A clean Chrome with the WebGPU feature off. Do not pass --enable-unsafe-webgpu.
  const dir = `/tmp/chrome-maxwell-${port}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-features=WebGPU',
      '--no-first-run',
      '--disable-extensions',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${dir}`,
      'about:blank',
    ],
    { stdio: 'ignore', detached: true },
  );
  child.unref();
  await waitCdp(port);
  const page = await connect(port);
  const errors = [];
  page.ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params?.exceptionDetails?.text || 'exception');
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      errors.push('console.error');
    }
  });
  await setViewport(page, 900, 700);
  const state = await page.goto(url('?preset=wifi'));
  await delay(500);
  const body = await page.eval(`({
    webgpu: document.body.dataset.webgpu || '',
    notice: !!document.querySelector('.notice h1'),
    text: document.querySelector('.notice')?.innerText?.slice(0, 400) || '',
    canvas: !!document.querySelector('#sim'),
  })`);
  const result = { ...state, ...body, errors };
  writeFileSync('/tmp/maxwell-a6.json', JSON.stringify(result, null, 2));
  console.log('A6', JSON.stringify(result, null, 2));
  page.ws.close();
}

async function main() {
  try {
    execFileSync('fuser', ['-k', `${PORT}/tcp`], { stdio: 'ignore' });
  } catch {
    /* nothing was listening */
  }
  await delay(300);
  launchChrome(PORT);
  await waitCdp(PORT);
  const page = await connect(PORT);

  if (MODE === 'spot') {
    mkdirSync('/tmp/maxwell-spot', { recursive: true });
    await openSim(page, `?demo=1&capture=1&grid=${GRID}&steps=1`, 1080, 1080);
    await page.eval(`document.body.dataset.tight = '1'`);
    await warm(page, 55);
    const marks = [0, 30, 60, 90, 150, 240];
    let prev = 0;
    for (const frame of marks) {
      if (frame > prev) await tick(page, (frame - prev) * 2);
      const file = `/tmp/maxwell-spot/t${String(frame / 30).padStart(2, '0')}.png`;
      await grabComposite(page, file, 1080, 1080, 1.15);
      console.log(file, pngStats(file));
      prev = frame;
    }
  } else if (MODE === 'probe') {
    await openSim(page, `?demo=1&capture=1&grid=${GRID}&steps=8`, 1080, 1080);
    mkdirSync('/tmp/maxwell-probe', { recursive: true });
    await warm(page, 0);
    const meta = await page.eval(`({shot: document.body.dataset.shot, bpr: document.body.dataset.bpr, pad: document.body.dataset.pad, padEnergy: document.body.dataset.padEnergy, dpr: devicePixelRatio, cw: document.querySelector('#sim').clientWidth})`);
    console.log('meta', meta);
    await grabComposite(page, '/tmp/maxwell-probe/empty.png', 1080, 1080);
    const t0 = Date.now();
    await warm(page, 8);
    console.log(`20 warm frames ${(Date.now() - t0).toFixed(0)} ms`);
    await grabComposite(page, '/tmp/maxwell-probe/warm.png', 1080, 1080);
    await tick(page, 60);
    await grabComposite(page, '/tmp/maxwell-probe/1s.png', 1080, 1080);
    for (const f of ['empty', 'warm', '1s']) {
      console.log(f, pngStats(`/tmp/maxwell-probe/${f}.png`));
    }
    const gpu = await page.eval(`document.body.dataset.gpu || document.body.dataset.backend`);
    console.log('gpu', gpu);
  } else if (MODE === 'stills') {
    mkdirSync('media', { recursive: true });
    const w = 1080;
    const h = 1080;
    const g = `grid=${GRID}&steps=8&capture=1`;
    await still(page, { query: `?preset=wifi&view=energy&${g}`, file: 'media/wifi-heatmap.png', width: w, height: h, warmFrames: 320 });
    await still(page, { query: `?preset=double-slit&${g}`, file: 'media/double-slit.png', width: w, height: h, warmFrames: 180 });
    await still(page, { query: `?preset=phased-array&steer=40&${g}`, file: 'media/phased-array.png', width: w, height: h, warmFrames: 150 });
    await still(page, { query: `?preset=pcb-bend&${g}`, file: 'media/pcb-bend.png', width: w, height: h, warmFrames: 160 });
  } else if (MODE === 'video') {
    mkdirSync('media', { recursive: true });
    const which = process.env.WHICH ?? 'square';
    if (which === 'square' || which === 'both') {
      await recordDemo(page, { width: 1080, height: 1080, dir: '/tmp/maxwell-sq', tight: true, zoom: 1.15 });
      encodeMp4('/tmp/maxwell-sq', 'media/demo-1080.mp4');
      encodeGif('media/demo-1080.mp4', 'media/hero.gif');
    }
    if (which === 'wide' || which === 'both') {
      await recordDemo(page, { width: 1920, height: 1080, dir: '/tmp/maxwell-wide' });
      encodeMp4('/tmp/maxwell-wide', 'media/demo-1920x1080.mp4');
    }
  } else if (MODE === 'audit') {
    await audit(page);
    await auditNoGpu();
  } else if (MODE === 'all') {
    mkdirSync('media', { recursive: true });
    await recordDemo(page, { width: 1080, height: 1080, dir: '/tmp/maxwell-sq', tight: true, zoom: 1.15 });
    encodeMp4('/tmp/maxwell-sq', 'media/demo-1080.mp4');
    encodeGif('media/demo-1080.mp4', 'media/hero.gif');
    await recordDemo(page, { width: 1920, height: 1080, dir: '/tmp/maxwell-wide' });
    encodeMp4('/tmp/maxwell-wide', 'media/demo-1920x1080.mp4');
    const g = `grid=${GRID}&steps=8&capture=1`;
    await still(page, { query: `?preset=wifi&view=energy&${g}`, file: 'media/wifi-heatmap.png', width: 1080, height: 1080, warmFrames: 320 });
    await still(page, { query: `?preset=double-slit&${g}`, file: 'media/double-slit.png', width: 1080, height: 1080, warmFrames: 180 });
    await still(page, { query: `?preset=phased-array&steer=40&${g}`, file: 'media/phased-array.png', width: 1080, height: 1080, warmFrames: 150 });
    await still(page, { query: `?preset=pcb-bend&${g}`, file: 'media/pcb-bend.png', width: 1080, height: 1080, warmFrames: 160 });
    await audit(page);
    await auditNoGpu();
  } else {
    throw new Error(`unknown mode ${MODE}`);
  }
  page.ws.close();
  console.log('done', MODE);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
