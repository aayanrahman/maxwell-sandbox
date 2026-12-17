import type { DemoDefinition } from './demos/registry';
import {
  colormapGradientCss,
  createButton,
  createGlassPanel,
  createPopover,
  createToast,
  setButtonContent,
} from './ui-kit';

export interface DemoChromeHost {
  demo: DemoDefinition;
  onBack: () => void;
  togglePause: () => boolean;
  isPaused: () => boolean;
  copyShareLink: () => Promise<boolean>;
  /** Optional Lecture Mode toggle integrated into the top-right action bar. */
  isLectureMode?: () => boolean;
  toggleLectureMode?: () => boolean;
  /** Optional FPS & backend readout element to mirror inside the floating pill. */
  getStatusText?: () => string;
}

export interface DemoChromeHandle {
  syncPaused: (paused: boolean) => void;
  syncLectureMode: (active: boolean) => void;
  setStatus: (text: string) => void;
  dispose: () => void;
}

const IDLE_MS = 3600;

/**
 * Minimal floating chrome inside a live demo:
 * - Top-left: Back to gallery + floating demo title + subtle status readout
 * - Top-right: Play/Pause, Share (copies link), Fullscreen / Present, "What am I seeing?" popover
 * - Auto-hides all `.uk-auto-hide` chrome after idle for clean screen recording
 */
