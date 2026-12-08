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

export default defineConfig({
  base: baseFromEnv(),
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
