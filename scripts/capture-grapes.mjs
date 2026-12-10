/**
 * Frame-by-frame 1080x1080 launch capture for ?mode=grapes.
 *
 * Outputs:
 *   media/grapes-1080.mp4      (1080x1080 H.264 30fps clip)
 *   media/grapes-hotspots.png  (1080x1080 still of grape contact-point plasma hotspot)
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const BASE = process.env.BASE ?? 'http://127.0.0.1:4173';
const PORT = Number(process.env.CDP_PORT ?? 9227);
const CHROME = process.env.CHROME ?? '/opt/google/chrome/chrome';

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
  const dir = `/tmp/chrome-grapes-${port}`;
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
  const frameDir = '/tmp/grapes-frames';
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
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1080,
      height: 1080,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: 1080,
      screenHeight: 1080,
    });

    const url = `${BASE}/?mode=grapes&capture=1`;
    console.log(`Navigating to ${url}`);
    await page.send('Page.navigate', { url });

    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      const ok = await page.eval(`document.body?.dataset?.ready === '1' && typeof window.__grapes3d === 'object'`);
      if (ok) break;
      await delay(100);
    }

    const TOTAL_FRAMES = 150; // 5.0 seconds at 30 fps
    const tStart = Date.now();

    // Warm up 220 steps of the 1.0 mm 2.45 GHz FDTD so the real Mie dimer resonance
    // builds smoothly into peak contact-point enhancement within the first 2 seconds
    for (let w = 0; w < 11; w++) {
      await page.eval(`window.__grapes3d.stepAndRender(20)`);
    }

    for (let f = 0; f < TOTAL_FRAMES; f++) {
      const t = f / 30;
      const yaw = 0.06 + Math.sin(t * 0.65) * 0.28;
      const pitch = 0.22 + Math.sin(t * 0.45) * 0.06;
      const dist = 0.112 - 0.012 * Math.min(1, t / 3.0);

      const running = true;
      const timer = Math.max(0, 15.0 * (1 - f / TOTAL_FRAMES));
      const steps = 3;
      let slicePos = 0.5;
      if (f > 60 && f < 120) {
        slicePos = 0.36 + 0.28 * (0.5 - 0.5 * Math.cos(((f - 60) / 60) * Math.PI * 2));
      }

      await page.eval(`(async () => {
        window.__grapes3d.setCamera(${yaw}, ${pitch}, ${dist});
        window.__grapes3d.setState(${running}, ${timer}, ${slicePos}, true);
        await window.__grapes3d.stepAndRender(${steps});
      })()`);

      await page.screenshot(`${frameDir}/frame-${String(f).padStart(4, '0')}.png`);
      if (f === 75) {
        const enh = await page.eval(`window.__grapes3d.getEnhancement()`);
        await page.screenshot('media/grapes-hotspots.png');
        console.log(`Saved media/grapes-hotspots.png (computed |E| enhancement = ${enh.toFixed(2)}x)`);
      }
      if (f % 30 === 0) console.log(`Captured frame ${f}/${TOTAL_FRAMES}`);
    }

    console.log(`Captured ${TOTAL_FRAMES} frames in ${((Date.now() - tStart) / 1000).toFixed(1)}s`);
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
        'media/grapes-1080.mp4',
      ],
      { stdio: 'inherit' },
    );

    console.log(
      `Done! media/grapes-1080.mp4 (${statSync('media/grapes-1080.mp4').size} B), media/grapes-hotspots.png (${statSync('media/grapes-hotspots.png').size} B)`,
    );
    ws.close();
  } finally {
    try {
      process.kill(-child.pid);
    } catch {
      /* exited */
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
