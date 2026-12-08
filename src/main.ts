import './style.css';
import { chooseGridSize } from './scene';
import { runSelfTest } from './selftest';
import { startApp } from './ui';

const root = document.querySelector<HTMLElement>('#app');
if (!root) throw new Error('missing #app');

const canvas = document.createElement('canvas');
canvas.id = 'sim';
canvas.width = 2;
canvas.height = 2;
const grid = chooseGridSize(location.search);
canvas.dataset.grid = String(grid);
root.append(canvas);

const params = new URLSearchParams(location.search);
if (params.get('selftest') === '1') {
  runSelfTest(canvas).catch((err) => {
    document.body.dataset.selftest = 'error';
    const pre = document.createElement('pre');
    pre.id = 'selftest';
    pre.textContent = err instanceof Error ? err.stack ?? err.message : String(err);
    document.body.append(pre);
  });
} else {
  startApp(root, canvas).catch((err) => {
    console.error(err);
    const pre = document.createElement('pre');
    pre.textContent = err instanceof Error ? err.message : String(err);
    root.append(pre);
  });
}