export function mountDemoChrome(root: HTMLElement, host: DemoChromeHost): DemoChromeHandle {
  const topLeft = createGlassPanel('demo-title-pill uk-glass-pill uk-auto-hide');
  const backBtn = createButton({
    icon: 'back',
    label: 'Gallery',
    variant: 'ghost',
    pill: true,
    ariaLabel: 'Back to gallery (Esc)',
    title: 'Back to gallery (Esc)',
    onClick: () => host.onBack(),
  });
  backBtn.classList.add('demo-back-btn');

  const divider = document.createElement('span');
  divider.className = 'demo-pill-divider';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'demo-pill-title-wrap';
  const titleEl = document.createElement('h1');
  titleEl.className = 'demo-pill-title';
  titleEl.textContent = host.demo.title;
  const statusEl = document.createElement('span');
  statusEl.className = 'demo-pill-status';
  statusEl.textContent = host.getStatusText?.() ?? '';
  titleWrap.append(titleEl, statusEl);

  topLeft.append(backBtn, divider, titleWrap);

  const topRight = createGlassPanel('demo-action-bar uk-glass-pill uk-auto-hide');
  topRight.setAttribute('role', 'toolbar');
  topRight.setAttribute('aria-label', 'Demo actions');

  const pauseBtn = createButton({
    icon: host.isPaused() ? 'play' : 'pause',
    ariaLabel: host.isPaused() ? 'Play simulation (Space)' : 'Pause simulation (Space)',
    title: 'Play / Pause (Space)',
    variant: 'ghost',
    pill: true,
    pressed: host.isPaused(),
    onClick: () => {
      const nextPaused = host.togglePause();
      syncPaused(nextPaused);
    },
  });

  const lectureBtn = host.toggleLectureMode
    ? createButton({
        icon: 'wave',
        label: 'Lecture',
        ariaLabel: 'Toggle Lecture Mode (L)',
        title: 'Lecture Mode (L)',
        variant: 'ghost',
        pill: true,
        pressed: host.isLectureMode?.() ?? false,
        onClick: () => {
          const next = host.toggleLectureMode!();
          syncLectureMode(next);
        },
      })
    : null;

  const toast = createToast(root);

  let shareResetTimer = 0;
  const shareBtn = createButton({
    icon: 'share',
    label: 'Share',
    ariaLabel: 'Copy shareable link',
    title: 'Copy shareable link',
    variant: 'ghost',
    pill: true,
    onClick: () => {
      void host.copyShareLink().then((ok) => {
        toast.show(ok ? 'Link copied to clipboard' : 'Link updated in address bar');
        if (ok) {
          setButtonContent(shareBtn, 'check', 'Copied');
          shareBtn.dataset.active = 'true';
          window.clearTimeout(shareResetTimer);
          shareResetTimer = window.setTimeout(() => {
            setButtonContent(shareBtn, 'share', 'Share');
            delete shareBtn.dataset.active;
          }, 1600);
        }
      });
    },
  });

  const isFullscreen = () => Boolean(document.fullscreenElement);
  const fsBtn = createButton({
    icon: isFullscreen() ? 'exitFullscreen' : 'fullscreen',
    ariaLabel: 'Fullscreen / Present (F)',
    title: 'Fullscreen / Present (F)',
    variant: 'ghost',
    pill: true,
    onClick: () => {
      void toggleFullscreen();
    },
  });

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      document.body.classList.toggle('present-mode');
      syncFullscreen();
    }
  };

  const syncFullscreen = () => {
    const active = isFullscreen() || document.body.classList.contains('present-mode');
    setButtonContent(fsBtn, active ? 'exitFullscreen' : 'fullscreen');
    fsBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    fsBtn.title = active ? 'Exit fullscreen (F)' : 'Fullscreen / Present (F)';
  };
  document.addEventListener('fullscreenchange', syncFullscreen);

  const infoContent = document.createElement('div');
  infoContent.innerHTML = `
    <p class="demo-info-kicker">What am I seeing?</p>
    <h2 class="uk-popover__title">${escapeHtml(host.demo.title)}</h2>
    <p class="uk-popover__body">${escapeHtml(host.demo.explainer)}</p>
    <div class="demo-info-legend">
      <div class="demo-info-legend__bar" style="background:${colormapGradientCss(host.demo.colormap)}"></div>
      <div class="demo-info-legend__labels">
        <span>− field / quiet</span>
        <span>+ field / peak</span>
      </div>
    </div>
    <div class="demo-info-keys">
      <span><kbd>Space</kbd> Play/Pause</span>
      <span><kbd>L</kbd> Lecture</span>
      <span><kbd>F</kbd> Present</span>
      <span><kbd>Esc</kbd> Gallery</span>
    </div>
  `;
  const popover = createPopover(infoContent);
  root.append(popover.el);

  const infoBtn = createButton({
    icon: 'info',
    ariaLabel: 'What am I seeing?',
    title: 'What am I seeing?',
    variant: 'ghost',
    pill: true,
    onClick: () => popover.toggle(infoBtn),
  });
  infoBtn.setAttribute('aria-expanded', 'false');

  if (lectureBtn) topRight.append(pauseBtn, lectureBtn, shareBtn, fsBtn, infoBtn);
  else topRight.append(pauseBtn, shareBtn, fsBtn, infoBtn);
  root.append(topLeft, topRight);

  const syncPaused = (paused: boolean) => {
    setButtonContent(pauseBtn, paused ? 'play' : 'pause');
    pauseBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
    pauseBtn.setAttribute('aria-label', paused ? 'Play simulation (Space)' : 'Pause simulation (Space)');
  };

  const syncLectureMode = (active: boolean) => {
    if (!lectureBtn) return;
    lectureBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
  };

  // Idle auto-hide for clean screen recording
  let idleTimer = 0;
  const resetIdle = () => {
    document.body.classList.remove('ui-idle');
    window.clearTimeout(idleTimer);
    if (document.body.dataset.capture === '1' || document.body.dataset.tight === '1') return;
    idleTimer = window.setTimeout(() => {
      if (popover.isOpen()) return;
      const activeTag = document.activeElement?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
      if (topLeft.matches(':hover') || topRight.matches(':hover')) return;
      const hoveredPanel = root.querySelector(
        '.toolbar:hover, .beam-panel:hover, .lecture-bar:hover, .lecture-eq:hover, .lecture-scope:hover',
      );
      if (hoveredPanel) return;
      document.body.classList.add('ui-idle');
    }, IDLE_MS);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    resetIdle();
    const tag = (e.target as HTMLElement | null)?.tagName;
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (e.key === 'Escape') {
      if (popover.isOpen()) {
        e.preventDefault();
        popover.close();
        return;
      }
      if (document.fullscreenElement) return; // browser exits fullscreen first
      e.preventDefault();
      host.onBack();
      return;
    }
    if (typing) return;
    if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      void toggleFullscreen();
    } else if (e.key === 'h' || e.key === 'H') {
      e.preventDefault();
      document.body.classList.toggle('ui-idle');
    }
  };

  const wakeEvents = ['pointermove', 'pointerdown', 'touchstart', 'wheel'] as const;
  for (const ev of wakeEvents) window.addEventListener(ev, resetIdle, { passive: true });
  window.addEventListener('keydown', onKeyDown);
  resetIdle();

  return {
    syncPaused,
    syncLectureMode,
    setStatus(text: string) {
      statusEl.textContent = text;
    },
    dispose() {
      window.clearTimeout(idleTimer);
      window.clearTimeout(shareResetTimer);
      document.body.classList.remove('ui-idle', 'present-mode');
      document.removeEventListener('fullscreenchange', syncFullscreen);
      for (const ev of wakeEvents) window.removeEventListener(ev, resetIdle);
      window.removeEventListener('keydown', onKeyDown);
      popover.dispose();
      topLeft.remove();
      topRight.remove();
      toast.el.remove();
    },
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
