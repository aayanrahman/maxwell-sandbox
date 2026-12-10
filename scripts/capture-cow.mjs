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

    const url = `${BASE}/?mode=cow&capture=1&clean=1`;
    console.log(`Navigating to ${url}`);
    await page.send('Page.navigate', { url });

    const t0 = Date.now();
    let ready = null;
    while (Date.now() - t0 < 60000) {
      ready = await page.eval(`({
        ready: document.body?.dataset?.ready || '',
        backend: document.body?.dataset?.cowBackend || '',
        hasHook: typeof window.__cow3d === 'object',
        cowTriangles: window.__cow3d?.cowTriangles || 0,
      })`);
      if (ready.ready === '1' && ready.hasHook) break;
      await delay(100);
    }
    if (!ready?.hasHook) throw new Error('Cow3D app did not become ready');
    console.log('Ready:', ready);

    const TOTAL_FRAMES = 180; // 6.0 seconds at 30 fps
    const tStart = Date.now();

    // Warm up 360 steps of the high-res 112x68x68 150 MHz FDTD plane wave so the wave
    // completely traverses the Holstein cow & ground plane into full steady-state scattering
    for (let w = 0; w < 30; w++) {
      await page.eval(`window.__cow3d.stepAndRender(12)`);
    }

    // Capture dedicated 1080x1080 stills in the exact CFD-meme 3/4 view (clean mode, zero UI overlap)
    await page.eval(`(async () => {
      window.__cow3d.setYawDeg(0);
      window.__cow3d.setCamera(-0.58, 0.28, 4.45);
      window.__cow3d.setSlice(2, 0.5, false, false);
      window.__cow3d.setFieldBlend(0.0);
      await window.__cow3d.stepAndRender(0);
    })()`);
    await page.screenshot('media/cow-photoreal.png');
    console.log('Saved media/cow-photoreal.png');

    await page.eval(`(async () => {
      window.__cow3d.setSlice(2, 0.5, false, true);
      window.__cow3d.setFieldBlend(0.58);
      await window.__cow3d.stepAndRender(0);
    })()`);
    await page.screenshot('media/cow-hotspots.png');
    console.log('Saved media/cow-hotspots.png');

    await page.eval(`(async () => {
      window.__cow3d.setSlice(2, 0.5, false, true);
      window.__cow3d.setFieldBlend(0.96);
      await window.__cow3d.stepAndRender(0);
    })()`);
    await page.screenshot('media/cow-meme.png');
    console.log('Saved media/cow-meme.png');

    for (let f = 0; f < TOTAL_FRAMES; f++) {
      const t = f / 30;
      const isJetPhase = f >= 120;

      if (f === 120) {
        // Switch to Generic 16 m PEC Stealth Jet in the SAME 150 MHz solver and warm up 280 steps
        await page.eval(`window.__cow3d.setTarget('jet')`);
        for (let w = 0; w < 24; w++) {
          await page.eval(`window.__cow3d.stepAndRender(12)`);
        }
      }

      if (!isJetPhase) {
        // 0..24: Photoreal PBR cow -> smoothly reveals live glowing FDTD field & arrows (hero 0.58 -> meme 0.90)
        const u = f / 120;
        const blend = f < 18 ? 0.0 : f < 45 ? ((f - 18) / 27) * 0.62 : 0.62 + 0.30 * Math.min(1, (f - 45) / 45);
        const yaw = -0.58 + u * 1.35;
        const pitch = 0.28 + Math.sin(t * 0.7) * 0.05;
        const dist = 4.45;
        const aspectDeg = u * 180;
        const showSlice = f >= 72 && f < 110;
        const slicePos = showSlice ? 0.25 + 0.50 * ((f - 72) / 38) : 0.5;
        const showArrows = f >= 24;

        await page.eval(`(async () => {
          window.__cow3d.setYawDeg(${aspectDeg});
          window.__cow3d.setCamera(${yaw}, ${pitch}, ${dist});
          window.__cow3d.setFieldBlend(${blend});
          window.__cow3d.setSlice(2, ${slicePos}, ${showSlice}, ${showArrows});
          await window.__cow3d.stepAndRender(2);
        })()`);
      } else {
        // Generic Faceted PEC Stealth Jet at the exact same 150 MHz VHF band
        const jf = f - 120;
        const u = jf / 60;
        const yaw = -0.52 + u * 1.45;
        const pitch = 0.34 + Math.sin(u * Math.PI) * 0.08;
        const dist = 4.85;
        const aspectDeg = u * 180;
        const showSlice = jf >= 25 && jf < 52;
        const slicePos = showSlice ? 0.30 + 0.40 * ((jf - 25) / 27) : 0.5;

        await page.eval(`(async () => {
          window.__cow3d.setYawDeg(${aspectDeg});
          window.__cow3d.setCamera(${yaw}, ${pitch}, ${dist});
          window.__cow3d.setFieldBlend(0.85);
          window.__cow3d.setSlice(2, ${slicePos}, ${showSlice}, true);
          await window.__cow3d.stepAndRender(2);
        })()`);
      }

      const framePath = `${frameDir}/frame-${String(f).padStart(4, '0')}.png`;
      await page.screenshot(framePath);

      if (f === 134) {
        await page.screenshot('media/jet-hotspots.png');
        console.log('Saved media/jet-hotspots.png');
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
