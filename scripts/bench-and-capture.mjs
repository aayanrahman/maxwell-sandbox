/**
 * Headless Chromium verification, performance benchmark (first-load time & FPS
 * with WebGPU/SwiftShader), and PR screenshot capture.
 *
 * Outputs screenshots to /opt/cursor/artifacts/ (for PR attachments) and prints
 * a JSON summary of timing, backend, FPS, and console errors.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const CHROME = process.env.CHROME ?? '/usr/local/bin/google-chrome';
const PORT = 4181;
const CDP_PORT = 9231;
const BASE = `http://127.0.0.1:${PORT}`;
const ARTIFACTS_DIR = process.env.ARTIFACTS_DIR ?? '/opt/cursor/artifacts';

const CHROME_ARGS = [
  '--headless=new',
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
];

async function waitUrl(url, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      /* retry */
    }
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === 'Runtime.exceptionThrown') {
        this.errors.push(msg.params?.exceptionDetails?.text || 'exception');
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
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
  close() {
    this.ws.close();
  }
}

async function openCdp(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('No page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  const cdp = new Cdp(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return cdp;
}

async function evalJs(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || 'evaluate failed');
  }
  return res.result?.value;
}

async function snap(cdp, file) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(file, Buffer.from(data, 'base64'));
}

async function measureRafFps(cdp, durationMs = 1500) {
  return evalJs(
    cdp,
    `new Promise((resolve) => {
      let frames = 0;
      const t0 = performance.now();
      const tick = (now) => {
        frames++;
        if (now - t0 >= ${durationMs}) {
          resolve(Number(((frames * 1000) / (now - t0)).toFixed(1)));
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })`,
  );
}

async function main() {
  mkdirSync(ARTIFACTS_DIR, { recursive: true });
  const server = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
    stdio: 'ignore',
  });
  const profileDir = `/tmp/chrome-bench-${CDP_PORT}`;
  rmSync(profileDir, { recursive: true, force: true });
  mkdirSync(profileDir, { recursive: true });
  const chrome = spawn(CHROME, [...CHROME_ARGS, `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profileDir}`, 'about:blank'], {
    stdio: 'ignore',
  });

  try {
    await waitUrl(BASE);
    await waitUrl(`http://127.0.0.1:${CDP_PORT}/json/version`);
    const cdp = await openCdp(CDP_PORT);

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // 1. Measure Home Gallery first-load time & FPS
    const t0 = performance.now();
    await cdp.send('Page.navigate', { url: `${BASE}/` });
    while (performance.now() - t0 < 10000) {
      const ready = await evalJs(cdp, `document.body.dataset.ready === '1' && document.querySelectorAll('.demo-tile canvas').length >= 9`);
      if (ready) break;
      await delay(30);
    }
    const galleryFirstLoadMs = Math.round(performance.now() - t0);
    await delay(500);
    const galleryFps = await measureRafFps(cdp, 1500);
    await snap(cdp, `${ARTIFACTS_DIR}/gallery-home.png`);

    // 2. Live demo benchmark on WebGPU (?demo=beam)
    const t1 = performance.now();
    await cdp.send('Page.navigate', { url: `${BASE}/?demo=beam` });
    while (performance.now() - t1 < 12000) {
      const ready = await evalJs(cdp, `document.body.dataset.ready === '1'`);
      if (ready) break;
      await delay(40);
    }
    const demoFirstLoadMs = Math.round(performance.now() - t1);
    await delay(1200);
    const demoBackend = await evalJs(cdp, `({ backend: document.body.dataset.backend, grid: document.body.dataset.grid, gpu: document.body.dataset.gpu, fps: document.body.dataset.fps })`);
    const demoFps = await measureRafFps(cdp, 1500);

    // Capture visible live-demo screenshots via WebGL2 (SwiftShader Vulkan swapchain doesn't composite into headless captureScreenshot)
    await cdp.send('Page.navigate', { url: `${BASE}/?demo=beam&backend=webgl2&steer=24` });
    await delay(2200);
    await snap(cdp, `${ARTIFACTS_DIR}/demo-beam.png`);

    // Open "What am I seeing?" popover for screenshot
    await evalJs(cdp, `document.querySelector('button[aria-label="What am I seeing?"]')?.click()`);
    await delay(350);
    await snap(cdp, `${ARTIFACTS_DIR}/demo-beam-popover.png`);

    // 3. Live demo: Wi-Fi Apartment (?preset=wifi)
    await cdp.send('Page.navigate', { url: `${BASE}/?preset=wifi&backend=webgl2` });
    await delay(2600);
    await snap(cdp, `${ARTIFACTS_DIR}/demo-wifi.png`);

    // 4. Coming Soon view (?demo=cloak)
    await cdp.send('Page.navigate', { url: `${BASE}/?demo=cloak` });
    await delay(900);
    await snap(cdp, `${ARTIFACTS_DIR}/demo-cloak-soon.png`);

    // 5. Verify Esc returns cleanly to gallery
    await evalJs(cdp, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await delay(400);
    const backToGallery = await evalJs(cdp, `document.body.dataset.view === 'gallery' && location.search === ''`);

    const report = {
      galleryFirstLoadMs,
      galleryFps,
      demoFirstLoadMs,
      demoFps,
      demoBackend,
      escReturnedToGallery: backToGallery,
      consoleErrors: cdp.errors,
      screenshots: [
        `${ARTIFACTS_DIR}/gallery-home.png`,
        `${ARTIFACTS_DIR}/demo-beam.png`,
        `${ARTIFACTS_DIR}/demo-beam-popover.png`,
        `${ARTIFACTS_DIR}/demo-wifi.png`,
        `${ARTIFACTS_DIR}/demo-cloak-soon.png`,
      ],
    };
    console.log(JSON.stringify(report, null, 2));
    cdp.close();
  } finally {
    chrome.kill('SIGKILL');
    server.kill('SIGKILL');
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* ignore chrome child race */
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
