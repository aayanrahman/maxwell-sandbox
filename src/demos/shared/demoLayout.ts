import './demo.css';
import { createGlassPanel } from '../../ui-kit';

export interface DemoStageElements {
  overlay: HTMLCanvasElement;
  telemetry: HTMLDivElement;
  caption: HTMLDivElement;
  dock: HTMLDivElement;
  setCaption(text: string): void;
  layout(aspect: number): { left: number; top: number; width: number; height: number };
  dispose(): void;
}

/**
 * Mount the shared dark-lab demo stage elements (overlay canvas, telemetry card,
 * one-line caption pill, and auto-hiding bottom control dock) using ui-kit primitives.
 * Pairs with PR #7's `mountDemoChrome` (top-left Gallery/title + top-right actions).
 */
export function createDemoStage(root: HTMLElement, canvas: HTMLCanvasElement): DemoStageElements {
  const overlay = document.createElement('canvas');
  overlay.className = 'hd-overlay';
  overlay.width = 2;
  overlay.height = 2;

  const telemetry = createGlassPanel('hd-telemetry');
  telemetry.setAttribute('aria-live', 'polite');

  const caption = createGlassPanel('hd-caption uk-glass-pill');

  const dock = createGlassPanel('hd-dock uk-auto-hide');
  dock.setAttribute('role', 'toolbar');

  root.append(overlay, telemetry, caption, dock);

  const layout = (aspect: number) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let w = vw;
    let h = w / aspect;
    if (h > vh) {
      h = vh;
      w = h * aspect;
    }
    const left = Math.round((vw - w) / 2);
    const top = Math.round((vh - h) / 2);
    const rw = Math.max(2, Math.round(w));
    const rh = Math.max(2, Math.round(h));
    for (const el of [canvas, overlay]) {
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.width = `${rw}px`;
      el.style.height = `${rh}px`;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.max(2, Math.floor(rw * dpr));
    const ph = Math.max(2, Math.floor(rh * dpr));
    if (overlay.width !== pw || overlay.height !== ph) {
      overlay.width = pw;
      overlay.height = ph;
    }
    return { left, top, width: rw, height: rh };
  };

  return {
    overlay,
    telemetry,
    caption,
    dock,
    setCaption(text: string) {
      caption.textContent = text;
    },
    layout,
    dispose() {
      overlay.remove();
      telemetry.remove();
      caption.remove();
      dock.remove();
    },
  };
}
