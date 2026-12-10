/**
 * Frame-by-frame 1080x1080 launch capture for ?mode=cow5g ("Cow Blocks 5G").
 *
 * Outputs:
 *   media/cow5g-1080.mp4     (1080x1080 H.264 30fps clip: clear LOS -> insert cow -> shadow!)
 *   media/cow5g-shadow.png   (1080x1080 still of the 3.5 GHz bovine radio shadow)
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const BASE = process.env.BASE ?? 'http://127.0.0.1:4173';
const PORT = Number(process.env.CDP_PORT ?? 9228);
const CHROME = process.env.CHROME ?? '/opt/google/chrome/chrome';

const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu-sandbox',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--hide-scrollbars',
  '--window-size=1280,1280',
];

function launchChrome(port) {
  const dir = `/tmp/chrome-cow5g-${port}`;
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
  const frameDir = '/tmp/cow5g-frames';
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

    const url = `${BASE}/?mode=cow5g&capture=1`;
    console.log(`Navigating to ${url}`);
    await page.send('Page.navigate', { url });

    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      const ok = await page.eval(`document.body?.dataset?.ready === '1' && typeof window.__cow5g === 'object'`);
      if (ok) break;
      await delay(100);
    }

    // Start with clear 5G line-of-sight (no cow) fully warmed up so phone starts at 0.0 dB (4 bars)
    await page.eval(`(async () => {
      window.__cow5g.setCowPresent(false);
      await window.__cow5g.stepAndRender(750);
    })()`);

    const TOTAL_FRAMES = 150; // 5.0 seconds at 30 fps
    const tStart = Date.now();

    for (let f = 0; f < TOTAL_FRAMES; f++) {
      // Frame 0..35 (0.0-1.2s): Clear 3.5 GHz 5G signal (0.0 dB, 4 bars)
      // Frame 36..149 (1.2-5.0s): Insert the cow -> radio shadow forms, signal plunges!
      if (f === 36) {
        await page.eval(`window.__cow5g.setCowPresent(true)`);
      }

      await page.eval(`window.__cow5g.stepAndRender(8)`);
      await page.screenshot(`${frameDir}/frame-${String(f).padStart(4, '0')}.png`);

      if (f === 120) {
        await page.screenshot('media/cow5g-shadow.png');
        const drop = await page.eval(`window.__cow5g.getDropDb()`);
        console.log(`Saved media/cow5g-shadow.png (signal drop: ${drop.toFixed(1)} dB)`);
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
        'media/cow5g-1080.mp4',
      ],
      { stdio: 'inherit' },
    );

    console.log(
      `Done! media/cow5g-1080.mp4 (${statSync('media/cow5g-1080.mp4').size} B), media/cow5g-shadow.png (${statSync('media/cow5g-shadow.png').size} B)`,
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
