import { colormapGradientCss, FIELD_COLORMAPS, type FieldColormapId } from './colormaps';
import { ICONS, type IconName } from './icons';

export type ButtonVariant = 'default' | 'ghost' | 'accent';

export interface ButtonOptions {
  label?: string;
  icon?: IconName;
  ariaLabel?: string;
  title?: string;
  variant?: ButtonVariant;
  pill?: boolean;
  pressed?: boolean;
  onClick?: (ev: MouseEvent) => void;
}

export function createButton(opts: ButtonOptions): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'uk-btn';
  if (opts.variant === 'ghost') btn.classList.add('uk-btn--ghost');
  if (opts.variant === 'accent') btn.classList.add('uk-btn--accent');
  if (opts.pill) btn.classList.add('uk-btn--pill');
  if (opts.icon && !opts.label) btn.classList.add('uk-btn--icon');
  if (opts.ariaLabel) btn.setAttribute('aria-label', opts.ariaLabel);
  if (opts.title) btn.title = opts.title;
  if (opts.pressed !== undefined) btn.setAttribute('aria-pressed', opts.pressed ? 'true' : 'false');

  setButtonContent(btn, opts.icon, opts.label);
  if (opts.onClick) btn.addEventListener('click', opts.onClick);
  return btn;
}

export function setButtonContent(btn: HTMLButtonElement, icon?: IconName, label?: string): void {
  btn.innerHTML = `${icon ? ICONS[icon] : ''}${label ? `<span>${escapeText(label)}</span>` : ''}`;
}

export interface SliderOptions {
  label: string;
  min: number;
  max: number;
  step?: number;
  value: number;
  format?: (v: number) => string;
  onInput?: (v: number) => void;
}

export function createSlider(opts: SliderOptions): {
  el: HTMLLabelElement;
  input: HTMLInputElement;
  setValue: (v: number) => void;
} {
  const el = document.createElement('label');
  el.className = 'uk-slider';
  const name = document.createElement('span');
  name.textContent = opts.label;
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(opts.min);
  input.max = String(opts.max);
  input.step = String(opts.step ?? 1);
  input.value = String(opts.value);
  input.setAttribute('aria-label', opts.label);

  const readout = document.createElement('span');
  readout.className = 'uk-slider__value';
  const fmt = opts.format ?? ((v: number) => String(v));
  readout.textContent = fmt(opts.value);

  input.addEventListener('input', () => {
    const v = Number(input.value);
    readout.textContent = fmt(v);
    opts.onInput?.(v);
  });

  el.append(name, input, readout);
  return {
    el,
    input,
    setValue(v: number) {
      input.value = String(v);
      readout.textContent = fmt(v);
    },
  };
}

export function createGlassPanel(extraClass = ''): HTMLDivElement {
  const el = document.createElement('div');
  el.className = extraClass ? `uk-glass ${extraClass}` : 'uk-glass';
  return el;
}

export function createBadge(text: string, tone: 'neutral' | 'live' | 'soon' = 'neutral'): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = tone === 'neutral' ? 'uk-badge' : `uk-badge uk-badge--${tone}`;
  el.textContent = text;
  return el;
}

export interface PopoverController {
  el: HTMLDivElement;
  isOpen: () => boolean;
  open: (anchor: HTMLElement) => void;
  close: () => void;
  toggle: (anchor: HTMLElement) => void;
  dispose: () => void;
}

export function createPopover(content: HTMLElement | string): PopoverController {
  const el = document.createElement('div');
  el.className = 'uk-popover';
  el.setAttribute('role', 'dialog');
  el.dataset.open = 'false';
  if (typeof content === 'string') el.innerHTML = content;
  else el.append(content);

  let openState = false;
  let lastAnchor: HTMLElement | null = null;

  const position = (anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect();
    const pad = 12;
    const width = Math.min(340, window.innerWidth - pad * 2);
    const left = Math.min(window.innerWidth - width - pad, Math.max(pad, rect.right - width));
    const top = Math.min(window.innerHeight - 160, rect.bottom + 10);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  };

  const close = () => {
    if (!openState) return;
    openState = false;
    el.dataset.open = 'false';
    lastAnchor?.setAttribute('aria-expanded', 'false');
  };

  const open = (anchor: HTMLElement) => {
    lastAnchor = anchor;
    openState = true;
    position(anchor);
    el.dataset.open = 'true';
    anchor.setAttribute('aria-expanded', 'true');
  };

  const onDocDown = (e: PointerEvent) => {
    if (!openState) return;
    const target = e.target as Node | null;
    if (target && (el.contains(target) || lastAnchor?.contains(target))) return;
    close();
  };

  const onResize = () => {
    if (openState && lastAnchor) position(lastAnchor);
  };

  document.addEventListener('pointerdown', onDocDown);
  window.addEventListener('resize', onResize);

  return {
    el,
    isOpen: () => openState,
    open,
    close,
    toggle(anchor: HTMLElement) {
      if (openState) close();
      else open(anchor);
    },
    dispose() {
      document.removeEventListener('pointerdown', onDocDown);
      window.removeEventListener('resize', onResize);
      el.remove();
    },
  };
}

export function createToast(parent: HTMLElement): { show: (msg: string, ms?: number) => void; el: HTMLDivElement } {
  const el = document.createElement('div');
  el.className = 'uk-toast';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  parent.append(el);
  let timer = 0;
  return {
    el,
    show(msg: string, ms = 1800) {
      window.clearTimeout(timer);
      el.textContent = msg;
      el.classList.add('show');
      timer = window.setTimeout(() => el.classList.remove('show'), ms);
    },
  };
}

export function createColormapPicker(opts: {
  selected: FieldColormapId;
  ids?: readonly FieldColormapId[];
  onChange: (id: FieldColormapId) => void;
}): { el: HTMLDivElement; setSelected: (id: FieldColormapId) => void } {
  const el = document.createElement('div');
  el.className = 'uk-cmap-picker';
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', 'Field colormap');

  const items = opts.ids
    ? FIELD_COLORMAPS.filter((c) => opts.ids!.includes(c.id))
    : FIELD_COLORMAPS;

  const buttons = new Map<FieldColormapId, HTMLButtonElement>();
  for (const cmap of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'uk-cmap-swatch';
    btn.setAttribute('aria-pressed', cmap.id === opts.selected ? 'true' : 'false');
    btn.title = cmap.description;

    const bar = document.createElement('span');
    bar.className = 'uk-cmap-swatch__bar';
    bar.style.background = colormapGradientCss(cmap.id);

    const text = document.createElement('span');
    text.textContent = cmap.id;

    btn.append(bar, text);
    btn.addEventListener('click', () => {
      setSelected(cmap.id);
      opts.onChange(cmap.id);
    });
    buttons.set(cmap.id, btn);
    el.append(btn);
  }

  const setSelected = (id: FieldColormapId) => {
    for (const [key, b] of buttons) {
      b.setAttribute('aria-pressed', key === id ? 'true' : 'false');
    }
  };

  return { el, setSelected };
}

function escapeText(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
