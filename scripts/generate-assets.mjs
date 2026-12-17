/**
 * Generate crisp OG/Twitter cards (1200x630) for home and every demo route,
 * plus app icons (180x180 apple-touch-icon.png and 512x512 icon-512.png).
 *
 * Uses headless Chrome against a local `vite preview` server so every OG card
 * renders real FDTD wavefields from the app's own mini-sim engine and self-hosted Inter font.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const CHROME = process.env.CHROME ?? '/usr/local/bin/google-chrome';
const PORT = 4179;
const CDP_PORT = 9229;
const BASE = `http://127.0.0.1:${PORT}`;

const CHROME_ARGS = [
  '--headless=new',
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu-sandbox',
  '--ignore-gpu-blocklist',
  '--enable-unsafe-webgpu',
  '--enable-unsafe-swiftshader',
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
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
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

async function setViewport(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

async function snap(cdp, outPath) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(outPath, Buffer.from(data, 'base64'));
}

async function evalJs(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || 'Runtime.evaluate failed');
  }
  return res.result?.value;
}

async function main() {
  mkdirSync('public/og', { recursive: true });

  const server = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
    stdio: 'ignore',
  });
  const profileDir = `/tmp/chrome-og-${CDP_PORT}`;
  rmSync(profileDir, { recursive: true, force: true });
  mkdirSync(profileDir, { recursive: true });
  const chrome = spawn(CHROME, [...CHROME_ARGS, `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profileDir}`, 'about:blank'], {
    stdio: 'ignore',
  });

  try {
    await waitUrl(BASE);
    await waitUrl(`http://127.0.0.1:${CDP_PORT}/json/version`);
    const cdp = await openCdp(CDP_PORT);

    // 1. App icons from favicon.svg
    const svgText = readFileSync('public/favicon.svg', 'utf8');
    const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svgText).toString('base64')}`;

    for (const [file, size] of [
      ['public/apple-touch-icon.png', 180],
      ['public/icon-512.png', 512],
    ]) {
      await setViewport(cdp, size, size);
      await cdp.send('Page.navigate', { url: 'about:blank' });
      await delay(100);
      await evalJs(
        cdp,
        `document.body.style.cssText='margin:0;background:#05070c;display:grid;place-items:center;width:${size}px;height:${size}px;overflow:hidden;';
         document.body.innerHTML='<img src="${svgDataUrl}" style="width:${size}px;height:${size}px;display:block;" />';`,
      );
      await delay(150);
      await snap(cdp, file);
      console.log(`Generated ${file} (${size}x${size})`);
    }

    // 2. Load the live gallery to grab real FDTD wave frames for all 9 demos
    await setViewport(cdp, 1200, 630);
    await cdp.send('Page.navigate', { url: `${BASE}/` });
    await delay(1200);

    const tileData = await evalJs(
      cdp,
      `(() => {
        const tiles = [...document.querySelectorAll('.demo-tile')];
        return tiles.map((el) => {
          const canvas = el.querySelector('canvas');
          return {
            id: el.dataset.demoId,
            title: el.querySelector('.demo-tile__title')?.textContent?.trim() || '',
            hook: el.querySelector('.demo-tile__hook')?.textContent?.trim() || '',
            tag: el.querySelector('.demo-tile__tag')?.textContent?.trim() || '',
            dataUrl: canvas ? canvas.toDataURL('image/png') : '',
          };
        });
      })()`,
    );

    if (!Array.isArray(tileData) || tileData.length === 0) {
      throw new Error('Failed to capture live gallery tile frames');
    }

    // 3. Home OG card (1200x630): crisp dark-lab showcase with 6 live FDTD wave tiles + bold title
    const homeFrames = tileData.slice(0, 6);
    await evalJs(
      cdp,
      `(() => {
        const frames = ${JSON.stringify(homeFrames)};
        document.body.innerHTML = '';
        document.body.style.cssText = 'margin:0;width:1200px;height:630px;overflow:hidden;background:radial-gradient(900px 500px at 20% 0%, rgba(56,189,248,0.16), transparent 65%), radial-gradient(700px 450px at 90% 95%, rgba(251,146,60,0.11), transparent 65%), #05070c;font-family:"Inter Variable","Inter",sans-serif;color:#f1f5f9;display:grid;grid-template-columns:1.05fr 1.15fr;gap:36px;padding:48px 54px;box-sizing:border-box;align-items:center;';
        const left = document.createElement('div');
        left.innerHTML = \`
          <div style="display:inline-flex;align-items:center;gap:10px;padding:6px 14px;border-radius:999px;border:1px solid rgba(56,189,248,0.34);background:rgba(56,189,248,0.1);color:#7dd3fc;font-size:14px;font-weight:600;letter-spacing:0.03em;margin-bottom:22px;">
            <span style="width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 10px #34d399;"></span>
            2D FDTD · WebGPU · 60 FPS
          </div>
          <h1 style="margin:0 0 18px;font-size:56px;line-height:1.04;letter-spacing:-0.035em;font-weight:700;">Maxwell Sandbox</h1>
          <p style="margin:0 0 28px;font-size:22px;line-height:1.42;color:#94a3b8;max-width:24ch;">Real-time Maxwell’s equations in your browser. Bend, steer, and trap electromagnetic waves.</p>
          <div style="font-size:15px;color:#64748b;font-weight:500;">maxwell-sandbox-five.vercel.app</div>
        \`;
        const right = document.createElement('div');
        right.style.cssText = 'display:grid;grid-template-columns:repeat(2,1fr);gap:14px;';
        for (const f of frames) {
          const card = document.createElement('div');
          card.style.cssText = 'position:relative;border-radius:14px;overflow:hidden;border:1px solid rgba(255,255,255,0.12);background:#090d16;box-shadow:0 12px 30px rgba(0,0,0,0.5);aspect-ratio:16/10;';
          card.innerHTML = \`
            <img src="\${f.dataUrl}" style="width:100%;height:100%;object-fit:cover;display:block;" />
            <div style="position:absolute;inset:0;background:linear-gradient(to top, rgba(5,7,12,0.88) 0%, transparent 55%);"></div>
            <div style="position:absolute;left:12px;bottom:10px;font-size:14px;font-weight:600;letter-spacing:-0.01em;">\${f.title}</div>
          \`;
          right.append(card);
        }
        document.body.append(left, right);
      })()`,
    );
    await delay(150);
    await snap(cdp, 'public/og.png');
    await snap(cdp, 'public/og/home.png');
    console.log('Generated public/og.png & public/og/home.png');

    // 4. Per-demo OG cards (1200x630)
    for (const demo of tileData) {
      await evalJs(
        cdp,
        `(() => {
          const d = ${JSON.stringify(demo)};
          document.body.innerHTML = '';
          document.body.style.cssText = 'margin:0;width:1200px;height:630px;overflow:hidden;position:relative;background:#05070c;font-family:"Inter Variable","Inter",sans-serif;color:#f1f5f9;';
          document.body.innerHTML = \`
            <img src="\${d.dataUrl}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;filter:saturate(1.15);" />
            <div style="position:absolute;inset:0;background:linear-gradient(90deg, rgba(5,7,12,0.92) 0%, rgba(5,7,12,0.68) 48%, rgba(5,7,12,0.18) 100%), linear-gradient(to top, rgba(5,7,12,0.82) 0%, transparent 45%);"></div>
            <div style="position:relative;z-index:2;height:100%;display:flex;flex-direction:column;justify-content:space-between;padding:52px 60px;box-sizing:border-box;">
              <div style="display:flex;align-items:center;justify-content:space-between;">
                <span style="font-size:18px;font-weight:600;letter-spacing:-0.015em;color:#e2e8f0;">Maxwell Sandbox</span>
                <span style="padding:6px 14px;border-radius:999px;border:1px solid rgba(56,189,248,0.38);background:rgba(11,16,27,0.75);color:#7dd3fc;font-size:14px;font-weight:600;">\${d.tag}</span>
              </div>
              <div style="max-width:680px;">
                <h1 style="margin:0 0 16px;font-size:62px;line-height:1.05;letter-spacing:-0.035em;font-weight:700;">\${d.title}</h1>
                <p style="margin:0;font-size:24px;line-height:1.4;color:#cbd5e1;">\${d.hook}</p>
              </div>
              <div style="display:flex;align-items:center;gap:14px;font-size:15px;color:#94a3b8;font-weight:500;">
                <span>Real-time 2D FDTD Maxwell Solver</span>
                <span style="opacity:0.4;">·</span>
                <span>WebGPU</span>
              </div>
            </div>
          \`;
        })()`,
      );
      await delay(100);
      const out = `public/og/${demo.id}.png`;
      await snap(cdp, out);
      console.log(`Generated ${out}`);
    }

    cdp.close();
  } finally {
    chrome.kill('SIGKILL');
    server.kill('SIGKILL');
    rmSync(profileDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
