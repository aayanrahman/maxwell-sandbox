import '@fontsource-variable/inter';
import './style.css';
import { mountDemoChrome, type DemoChromeHandle } from './demoChrome';
import { resolveRoute } from './demos/registry';
import { mountComingSoon, mountGallery, type ViewHandle } from './gallery';
import { applyRouteMeta } from './meta';
import { chooseGridSize } from './scene';
import { runSelfTest } from './selftest';
import { detectBackendKind, type SolverKind } from './sim/create';
import { copyPending, startApp } from './ui';

const root = document.querySelector<HTMLElement>('#app');
if (!root) throw new Error('missing #app');

const initialParams = new URLSearchParams(location.search);

if (initialParams.get('selftest') === '1') {
  const canvas = document.createElement('canvas');
  canvas.id = 'sim';
  canvas.width = 2;
  canvas.height = 2;
  canvas.dataset.grid = String(chooseGridSize(location.search, 'webgpu'));
  root.append(canvas);
  runSelfTest(canvas).catch((err) => {
    document.body.dataset.selftest = 'error';
    const pre = document.createElement('pre');
    pre.id = 'selftest';
    pre.textContent = err instanceof Error ? err.stack ?? err.message : String(err);
    document.body.append(pre);
  });
} else {
  let activeView: ViewHandle | null = null;
  let backendKind: SolverKind = 'webgpu';
  let navSeq = 0;

  const baseHref = () => import.meta.env.BASE_URL || '/';

  const navigate = (href: string) => {
    const target = href.startsWith('?') ? `${baseHref()}${href}` : href;
    history.pushState(null, '', target);
    void renderRoute();
  };

  const goHome = () => {
    history.pushState(null, '', baseHref());
    void renderRoute();
  };

  const renderRoute = async () => {
    const seq = ++navSeq;
    activeView?.dispose();
    activeView = null;
    delete document.body.dataset.chrome;
    delete document.body.dataset.ready;

    const route = resolveRoute(location.search, location.hash);
    applyRouteMeta(route);

    if (route.kind === 'gallery') {
      activeView = mountGallery(root, {
        backendKind,
        onNavigate: navigate,
      });
      return;
    }

    if (route.kind === 'coming-soon') {
      activeView = mountComingSoon(root, route.demo, {
        onBack: goHome,
        onOpenSandbox: () => navigate('?preset=double-slit'),
      });
      return;
    }

    // Live demo route
    root.innerHTML = '';
    const canvas = document.createElement('canvas');
    canvas.id = 'sim';
    canvas.width = 2;
    canvas.height = 2;
    const grid = chooseGridSize(location.search, backendKind);
    canvas.dataset.grid = String(grid);
    root.append(canvas);

    const q = new URLSearchParams(location.search);
    const hideChrome = q.get('capture') === '1' || q.get('tight') === '1';

    if (route.demo.mount) {
      const mounted = await route.demo.mount(root, canvas);
      const cleanup = typeof mounted === 'function' ? mounted : mounted?.dispose;
      const custom = typeof mounted === 'object' && mounted ? mounted : null;
      if (seq !== navSeq) {
        cleanup?.();
        return;
      }
      let chrome: DemoChromeHandle | null = null;
      if (!hideChrome) {
        document.body.dataset.chrome = 'minimal';
        chrome = mountDemoChrome(root, {
          demo: route.demo,
          onBack: goHome,
          isPaused: () => custom?.isPaused?.() ?? false,
          togglePause: () => custom?.togglePause?.() ?? false,
          copyShareLink: () =>
            custom?.copyShareLink ? custom.copyShareLink() : copyPending(Promise.resolve(location.href)),
        });
        custom?.setChrome?.(chrome);
      }
      activeView = {
        dispose() {
          chrome?.dispose();
          cleanup?.();
          root.innerHTML = '';
        },
      };
      return;
    }

    let chrome: DemoChromeHandle | null = null;
    const handle = await startApp(root, canvas, {
      presetOverride: route.preset,
      onStatus(text) {
        chrome?.setStatus(text);
      },
      onPauseChange(paused) {
        chrome?.syncPaused(paused);
      },
      onLectureChange(active) {
        chrome?.syncLectureMode(active);
      },
    });

    if (seq !== navSeq) {
      handle?.dispose();
      return;
    }

    if (handle && !hideChrome) {
      document.body.dataset.chrome = 'minimal';
      chrome = mountDemoChrome(root, {
        demo: route.demo,
        onBack: goHome,
        isPaused: () => handle.isPaused(),
        togglePause: () => handle.togglePause(),
        isLectureMode: () => handle.isLectureMode(),
        toggleLectureMode: () => handle.toggleLectureMode(),
        copyShareLink: () => handle.copyShareLink(),
        getStatusText: () => backendKind,
      });
    }

    activeView = {
      dispose() {
        chrome?.dispose();
        handle?.dispose();
        root.innerHTML = '';
      },
    };
  };

  window.addEventListener('popstate', () => {
    void renderRoute();
  });

  detectBackendKind()
    .then((kind) => {
      backendKind = kind;
      return renderRoute();
    })
    .catch((err) => {
      console.error(err);
      const pre = document.createElement('pre');
      pre.textContent = err instanceof Error ? err.message : String(err);
      root.append(pre);
    });
}
