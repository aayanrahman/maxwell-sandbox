/**
 * Frame-by-frame 1080x1080 launch capture for ?mode=cow.
 *
 * Expects `npm run preview` (or `npm run dev`) running at $BASE
 * (default http://127.0.0.1:4173).
 *
 * Outputs:
 *   media/cow-1080.mp4      (1080x1080 H.264 30fps clip)
 *   media/cow-hotspots.png  (1080x1080 still of cow SAR hot spots)
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const BASE = process.env.BASE ?? 'http://127.0.0.1:4173';
const PORT = Number(process.env.CDP_PORT ?? 9225);
const CHROME = process.env.CHROME ?? '/opt/google/chrome/chrome';
const GRID = Number(process.env.GRID ?? 96);

const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu-sandbox',
  '--ignore-gpu-blocklist',
  '--enable-unsafe-swiftshader',
  '--use-gl=angle',
  '--use-angle=swiftshader-webgl',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--hide-scrollbars',
  '--window-size=1280,1280',
];

function launchChrome(port) {
  const dir = `/tmp/chrome-cow-${port}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const child = spawn(
    CHROME,
    [...CHROME_ARGS, `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, 'about:blank'],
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
      /* booting */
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
      if (msg.method === 'Runtime.consoleAPICalled' || msg.method === 'Log.entryAdded') {
        console.log('[chrome]', JSON.stringify(msg.params).slice(0, 500));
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

  async screenshot(outPath) {
    const res = await this.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      clip: { x: 0, y: 0, width: 1080, height: 1080, scale: 1 },
    });
    writeFileSync(outPath, Buffer.from(res.data, 'base64'));
  }
}

async function main() {
  mkdirSync('media', { recursive: true });
  const frameDir = '/tmp/cow-frames';
  rmSync(frameDir, { recursive: true, force: true });
  mkdirSync(frameDir, { recursive: true });

  const child = launchChrome(PORT);
  try {
    await waitCdp(PORT);
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const target = list.find((t) => t.type === 'page') ?? list[0];
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    const page = new Page(ws);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Log.enable');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1080,
      height: 1080,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: 1080,
      screenHeight: 1080,
    });

    const url = `${BASE}/?mode=cow&capture=1&backend=fallback`;
    console.log(`Navigating to ${url}`);
    await page.send('Page.navigate', { url });

    const t0 = Date.now();
    let ready = null;
    while (Date.now() - t0 < 60000) {
      ready = await page.eval(`({
        ready: document.body?.dataset?.ready || '',
        backend: document.body?.dataset?.cowBackend || '',
        hasHook: typeof window.__cow3d === 'object',
      })`);
      if (ready.ready === '1' && ready.hasHook) break;
      await delay(100);
    }
    if (!ready?.hasHook) throw new Error('Cow3D app did not become ready');
    console.log('Ready:', ready);

    const TOTAL_FRAMES = 150; // 5.0 seconds at 30 fps
    const tStart = Date.now();

    // Warm up the 150 MHz plane wave in small chunks so SwiftShader stays responsive
    for (let w = 0; w < 6; w++) {
      await page.eval(`window.__cow3d.stepAndRender(4)`);
    }

    for (let f = 0; f < TOTAL_FRAMES; f++) {
      const t = f / 30;
      // Smooth 180° aspect sweep from head-on (~25°) through flank (90°) to tail (~165°)
      const yaw = -0.45 - (f / TOTAL_FRAMES) * 2.45;
      const pitch = 0.34 + Math.sin(t * 0.6) * 0.05;
      const dist = 4.55;

      const showSlice = f >= 60 && f < 120;
      const slicePos = showSlice ? 0.22 + 0.56 * ((f - 60) / 60) : 0.5;

      await page.eval(`(async () => {
        window.__cow3d.setCamera(${yaw}, ${pitch}, ${dist});
        window.__cow3d.setSlice(2, ${slicePos}, ${showSlice}, true);
        await window.__cow3d.stepAndRender(3);
      })()`);

      const framePath = `${frameDir}/frame-${String(f).padStart(4, '0')}.png`;
      await page.screenshot(framePath);

      // Save the hero still at frame 15 (pure iconic ANSYS CFD-cow meme pose)
      if (f === 15) {
        await page.screenshot('media/cow-hotspots.png');
        console.log('Saved media/cow-hotspots.png');
      }
      if (f % 30 === 0) {
        console.log(`Captured frame ${f}/${TOTAL_FRAMES}`);
      }
    }

    const elapsedSec = ((Date.now() - tStart) / 1000).toFixed(1);
    console.log(`Captured ${TOTAL_FRAMES} frames in ${elapsedSec}s`);

    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-framerate',
        '30',
        '-i',
        `${frameDir}/frame-%04d.png`,
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-crf',
        '18',
        '-movflags',
        '+faststart',
        'media/cow-1080.mp4',
      ],
      { stdio: 'inherit' },
    );

    const mp4Size = statSync('media/cow-1080.mp4').size;
    const pngSize = statSync('media/cow-hotspots.png').size;
    console.log(`Done! media/cow-1080.mp4 (${mp4Size} B), media/cow-hotspots.png (${pngSize} B)`);
    ws.close();
  } finally {
    try {
      process.kill(-child.pid);
    } catch {
      /* already exited */
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
