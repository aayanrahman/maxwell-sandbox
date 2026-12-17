/**
 * End-to-end headless Chromium verification + PR screenshot capture for the
 * three hero demos (cloak, faraday, stealth):
 *  1) Verifies WebGPU compute pipelines & physics readbacks via ?capture=1
 *     (avoids SwiftShader's headless Vulkan swapchain-present quirk, same as src/sim/webgpu.ts).
 *  2) Verifies live UI + interactive controls + WebGL2 compositor rendering and
 *     saves high-DPI screenshots under docs/screenshots/<demo>/.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const CHROME =
  process.env.CHROME ??
  (existsSync('/opt/google/chrome/chrome') ? '/opt/google/chrome/chrome' : '/usr/local/bin/google-chrome');
const PORT = 4183;
const CDP_PORT = 9233;
const BASE = `http://127.0.0.1:${PORT}`;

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
        const d = msg.params?.exceptionDetails;
        this.errors.push(d?.exception?.description || d?.text || 'Runtime.exceptionThrown');
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        this.errors.push(msg.params.entry.text);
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
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result?.value;
  }
  async screenshot(path) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path, Buffer.from(data, 'base64'));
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
  await cdp.send('Log.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 2,
    mobile: false,
  });
  return cdp;
}

async function gotoAndWaitReady(cdp, url, waitReady = true) {
  cdp.errors.length = 0;
  await cdp.send('Page.navigate', { url });
  await delay(250);
  if (!waitReady) {
    await delay(800);
    return;
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    const ready = await cdp.eval(`document.body.dataset.ready === '1'`);
    if (ready) return;
    await delay(100);
  }
  const text = await cdp.eval(`document.body.innerText.slice(0, 300)`);
  throw new Error(`Timed out waiting for ready on ${url}: ${text}`);
}

async function main() {
  for (const dir of ['docs/screenshots/cloak', 'docs/screenshots/faraday', 'docs/screenshots/stealth']) {
    mkdirSync(dir, { recursive: true });
  }

  const srv = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const profileDir = `/tmp/chrome-hero-${Date.now()}`;
  const chrome = spawn(
    CHROME,
    [...CHROME_ARGS, `--user-data-dir=${profileDir}`, `--remote-debugging-port=${CDP_PORT}`, 'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const report = { webgpuComputeChecks: [], liveScreenshots: [] };

  try {
    await waitUrl(BASE);
    await waitUrl(`http://127.0.0.1:${CDP_PORT}/json/list`);
    const cdp = await openCdp(CDP_PORT);

    // 1. Gallery home verification
    await gotoAndWaitReady(cdp, `${BASE}/`, false);
    const liveCards = await cdp.eval(`
      [...document.querySelectorAll('a, button')].filter(el => /Cloak|Faraday|Stealth/i.test(el.textContent || '')).map(el => el.textContent.trim().replace(/\\s+/g, ' ').slice(0, 80))
    `);
    report.gallery = { liveCards, errors: [...cdp.errors] };

    // 2. WebGPU Compute Shader Physics Verification (?capture=1, no swapchain present)
    await gotoAndWaitReady(cdp, `${BASE}/?demo=cloak&capture=1&grid=160`);
    const cloakWgpu = await cdp.eval(`
      window.__heroDemo.warm(360).then(() => ({
        backend: document.body.dataset.backend,
        grid: document.body.dataset.grid,
        telemetry: document.querySelector('.hd-telemetry')?.innerText?.replace(/\\s+/g, ' ')
      }))
    `);
    report.webgpuComputeChecks.push({ demo: 'cloak', ...cloakWgpu, errors: [...cdp.errors] });

    await gotoAndWaitReady(cdp, `${BASE}/?demo=faraday&capture=1&grid=160&gap=0.16`);
    const faradayWgpu = await cdp.eval(`
      window.__heroDemo.warm(360).then(() => ({
        backend: document.body.dataset.backend,
        grid: document.body.dataset.grid,
        telemetry: document.querySelector('.hd-telemetry')?.innerText?.replace(/\\s+/g, ' ')
      }))
    `);
    report.webgpuComputeChecks.push({ demo: 'faraday', ...faradayWgpu, errors: [...cdp.errors] });

    await gotoAndWaitReady(cdp, `${BASE}/?demo=stealth&capture=1&grid=160&target=stealth`);
    const stealthWgpu = await cdp.eval(`
      window.__heroDemo.warm(360)
        .then(() => window.__heroDemo.setTarget('cow', 0))
        .then(() => window.__heroDemo.warm(360))
        .then(() => ({
          backend: document.body.dataset.backend,
          grid: document.body.dataset.grid,
          telemetry: document.querySelector('.hd-telemetry')?.innerText?.replace(/\\s+/g, ' ')
        }))
    `);
    report.webgpuComputeChecks.push({ demo: 'stealth', ...stealthWgpu, errors: [...cdp.errors] });

    // 3. Full Live UI Screenshots (rendered through Chromium compositor with live waves + UI kit chrome)
    // Demo 1: Invisibility Cloak (Split + Cloak ON)
    await gotoAndWaitReady(cdp, `${BASE}/?demo=cloak&backend=webgl2&grid=288`);
    await delay(3000);
    await cdp.eval(`window.dispatchEvent(new PointerEvent('pointermove', { clientX: 640, clientY: 400 }))`);
    await delay(200);
    await cdp.screenshot('docs/screenshots/cloak/split.png');
    report.liveScreenshots.push({
      file: 'docs/screenshots/cloak/split.png',
      fps: await cdp.eval(`document.body.dataset.fps`),
      telemetry: await cdp.eval(`document.querySelector('.hd-telemetry')?.innerText?.replace(/\\s+/g, ' ')`),
      errors: [...cdp.errors],
    });

    await cdp.eval(`[...document.querySelectorAll('.hd-dock button')].find(b => b.textContent.trim() === 'Cloak ON')?.click()`);
    await delay(2400);
    await cdp.eval(`window.dispatchEvent(new PointerEvent('pointermove', { clientX: 640, clientY: 400 }))`);
    await delay(200);
    await cdp.screenshot('docs/screenshots/cloak/cloak-on.png');
    report.liveScreenshots.push({
      file: 'docs/screenshots/cloak/cloak-on.png',
      fps: await cdp.eval(`document.body.dataset.fps`),
      telemetry: await cdp.eval(`document.querySelector('.hd-telemetry')?.innerText?.replace(/\\s+/g, ' ')`),
      errors: [...cdp.errors],
    });

    // Demo 2: Faraday Cage (Shielded 0.16 λ + Leaking 0.95 λ)
    await gotoAndWaitReady(cdp, `${BASE}/?demo=faraday&backend=webgl2&grid=288&gap=0.16`);
    await delay(5000);
    await cdp.eval(`window.dispatchEvent(new PointerEvent('pointermove', { clientX: 640, clientY: 400 }))`);
    await delay(200);
    await cdp.screenshot('docs/screenshots/faraday/shielded.png');
    report.liveScreenshots.push({
      file: 'docs/screenshots/faraday/shielded.png',
      fps: await cdp.eval(`document.body.dataset.fps`),
      telemetry: await cdp.eval(`document.querySelector('.hd-telemetry')?.innerText?.replace(/\\s+/g, ' ')`),
      errors: [...cdp.errors],
    });

    await gotoAndWaitReady(cdp, `${BASE}/?demo=faraday&backend=webgl2&grid=288&gap=0.95`);
    for (let i = 0; i < 50; i++) {
      const db = await cdp.eval(`parseFloat(document.querySelector('.hd-faraday-db')?.textContent || '-60')`);
      if (Number.isFinite(db) && db > -6) break;
      await delay(200);
    }
    await delay(1000);
    await cdp.eval(`window.dispatchEvent(new PointerEvent('pointermove', { clientX: 640, clientY: 400 }))`);
    await delay(200);
    await cdp.screenshot('docs/screenshots/faraday/leaking.png');
    report.liveScreenshots.push({
      file: 'docs/screenshots/faraday/leaking.png',
      fps: await cdp.eval(`document.body.dataset.fps`),
      telemetry: await cdp.eval(`document.querySelector('.hd-telemetry')?.innerText?.replace(/\\s+/g, ' ')`),
      errors: [...cdp.errors],
    });

    // Demo 3: Stealth Jet vs Holstein Cow — wait for actual live scattered echoes + polar curves!
    await gotoAndWaitReady(cdp, `${BASE}/?demo=stealth&backend=webgl2&grid=224&target=stealth`);
    for (let i = 0; i < 60; i++) {
      const done = await cdp.eval(`(document.querySelector('.hd-rcs-jet')?.textContent || '').includes('dB')`);
      if (done) break;
      await delay(200);
    }
    await delay(1400);
    await cdp.eval(`window.dispatchEvent(new PointerEvent('pointermove', { clientX: 640, clientY: 400 }))`);
    await delay(120);
    await cdp.screenshot('docs/screenshots/stealth/jet-nose-on.png');
    report.liveScreenshots.push({
      file: 'docs/screenshots/stealth/jet-nose-on.png',
      fps: await cdp.eval(`document.body.dataset.fps`),
      telemetry: await cdp.eval(`document.querySelector('.hd-telemetry')?.innerText?.replace(/\\s+/g, ' ')`),
      errors: [...cdp.errors],
    });

    // Switch to Cow and wait until BOTH cyan Stealth Jet and amber Cow polar curves + verdict badge appear!
    await cdp.eval(`[...document.querySelectorAll('.hd-dock button')].find(b => b.textContent.trim() === 'Cow')?.click()`);
    for (let i = 0; i < 80; i++) {
      const done = await cdp.eval(`!document.querySelector('.hd-rcs-verdict')?.hidden`);
      if (done) break;
      await delay(200);
    }
    await delay(1200);
    await cdp.eval(`window.dispatchEvent(new PointerEvent('pointermove', { clientX: 640, clientY: 400 }))`);
    await delay(120);
    await cdp.screenshot('docs/screenshots/stealth/jet-vs-cow.png');
    report.liveScreenshots.push({
      file: 'docs/screenshots/stealth/jet-vs-cow.png',
      fps: await cdp.eval(`document.body.dataset.fps`),
      telemetry: await cdp.eval(`document.querySelector('.hd-telemetry')?.innerText?.replace(/\\s+/g, ' ')`),
      errors: [...cdp.errors],
    });

    cdp.close();
    console.log(JSON.stringify(report, null, 2));

    const allErrs = [
      ...report.gallery.errors,
      ...report.webgpuComputeChecks.flatMap((c) => c.errors),
      ...report.liveScreenshots.flatMap((c) => c.errors),
    ];
    if (allErrs.length > 0) {
      console.error(`Found ${allErrs.length} browser errors!`);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error('VERIFY ERROR:', err);
    process.exitCode = 1;
  } finally {
    chrome.kill('SIGKILL');
    srv.kill('SIGKILL');
    await delay(300);
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
