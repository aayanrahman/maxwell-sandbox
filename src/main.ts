import './style.css';
import { chooseGridSize } from './scene';
import { detectBackendKind } from './sim/create';
import { runSelfTest } from './selftest';
import { startApp } from './ui';

const root = document.querySelector<HTMLElement>('#app');
if (!root) throw new Error('missing #app');

const canvas = document.createElement('canvas');
canvas.id = 'sim';
canvas.width = 2;
canvas.height = 2;
root.append(canvas);

const params = new URLSearchParams(location.search);
if (params.get('mode') === 'cow') {
  import('./cow3d/app')
    .then(({ startCowApp }) => startCowApp(root))
    .catch((err) => {
      console.error(err);
      const pre = document.createElement('pre');
      pre.textContent = err instanceof Error ? err.message : String(err);
      root.append(pre);
    });
} else if (params.get('mode') === 'grapes') {
  import('./cow3d/grapesApp')
    .then(({ startGrapesApp }) => startGrapesApp(root))
    .catch((err) => {
      console.error(err);
      const pre = document.createElement('pre');
      pre.textContent = err instanceof Error ? err.message : String(err);
      root.append(pre);
    });
} else if (params.get('mode') === 'cow5g') {
  import('./cow3d/cow5gApp')
    .then(({ startCow5gApp }) => startCow5gApp(root))
    .catch((err) => {
      console.error(err);
      const pre = document.createElement('pre');
      pre.textContent = err instanceof Error ? err.message : String(err);
      root.append(pre);
    });
} else if (params.get('selftest') === '1') {
  canvas.dataset.grid = String(chooseGridSize(location.search, 'webgpu'));
  runSelfTest(canvas).catch((err) => {
    document.body.dataset.selftest = 'error';
    const pre = document.createElement('pre');
    pre.id = 'selftest';
    pre.textContent = err instanceof Error ? err.stack ?? err.message : String(err);
    document.body.append(pre);
  });
} else {
  detectBackendKind()
    .then((kind) => {
      const grid = chooseGridSize(location.search, kind);
      canvas.dataset.grid = String(grid);
      return startApp(root, canvas);
    })
    .catch((err) => {
      console.error(err);
      const pre = document.createElement('pre');
      pre.textContent = err instanceof Error ? err.message : String(err);
      root.append(pre);
    });
}
