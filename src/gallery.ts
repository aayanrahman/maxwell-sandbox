import './gallery.css';
import { mountDemoChrome } from './demoChrome';
import { mountMiniPreview, type MiniSimHandle } from './demos/preview';
import { listDemos, type DemoDefinition } from './demos/registry';
import { copyPending } from './ui';
import {
  ICONS,
  createBadge,
  createButton,
  createColormapPicker,
  createGlassPanel,
  type FieldColormapId,
} from './ui-kit';

export interface ViewHandle {
  dispose: () => void;
}

/**
 * Mount the home gallery at `/`.
 * Each tile runs a real 2D FDTD mini-simulation so waves move within 1 second.
 */
export function mountGallery(
  root: HTMLElement,
  opts: {
    backendKind: 'webgpu' | 'webgl2';
    onNavigate: (href: string) => void;
  },
): ViewHandle {
  root.innerHTML = '';
  document.body.dataset.view = 'gallery';
  document.body.dataset.ready = '1';

  const shell = document.createElement('div');
  shell.className = 'gallery-shell';

  const inner = document.createElement('div');
  inner.className = 'gallery-inner';

  // Top bar
  const topbar = document.createElement('header');
  topbar.className = 'gallery-topbar';

  const brand = document.createElement('a');
  brand.className = 'gallery-brand';
  brand.href = import.meta.env.BASE_URL || '/';
  brand.innerHTML = `
    <span class="gallery-logo">${ICONS.wave}</span>
    <span class="gallery-brand__name">Maxwell Sandbox</span>
  `;
  brand.addEventListener('click', (e) => {
    e.preventDefault();
  });

  const topRight = document.createElement('div');
  topRight.className = 'gallery-topbar__right';

  const handles: MiniSimHandle[] = [];
  const cmapPicker = createColormapPicker({
    selected: 'lab',
    ids: ['lab', 'inferno', 'plasma', 'viridis'],
    onChange(id: FieldColormapId) {
      for (const h of handles) h.setColormap(id);
    },
  });

  const engineBadge = createBadge(
    opts.backendKind === 'webgpu' ? 'WebGPU FDTD' : 'WebGL2 FDTD',
    'live',
  );

  topRight.append(cmapPicker.el, engineBadge);
  topbar.append(brand, topRight);

  // Compact hero
  const hero = document.createElement('section');
  hero.className = 'gallery-hero';
  hero.innerHTML = `
    <div>
      <h1 class="gallery-hero__title">Maxwell’s equations, live in your browser.</h1>
      <p class="gallery-hero__sub">Pick an experiment to watch real electromagnetic waves bend, focus, and interfere at 60 fps.</p>
    </div>
  `;

  // 3x3 Live Tile Grid
  const grid = document.createElement('main');
  grid.className = 'gallery-grid';
  grid.setAttribute('aria-label', 'Electromagnetic wave experiments');

  const demos = listDemos();
  let leaving = false;

  const flyTo = (href: string) => {
    if (leaving) return;
    leaving = true;
    shell.classList.add('gallery-leaving');
    window.setTimeout(() => {
      opts.onNavigate(href);
    }, 170);
  };

  for (const demo of demos) {
    const tile = document.createElement('a');
    tile.className = 'demo-tile';
    tile.href = demo.href;
    tile.dataset.demoId = demo.id;
    tile.dataset.status = demo.status;

    const stage = document.createElement('div');
    stage.className = 'demo-tile__stage';

    const canvas = document.createElement('canvas');
    canvas.className = 'demo-tile__canvas';
    canvas.setAttribute('aria-label', `${demo.title} live wave simulation preview`);

    const scrim = document.createElement('div');
    scrim.className = 'demo-tile__scrim';

    const badges = document.createElement('div');
    badges.className = 'demo-tile__badges';
    const tag = document.createElement('span');
    tag.className = 'demo-tile__tag';
    tag.textContent = demo.tag;
    badges.append(tag);
    if (demo.status === 'coming-soon') {
      badges.append(createBadge('Soon', 'soon'));
    }

    stage.append(canvas, scrim, badges);

    const body = document.createElement('div');
    body.className = 'demo-tile__body';
    body.innerHTML = `
      <div class="demo-tile__head">
        <h2 class="demo-tile__title">${escapeHtml(demo.title)}</h2>
        <span class="demo-tile__arrow">${ICONS.arrowRight}</span>
      </div>
      <p class="demo-tile__hook">${escapeHtml(demo.hook)}</p>
    `;

    tile.append(stage, body);
    tile.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      flyTo(demo.href);
    });

    grid.append(tile);

    const handle = mountMiniPreview(canvas, demo.preview, demo.colormap, {
      width: 104,
      height: 68,
      stepsPerFrame: 2,
    });
    handles.push(handle);
  }

  const footer = document.createElement('footer');
  footer.className = 'gallery-footer';
  footer.innerHTML = `
    <span>2D TM<sub>z</sub> Yee-grid FDTD with CPML absorbing boundaries · Courant S = 0.5</span>
    <span><a href="https://github.com/aayanrahman/maxwell-sandbox" target="_blank" rel="noreferrer">Open source on GitHub</a></span>
  `;

  inner.append(topbar, hero, grid, footer);
  shell.append(inner);
  root.append(shell);

  return {
    dispose() {
      for (const h of handles) h.dispose();
      shell.remove();
    },
  };
}

