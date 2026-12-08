/**
 * Deterministic launch clip (media/demo-1080.mp4), OG card (public/og.png),
 * and desktop/phone stills of the apartment heatmap at steady state.
 * Uses WebGL2 + `?capture=1` so software-GPU speed never stutters the clip.
 *
 *   BASE=http://127.0.0.1:4173 node scripts/apartment-shot.mjs
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, copyFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const BASE = process.env.BASE ?? 'http://127.0.0.1:4173';
const PORT = Number(process.env.CDP_PORT ?? 9333);
const CHROME = process.env.CHROME ?? '/opt/google/chrome/chrome';
const OUT = process.env.OUT ?? 'media';

const CHROME_ARGS = [
  '--headless=new',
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
  '--window-size=1280,1080',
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
        capture: typeof window.__maxwell,
        notice: !!document.querySelector('.notice'),
      })`);
      if (state.notice || (state.ready === '1' && state.capture === 'object')) return state;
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
  await page.eval(`window.dispatchEvent(new Event('resize'))`);
  await delay(120);
}

const child = launchChrome();
try {
  await waitCdp();
  const page = await connect();
  mkdirSync(OUT, { recursive: true });
  mkdirSync('/opt/cursor/artifacts', { recursive: true });

  const url = `${BASE}/?preset=wifi&backend=webgl2&grid=1024&view=energy&capture=1`;
  await setViewport(page, 1080, 1080, false);
  const state = await page.goto(url);
  console.log('open', JSON.stringify(state));

  // Keep #sim visible for direct WebGL2 screenshots while hiding FPS/toolbar in tight mode.
  await page.eval(`(() => {
    document.body.dataset.tight = '1';
    const sim = document.querySelector('#sim');
    if (sim) sim.style.visibility = 'visible';
    window.dispatchEvent(new Event('resize'));
  })()`);
  await delay(150);

  const dir = '/tmp/apt-launch-frames';
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const stepsPerFrame = 16;
  const maxAnimFrames = 240;
  let fi = 0;
  let settledFrame = -1;
  const t0 = Date.now();

  // Warm a small initial ring so frame 0 already shows the router active.
  await page.eval(`window.__maxwell.advance(32, true, true)`);

  for (let i = 0; i < maxAnimFrames; i++) {
    const shouldSample = i === 0 || i % 4 === 0 || settledFrame >= 0;
    const res = await page.eval(`window.__maxwell.advance(${stepsPerFrame}, ${shouldSample}, true)`);
    const file = `${dir}/f${String(fi).padStart(4, '0')}.png`;
    await page.shot(file, 1080, 1080);
    fi++;

    if (res.steady?.settled && settledFrame < 0) {
      settledFrame = i;
      console.log(`settled at frame ${i}, simTime=${res.time}, elapsed=${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
    if (i % 30 === 0 || i === settledFrame) {
      const snap = await page.eval(`({
        time: ${res.time},
        steady: document.body.dataset.steady || '',
        progress: document.body.dataset.settleProgress || '',
        offset: document.body.dataset.offset || '',
        rmse: document.body.dataset.rmse || '',
        mae: document.body.dataset.mae || '',
        spearman: document.body.dataset.spearman || '',
        arrived: document.body.dataset.arrived || '',
      })`);
      console.log(`frame ${i} (${((Date.now() - t0) / 1000).toFixed(0)}s)`, JSON.stringify(snap));
    }
    // Keep 12 live frames after settling, then hold.
    if (settledFrame >= 0 && i >= settledFrame + 12) break;
  }

  // Hold on the settled steady-state frame for 2.5 seconds (75 frames at 30 fps).
  const lastFile = `${dir}/f${String(fi - 1).padStart(4, '0')}.png`;
  for (let h = 0; h < 75; h++) {
    copyFileSync(lastFile, `${dir}/f${String(fi).padStart(4, '0')}.png`);
    fi++;
  }
  console.log(`total video frames: ${fi} (${(fi / 30).toFixed(1)}s at 30fps)`);

  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-framerate', '30',
    '-i', `${dir}/f%04d.png`,
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-crf', '20',
    '-preset', 'medium',
    '-movflags', '+faststart',
    '-an',
    `${OUT}/demo-1080.mp4`,
  ], { stdio: 'inherit' });
  const mp4Mb = statSync(`${OUT}/demo-1080.mp4`).size / 1e6;
  console.log(`${OUT}/demo-1080.mp4: ${mp4Mb.toFixed(2)} MB`);
  copyFileSync(`${OUT}/demo-1080.mp4`, '/opt/cursor/artifacts/demo-1080.mp4');

  // OG card: 1200x630, tight mode, settled steady-state heatmap.
  await setViewport(page, 1200, 630, false);
  await page.eval(`window.__maxwell.paint()`);
  await delay(150);
  await page.shot('public/og.png', 1200, 630);
  copyFileSync('public/og.png', '/opt/cursor/artifacts/after-og.png');

  // Desktop still: 1280x800 with full UI chrome.
  await page.eval(`document.body.dataset.tight = ''`);
  await setViewport(page, 1280, 800, false);
  await page.eval(`window.__maxwell.paint()`);
  await delay(150);
  await page.shot(`${OUT}/apartment-desktop.png`, 1280, 800);
  copyFileSync(`${OUT}/apartment-desktop.png`, '/opt/cursor/artifacts/after-desktop.png');

  // Phone still: 390x844.
  await setViewport(page, 390, 844, true);
  await page.eval(`window.__maxwell.paint()`);
  await delay(150);
  await page.shot(`${OUT}/apartment-phone.png`, 390, 844);
  copyFileSync(`${OUT}/apartment-phone.png`, '/opt/cursor/artifacts/after-phone.png');

  console.log('logs:', page.logs.slice(-10));
  try { page.ws.close(); } catch { /* ignore */ }
} finally {
  try { process.kill(-child.pid); } catch { try { child.kill(); } catch { /* ignore */ } }
}
