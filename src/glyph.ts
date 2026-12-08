/**
 * Bold 5×7 stencil for the type-to-diffract preset.
 * '#' is metal. '.' is air.
 *
 * The letters are block stencils, not hairline lowercase. A one-cell stroke
 * diffracts like a point and every letter looks the same a wavelength away.
 * A stroke near λ/2 keeps a readable shadow and still throws an edge wave
 * that depends on the letter.
 *
 * They are solid metal, not slits in a wall. This solver is 2D, so a slit
 * only survives downstream as the 1D profile of its exit. A stroke pointed
 * along the beam is a tunnel, and a tunnel narrower than λ/2 is cut off, so
 * the letter never fills with field. A metal letter blocks the beam. The
 * shadow just downstream is the letter, and every edge launches a wave.
 */

export const GLYPH_W = 5;
export const GLYPH_H = 7;
/** Air between letters, in master pixels. Wide enough that a half-wave can pass. */
export const GLYPH_GAP = 2;
/** Vacuum wavelength the stencil is sized for, in cells. */
export const TEXT_LAMBDA = 22;
export const TEXT_DEFAULT = 'maxwell';
/** Inner margin, in cells, so the word sits clear of the PML. */
export const TEXT_MARGIN = 2;

const GLYPHS: Record<string, readonly string[]> = {
  a: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  b: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  c: ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
  d: ['.####', '#...#', '#...#', '#...#', '#...#', '#...#', '.####'],
  e: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  f: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  g: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.###.'],
  h: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  i: ['.###.', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  j: ['..###', '...#.', '...#.', '...#.', '...#.', '#..#.', '.##..'],
  k: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  l: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  m: ['#####', '#.#.#', '#.#.#', '#.#.#', '#.#.#', '#.#.#', '#.#.#'],
  n: ['#...#', '##..#', '##..#', '#.#.#', '#..##', '#..##', '#...#'],
  o: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  p: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  q: ['.####', '#...#', '#...#', '#...#', '.####', '....#', '....#'],
  r: ['####.', '#...#', '#...#', '#....', '#....', '#....', '#....'],
  s: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  t: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  u: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  v: ['#...#', '#...#', '#...#', '#...#', '.#.#.', '.#.#.', '..#..'],
  w: ['#.#.#', '#.#.#', '#.#.#', '#.#.#', '#.#.#', '##.##', '.#.#.'],
  x: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  y: ['#...#', '#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..'],
  z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
  '0': ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
  '1': ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  '2': ['.###.', '#...#', '....#', '..##.', '.#...', '#....', '#####'],
  '3': ['.###.', '#...#', '....#', '..##.', '....#', '#...#', '.###.'],
  '4': ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  '5': ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  '6': ['.###.', '#....', '#....', '####.', '#...#', '#...#', '.###.'],
  '7': ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  '8': ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  '9': ['.###.', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
  ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
  '-': ['.....', '.....', '.....', '#####', '.....', '.....', '.....'],
};

for (const [ch, rows] of Object.entries(GLYPHS)) {
  if (rows.length !== GLYPH_H || rows.some((row) => row.length !== GLYPH_W || /[^.#]/.test(row))) {
    throw new Error(`bad glyph "${ch}"`);
  }
}

export function glyphRows(ch: string): readonly string[] | undefined {
  return GLYPHS[ch];
}

export function usableTextWidth(width: number, pml: number): number {
  return Math.max(0, width - 2 * (pml + TEXT_MARGIN));
}

/** How many stencil characters fit across the inner grid at scale 1. */
export function maxTextChars(width: number, pml: number): number {
  const usable = usableTextWidth(width, pml);
  if (usable < GLYPH_W) return 1;
  const n = Math.floor((usable + GLYPH_GAP) / (GLYPH_W + GLYPH_GAP));
  return Math.max(1, Math.min(18, n));
}

/**
 * Keep a–z, digits, spaces, and hyphens. A trailing space is kept so the
 * on-screen keyboard can start the next word. Leading space is dropped.
 */
export function sanitizeText(raw: string, maxChars: number): { text: string; truncated: boolean } {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, '')
    .replace(/ {2,}/g, ' ')
    .replace(/^ /, '');
  const cap = Math.max(0, maxChars);
  const text = cleaned.slice(0, cap);
  return { text, truncated: cleaned.length > text.length };
}

export interface TextBlock {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TextLayout {
  text: string;
  truncated: boolean;
  scale: number;
  /** PEC runs. The background stays air. */
  blocks: TextBlock[];
  source: { x: number; y: number; x2: number; y2: number };
}

/**
 * Metal letters under a plane wave from the top (small y), so the name
 * reads left to right. See the file comment for why these are solid PEC
 * rather than slits.
 */
export function layoutText(opts: {
  raw: string | null | undefined;
  width: number;
  height: number;
  pml: number;
  allowEmpty?: boolean;
}): TextLayout {
  const { width, height, pml } = opts;
  const maxChars = maxTextChars(width, pml);
  const fallback = TEXT_DEFAULT.slice(0, maxChars);
  let text: string;
  let truncated = false;
  if (opts.raw == null) {
    text = fallback;
  } else {
    const cleaned = sanitizeText(opts.raw, maxChars);
    truncated = cleaned.truncated;
    if (cleaned.text.length) text = cleaned.text;
    else if (opts.allowEmpty) text = '';
    else text = fallback;
  }

  const lambda = TEXT_LAMBDA;
  const srcY = Math.min(height - GLYPH_H - 8, pml + 4);
  const gap = Math.max(6, Math.round(Math.min(lambda * 0.85, height * 0.1)));
  let y0 = srcY + gap;
  const bottom = height - pml - TEXT_MARGIN;
  const patternMin = Math.round(height * 0.42);
  let room = bottom - y0 - patternMin;
  if (room < GLYPH_H) {
    y0 = Math.max(srcY + 4, bottom - Math.round(height * 0.28) - GLYPH_H * 2);
    room = bottom - y0 - Math.round(height * 0.22);
  }
  const scaleH = Math.max(1, Math.floor(Math.max(GLYPH_H, room) / GLYPH_H));
  const scaleCap = Math.max(1, Math.round(lambda * 0.55));
  const usable = usableTextWidth(width, pml);
  const source = {
    x: pml + 4,
    y: srcY,
    x2: width - (pml + 4),
    y2: srcY,
  };

  if (!text.length) {
    return { text, truncated, scale: 0, blocks: [], source };
  }

  const units = text.length * GLYPH_W + (text.length - 1) * GLYPH_GAP;
  // Leave about a wavelength of air on each side when the name is short,
  // so the plane wave can pass and the scattered waves show against it.
  const side = Math.round(lambda * 1.1);
  const letterBudget = Math.max(units, usable - 2 * side);
  const scaleW = Math.max(1, Math.floor(letterBudget / units));
  const scale = Math.max(1, Math.min(scaleW, scaleH, scaleCap));
  const pixelW = units * scale;
  const x0 = Math.round((width - pixelW) / 2);
  const cols = units;
  const ink = new Uint8Array(GLYPH_H * cols);
  let pen = 0;
  for (let i = 0; i < text.length; i++) {
    const rows = GLYPHS[text[i]] ?? GLYPHS[' '];
    for (let r = 0; r < GLYPH_H; r++) {
      const row = rows[r];
      for (let c = 0; c < GLYPH_W; c++) {
        if (row[c] === '#') ink[r * cols + pen + c] = 1;
      }
    }
    pen += GLYPH_W;
    if (i !== text.length - 1) pen += GLYPH_GAP;
  }

  const blocks: TextBlock[] = [];
  for (let r = 0; r < GLYPH_H; r++) {
    let c = 0;
    while (c < cols) {
      while (c < cols && !ink[r * cols + c]) c++;
      const start = c;
      while (c < cols && ink[r * cols + c]) c++;
      if (c > start) {
        blocks.push({
          x: x0 + start * scale,
          y: y0 + r * scale,
          w: (c - start) * scale,
          h: scale,
        });
      }
    }
  }

  return { text, truncated, scale, blocks, source };
}
