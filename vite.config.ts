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

/** Known production origins. Env vars override these. */
const VERCEL_PRODUCTION = 'https://maxwell-sandbox-five.vercel.app';
const PAGES_ORIGIN = 'https://aayanrahman.github.io';

function stripHost(value: string): string {
  return value.trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
}

/**
 * Origin of the site this build will be served from.
 * SITE_URL wins. A Vercel build uses the production domain on production
 * and the deployment URL on preview, so the card image is on that host.
 * A root build with no env (local, or Vercel if the injected vars are
 * missing) uses the production Vercel origin. A Pages-prefixed build uses
 * the github.io origin.
 */
function siteOrigin(): string {
  const explicit = (process.env.SITE_URL ?? '').trim().replace(/\/$/, '');
  if (explicit) return explicit;
  if (process.env.VERCEL) {
    const prod = stripHost(process.env.VERCEL_PROJECT_PRODUCTION_URL ?? '');
    const deployment = stripHost(process.env.VERCEL_URL ?? '');
    const host = process.env.VERCEL_ENV === 'production' && prod ? prod : deployment || prod;
    if (host) return `https://${host}`;
  }
  return baseFromEnv() === '/' ? VERCEL_PRODUCTION : PAGES_ORIGIN;
}

/** Absolute URL of a file in `public/`, or of the site root when `file` is empty. */
function absolutePublic(file = ''): string {
  const path = `${baseFromEnv()}${file.replace(/^\//, '')}`;
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const imageOverride = file === 'og.png' ? (process.env.OG_IMAGE_URL ?? '').trim() : '';
  if (imageOverride) return imageOverride;
  const origin = siteOrigin();
  return origin ? `${origin}${normalized}` : normalized;
}

export default defineConfig({
  base: baseFromEnv(),
  plugins: [
    {
      name: 'og-image',
      transformIndexHtml(html) {
        return html.replaceAll('%OG_IMAGE%', absolutePublic('og.png')).replaceAll('%OG_URL%', absolutePublic());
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
