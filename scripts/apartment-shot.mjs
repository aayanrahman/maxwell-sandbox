/**
 * Stills and a short square clip of the apartment heatmap.
 * Forces WebGL2: a headless WebGPU swapchain readback has come back black.
 *
 *   node scripts/apartment-shot.mjs
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const BASE = process.env.BASE ?? 'http://127.0.0.1:5173';
const PORT = Number(process.env.CDP_PORT ?? 9333);
const CHROME = process.env.CHROME ?? '/opt/google/chrome/chrome';
const OUT = process.env.OUT ?? 'media';

const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu-sandbox',
  '--ignore-gpu-blocklist',
  '--enable-unsafe-webgpu',
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
  '--enable-webgl',
  '--disable-features=WebGPU',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--hide-scrollbars',
  '--window-size=1280,800',
];

function launchChrome() {
  const dir = `/tmp/chrome-apt-${PORT}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const child = spawn(CHROME, [...CHROME_ARGS, `--remote-debugging-port=${PORT}`, `--user-data-dir=${dir}`, 'about:blank'], {
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
  return child;
}

async function waitCdp() {
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (res.ok) return;
    } catch {
      /* booting */
    }
    await delay(150);
  }
  throw new Error('chrome debug port did not open');
}

class Page {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.logs = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (msg.params?.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
        this.logs.push(text.slice(0, 300));
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        this.logs.push('EXC ' + JSON.stringify(msg.params?.exceptionDetails?.exception?.description ?? msg.params).slice(0, 400));
      }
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
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 800));
    return res.result?.value;
  }
  async goto(url) {
    await this.send('Page.navigate', { url });
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      const state = await this.eval(`({
        ready: document.body?.dataset?.ready || '',
        backend: document.body?.dataset?.backend || '',
        grid: document.body?.dataset?.grid || '',
        notice: !!document.querySelector('.notice'),
        text: (document.querySelector('.notice')?.innerText || '').slice(0, 240),
        err: document.body?.dataset?.selftest || '',
      })`);
      if (state.notice || state.ready === '1') return state;
      await delay(100);
    }
    throw new Error('page did not become ready');
  }
  async shot(file, width, height) {
    const shot = await this.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      clip: { x: 0, y: 0, width, height, scale: 1 },
    });
    writeFileSync(file, Buffer.from(shot.data, 'base64'));
  }
}

async function connect() {
  const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
  const tab = list.find((t) => t.type === 'page');
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  const page = new Page(ws);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  return page;
}

async function setViewport(page, width, height, mobile) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile,
    screenWidth: width,
    screenHeight: height,
  });
}

const child = launchChrome();
await waitCdp();
const page = await connect();
mkdirSync(OUT, { recursive: true });
mkdirSync('/opt/cursor/artifacts', { recursive: true });

const url = `${BASE}/?preset=wifi&backend=webgl2&grid=1024&view=energy`;
await setViewport(page, 1280, 800, false);
const state = await page.goto(url);
console.log('open', JSON.stringify(state));
console.log('logs', page.logs.slice(-8));

const info = await page.eval(`({
  scale: document.querySelector('.readout-scale')?.textContent || '',
  note: document.querySelector('.readout-note')?.textContent || '',
  err: document.querySelector('.readout-err')?.textContent || '',
  dots: document.querySelector('#overlay') ? 1 : 0,
  tools: document.querySelector('.apt')?.hidden === false,
})`);
console.log('ui', JSON.stringify(info));

// Square frames while the wave crosses the flat. SwiftShader is a few steps a second.
await setViewport(page, 1080, 1080, false);
await page.eval(`document.body.dataset.tight = '1'`);
await delay(300);
const dir = '/tmp/apt-frames';
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const t0 = Date.now();
let last = '';
let fi = 0;
while (Date.now() - t0 < 120000) {
  const snap = await page.eval(`({
    fps: document.body.dataset.fps || '',
    exposure: document.body.dataset.exposure || '',
    offset: document.body.dataset.offset || '',
    rmse: document.body.dataset.rmse || '',
    spearman: document.body.dataset.spearman || '',
    arrived: document.body.dataset.arrived || '',
    note: document.querySelector('.readout-note')?.textContent || '',
  })`);
  const line = JSON.stringify(snap);
  if (line !== last) {
    console.log('tick', Math.round((Date.now() - t0) / 1000), line);
    last = line;
  }
  if (fi < 40) {
    await page.shot(`${dir}/f${String(fi).padStart(3, '0')}.png`, 1080, 1080);
    fi++;
  }
  if (snap.exposure === '1' && Number(snap.arrived) >= 8 && Date.now() - t0 > 90000) break;
  await delay(4500);
}
console.log('frames', fi);

await page.eval(`document.body.dataset.tight = ''`);
await setViewport(page, 1280, 800, false);
await delay(500);
await page.shot(`${OUT}/apartment-desktop.png`, 1280, 800);
await page.shot('/opt/cursor/artifacts/apartment-desktop.png', 1280, 800);

await setViewport(page, 390, 844, true);
await delay(700);
await page.shot(`${OUT}/apartment-phone.png`, 390, 844);
await page.shot('/opt/cursor/artifacts/apartment-phone.png', 390, 844);
console.log('tail logs', page.logs.slice(-12));
if (fi > 1) {
  execFileSync('ffmpeg', [
    '-y', '-framerate', '4', '-i', `${dir}/f%03d.png`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    `${OUT}/apartment-1080.mp4`,
  ], { stdio: 'inherit' });
  execFileSync('cp', [`${OUT}/apartment-1080.mp4`, '/opt/cursor/artifacts/apartment-1080.mp4']);
}
try { page.ws.close(); } catch { /* ignore */ }
try { process.kill(-child.pid); } catch { try { child.kill(); } catch { /* ignore */ } }
