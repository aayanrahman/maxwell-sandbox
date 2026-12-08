import { defineConfig } from 'vitest/config';

/**
 * Asset prefix. Vercel and `npm run build` serve the site at `/`.
 * GitHub Pages sets BASE_PATH=/maxwell-sandbox/ in the workflow.
 * Vite wants a trailing slash; `/` is left alone.
 */
function baseFromEnv(): string {
  const raw = (process.env.BASE_PATH ?? '/').trim();
  if (raw === '' || raw === '/') return '/';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

/**
 * Crawlers want an absolute image URL. SITE_URL plus the Vite base covers
 * either host. With neither set, the known Pages URL is the fallback so a
 * default Vercel build still has a card image.
 */
function ogImageUrl(): string {
  const explicit = (process.env.OG_IMAGE_URL ?? '').trim();
  if (explicit) return explicit;
  const site = (process.env.SITE_URL ?? '').trim().replace(/\/$/, '');
  const path = `${baseFromEnv()}og.png`;
  if (site) return `${site}${path.startsWith('/') ? path : `/${path}`}`;
  return 'https://aayanrahman.github.io/maxwell-sandbox/og.png';
}

export default defineConfig({
  base: baseFromEnv(),
  plugins: [
    {
      name: 'og-image',
      transformIndexHtml(html) {
        return html.replaceAll('%OG_IMAGE%', ogImageUrl());
      },
    },
  ],
  build: {
    target: 'es2022',
    sourcemap: false,
    outDir: 'dist',
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