/**
 * Mount a clean "Coming Soon" screen for deep links whose demo PR hasn't merged yet.
 * Still runs a live FDTD preview of that demo in the background + full demo chrome.
 */
export function mountComingSoon(
  root: HTMLElement,
  demo: DemoDefinition,
  opts: {
    onBack: () => void;
    onOpenSandbox: () => void;
  },
): ViewHandle {
  root.innerHTML = '';
  document.body.dataset.view = 'coming-soon';
  document.body.dataset.ready = '1';

  const shell = document.createElement('div');
  shell.className = 'soon-shell';

  const bgCanvas = document.createElement('canvas');
  bgCanvas.className = 'soon-backdrop';
  const vignette = document.createElement('div');
  vignette.className = 'soon-vignette';

  const card = createGlassPanel('soon-card uk-auto-hide');
  const badgeRow = document.createElement('div');
  badgeRow.append(createBadge('Coming Soon', 'soon'));

  const title = document.createElement('h1');
  title.className = 'soon-card__title';
  title.textContent = demo.title;

  const hook = document.createElement('p');
  hook.className = 'soon-card__hook';
  hook.textContent = demo.hook;

  const desc = document.createElement('p');
  desc.className = 'soon-card__desc';
  desc.textContent = demo.explainer;

  const actions = document.createElement('div');
  actions.className = 'soon-card__actions';
  const sandboxBtn = createButton({
    label: 'Open Free Sandbox',
    icon: 'arrowRight',
    variant: 'accent',
    pill: true,
    onClick: () => opts.onOpenSandbox(),
  });
  const backBtn = createButton({
    label: 'Back to Gallery',
    icon: 'back',
    variant: 'default',
    pill: true,
    onClick: () => opts.onBack(),
  });
  actions.append(sandboxBtn, backBtn);

  card.append(badgeRow, title, hook, desc, actions);
  shell.append(bgCanvas, vignette, card);
  root.append(shell);

  let paused = false;
  const preview = mountMiniPreview(bgCanvas, demo.preview, demo.colormap, {
    width: 160,
    height: 100,
    stepsPerFrame: 2,
  });

  const chrome = mountDemoChrome(root, {
    demo,
    onBack: opts.onBack,
    isPaused: () => paused,
    togglePause: () => {
      paused = !paused;
      preview.setPaused(paused);
      return paused;
    },
    copyShareLink: () => copyPending(Promise.resolve(location.href)),
    getStatusText: () => 'preview',
  });

  return {
    dispose() {
      chrome.dispose();
      preview.dispose();
      shell.remove();
    },
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
