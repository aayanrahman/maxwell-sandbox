/** Minimal crisp 16px SVG icons for the Maxwell Sandbox UI kit. */

const wrap = (body: string) =>
  `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = {
  back: wrap('<path d="M9.5 3.5 5 8l4.5 4.5"/><path d="M5.5 8H13"/>'),
  play: wrap('<path d="M5 3.5 12.5 8 5 12.5Z" fill="currentColor" stroke="none"/>'),
  pause: wrap('<rect x="4" y="3.5" width="2.8" height="9" rx="0.8" fill="currentColor" stroke="none"/><rect x="9.2" y="3.5" width="2.8" height="9" rx="0.8" fill="currentColor" stroke="none"/>'),
  share: wrap('<path d="M8 2.5v7.5"/><path d="M5 5.5 8 2.5l3 3"/><path d="M3.5 9.5v3a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-3"/>'),
  check: wrap('<path d="M3.2 8.4 6.5 11.7 13 4.8"/>'),
  fullscreen: wrap('<path d="M2.5 6V3.5a1 1 0 0 1 1-1H6"/><path d="M10 2.5h2.5a1 1 0 0 1 1 1V6"/><path d="M13.5 10v2.5a1 1 0 0 1-1 1H10"/><path d="M6 13.5H3.5a1 1 0 0 1-1-1V10"/>'),
  exitFullscreen: wrap('<path d="M6 2.5V5a1 1 0 0 1-1 1H2.5"/><path d="M13.5 6H11a1 1 0 0 1-1-1V2.5"/><path d="M10 13.5V11a1 1 0 0 1 1-1h2.5"/><path d="M2.5 10H5a1 1 0 0 1 1 1v2.5"/>'),
  info: wrap('<circle cx="8" cy="8" r="5.75"/><path d="M8 7.5v3.2"/><circle cx="8" cy="5.2" r="0.6" fill="currentColor" stroke="none"/>'),
  sliders: wrap('<path d="M2.5 4.5h11"/><path d="M2.5 8h11"/><path d="M2.5 11.5h11"/><circle cx="5.5" cy="4.5" r="1.4" fill="var(--bg-lab)"/><circle cx="10.5" cy="8" r="1.4" fill="var(--bg-lab)"/><circle cx="7" cy="11.5" r="1.4" fill="var(--bg-lab)"/>'),
  arrowRight: wrap('<path d="M3 8h10"/><path d="M9 4l4 4-4 4"/>'),
  wave: wrap('<path d="M1.5 9.5c2-5 3.2-5 4.8 0s2.8 5 4.8 0 2.2-5 3.4 0"/>'),
} as const;

export type IconName = keyof typeof ICONS;
