import './studio.css';
import type { CustomDemoHandle } from '../demos/registry';
import { createMaxwellBackend } from '../sim/create';
import { type MaxwellBackend, type SourceSpec } from '../sim/types';
import { createButton, createGlassPanel, createPopover, createToast } from '../ui-kit';
import { analyzeStudioProject } from './analysis';
import { StudioCanvasEditor, type Selection } from './canvasEditor';
import { decodeStudioProject, encodeStudioProject, exportCsv, exportTouchstone, parseStudioProject } from './codec';
import { BUILTIN_MATERIALS, CORE_MATERIAL_IDS, allMaterials, findMaterial, lambdaMm, omegaFromGhz } from './materials';
import { drawRadiationPlot, drawSParamPlot, drawSmithChart } from './plots';
import { fitStudioGrid, mmToCell, rasterizeStudioProject } from './raster';
import { STUDIO_TEMPLATES, templateById } from './templates';
import type {
  AnalysisResult,
  GridFit,
  PortSpec,
  StudioMaterial,
  StudioProject,
  StudioShape,
  SweepTrace,
} from './types';

const SHAPE_ICONS = {
  rect: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2.5" y="3.5" width="11" height="9" rx="1.5"/></svg>',
  circle: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="5.2"/></svg>',
  wire: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><line x1="3" y1="12.5" x2="13" y2="3.5"/><circle cx="3" cy="12.5" r="1.4" fill="currentColor"/><circle cx="13" cy="3.5" r="1.4" fill="currentColor"/></svg>',
  port: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="5.5" stroke-dasharray="2.5 2"/><circle cx="8" cy="8" r="2.2" fill="currentColor" stroke="none"/></svg>',
  polygon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><polygon points="8,2.2 13.5,6.2 11.4,13 4.6,13 2.5,6.2"/></svg>',
  arc: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 11.5A5.5 5.5 0 0 1 13 6"/></svg>',
  probe: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="3"/><path d="M8 2v3M8 11v3M2 8h3M11 8h3"/></svg>',
  analyze: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12.5h12"/><path d="M2.5 9.5 5.5 5l3 5.5L11.5 3l2 4.5"/></svg>',
  undo: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 6.5H10a3.5 3.5 0 1 1 0 7H7"/><path d="M6.5 4 4 6.5 6.5 9"/></svg>',
  redo: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 6.5H6a3.5 3.5 0 1 0 0 7h3"/><path d="M9.5 4 12 6.5 9.5 9"/></svg>',
  reset: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8a4.8 4.8 0 1 0 1.4-3.4L3 6.2"/><path d="M3 3.2v3h3"/></svg>',
};

/**
 * Mount Maxwell Studio inside `#app`.
 * Reuses the existing WebGPU / WebGL2 `MaxwellBackend` for 60fps real-time waves
 * and runs the broadband S-parameter + NTFF analyzer on demand via the Analyze button.
 */
export async function mountStudio(root: HTMLElement, simCanvas: HTMLCanvasElement): Promise<CustomDemoHandle> {
  let project = await loadInitialProject();
  let advanced = new URLSearchParams(location.search).get('advanced') === '1';
  let activeMaterialId = 'metal';
  let viewMode: 'ez' | 'energy' = 'ez';
  let paused = false;
  let selection: Selection = null;
  let analysis: AnalysisResult | null = null;
  let sweepTraces: SweepTrace[] = [];
  type DrawerTab = 'sparams' | 'smith' | 'sweep' | 'layers';
  let activeTab: DrawerTab = 'sparams';
  let hoverFreqGhz: number | null = null;
  let sPlotBox = { left: 42, right: 280, top: 16, bottom: 134 };
  let analyzeAbort: AbortController | null = null;
  let disposed = false;
  let rafId = 0;
  let chromeBridge: { setStatus: (text: string) => void; syncPaused: (p: boolean) => void } | null = null;

  // Undo / redo history
  const undoStack: string[] = [];
  const redoStack: string[] = [];
  const snapshot = () => JSON.stringify(project);
  let lastSavedSnap = snapshot();

  const commitHistory = () => {
    const cur = snapshot();
    if (cur === lastSavedSnap) return;
    undoStack.push(lastSavedSnap);
    if (undoStack.length > 60) undoStack.shift();
    redoStack.length = 0;
    lastSavedSnap = cur;
    updateUndoButtons();
  };

  // Build Studio root DOM
  const studioRoot = document.createElement('div');
  studioRoot.className = 'studio-root';
  studioRoot.dataset.drawer = 'closed';
  root.append(studioRoot);

  // Stage container (keeps 1:1 physical mm aspect ratio)
  const stageWrap = document.createElement('div');
  stageWrap.className = 'studio-stage-wrap';
  const stageFrame = document.createElement('div');
  stageFrame.className = 'studio-stage-frame';
  const overlayCanvas = document.createElement('canvas');
  overlayCanvas.id = 'studio-overlay';
  stageFrame.append(simCanvas, overlayCanvas);
  simCanvas.dataset.view = viewMode;
  stageWrap.append(stageFrame);
  studioRoot.append(stageWrap);

  const toast = createToast(studioRoot);

  // Live backend state (rebuilt only when domain aspect changes)
  const maxLiveCells = resolveLiveGridBudget();
  let fit: GridFit = fitStudioGrid(project.domainMm, maxLiveCells);
  let backend: MaxwellBackend | null = null;

  const sizeStageFrame = () => {
    const availW = Math.max(200, stageWrap.clientWidth);
    const availH = Math.max(200, stageWrap.clientHeight);
    const aspect = fit.width / Math.max(1, fit.height);
    let w = availW;
    let h = w / aspect;
    if (h > availH) {
      h = availH;
      w = h * aspect;
    }
    stageFrame.style.width = `${Math.floor(w)}px`;
    stageFrame.style.height = `${Math.floor(h)}px`;
    backend?.resize();
    editor.render();
  };

  const buildLiveSources = (): SourceSpec[] => {
    const p1 = project.ports[0];
    if (!p1) return [];
    const omega = omegaFromGhz(project.activeFreqGhz, fit.dxMm);
    const c = mmToCell(fit, p1.x, p1.y);
    if (p1.lengthMm > 1) {
      const rad = (p1.angleDeg * Math.PI) / 180;
      const half = (p1.lengthMm * 0.5) / fit.dxMm;
      return [
        {
          id: 0,
          kind: 2,
          x: c.x - Math.cos(rad) * half,
          y: c.y - Math.sin(rad) * half,
          x2: c.x + Math.cos(rad) * half,
          y2: c.y + Math.sin(rad) * half,
          amplitude: 0.18,
          omega,
          phase: 0,
          t0: 0,
          tau: 12,
        },
      ];
    }
    return [
      {
        id: 0,
        kind: 0,
        x: c.x,
        y: c.y,
        x2: c.x,
        y2: c.y,
        amplitude: 1.35,
        omega,
        phase: 0,
        t0: 0,
        tau: 12,
      },
    ];
  };

  const syncMaterialsAndSources = (reset = false) => {
    if (!backend || backend.width !== fit.width || backend.height !== fit.height) return;
    backend.setMaterials(rasterizeStudioProject(project, fit));
    backend.setSources(buildLiveSources());
    if (reset) {
      backend.resetFields();
      // Pre-warm steady-state wavefronts across the domain so frame 1 shows full wave physics
      const warmSteps = Math.min(380, Math.round(Math.max(fit.width, fit.height) * 0.95));
      backend.step(warmSteps);
    }
    editor.render();
  };

  let rebuildSeq = 0;
  const rebuildBackend = async () => {
    const seq = ++rebuildSeq;
    const targetFit = fitStudioGrid(project.domainMm, maxLiveCells);
    fit = targetFit;
    sizeStageFrame();
    if (backend && backend.width === targetFit.width && backend.height === targetFit.height) {
      syncMaterialsAndSources(true);
      return;
    }
    backend?.dispose();
    backend = null;
    const next = await createMaxwellBackend(simCanvas, {
      width: targetFit.width,
      height: targetFit.height,
      pml: targetFit.pml,
    });
    if (disposed || seq !== rebuildSeq) {
      next.dispose();
      return;
    }
    backend = next;
    syncMaterialsAndSources(true);
  };

  // Interactive CAD Canvas Editor
  const editor = new StudioCanvasEditor(overlayCanvas, {
    getProject: () => project,
    getFit: () => fit,
    getSelection: () => selection,
    setSelection(next) {
      selection = next;
      refreshInspector();
      refreshLayersList();
      editor.render();
    },
    onGeometryLiveChange() {
      syncMaterialsAndSources(false);
      refreshInspector();
    },
    onCommitHistory() {
      commitHistory();
      refreshLayersList();
    },
    onDropPaletteItem(itemType, xMm, yMm) {
      spawnItem(itemType, xMm, yMm);
    },
  });

  // ── 1. Top-Center Bar: 5 Core Templates + 2D TMz Honesty Badge + Advanced Toggle ──
  const topbar = createGlassPanel('studio-topbar uk-glass-pill');
  const tplButtons = new Map<string, HTMLButtonElement>();
  for (const tpl of STUDIO_TEMPLATES.filter((t) => t.core)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'studio-tpl-btn';
    btn.textContent = tpl.label;
    btn.title = tpl.tagline;
    btn.setAttribute('aria-pressed', tpl.id === project.templateId ? 'true' : 'false');
    btn.addEventListener('click', () => {
      void loadTemplate(tpl.id);
    });
    tplButtons.set(tpl.id, btn);
    topbar.append(btn);
  }

  // Extra templates selector (Advanced only)
  const extraTplSelect = document.createElement('select');
  extraTplSelect.className = 'studio-tpl-btn studio-adv-only';
  extraTplSelect.hidden = !advanced;
  extraTplSelect.title = 'More EM templates';
  extraTplSelect.style.background = 'rgba(15, 21, 34, 0.85)';
  const placeholderOpt = document.createElement('option');
  placeholderOpt.value = '';
  placeholderOpt.textContent = 'More…';
  extraTplSelect.append(placeholderOpt);
  for (const tpl of STUDIO_TEMPLATES.filter((t) => !t.core)) {
    const opt = document.createElement('option');
    opt.value = tpl.id;
    opt.textContent = tpl.label;
    extraTplSelect.append(opt);
  }
  extraTplSelect.addEventListener('change', () => {
    if (extraTplSelect.value) {
      void loadTemplate(extraTplSelect.value);
      extraTplSelect.value = '';
    }
  });
  topbar.append(extraTplSelect);

  const sep1 = document.createElement('span');
  sep1.className = 'studio-topbar-sep';
  topbar.append(sep1);

  // Honest 2D TMz badge & popover
  const twoDPill = document.createElement('button');
  twoDPill.type = 'button';
  twoDPill.className = 'studio-2d-pill';
  twoDPill.textContent = '2D TMz';
  twoDPill.title = 'About the 2D TMz physics model';

  const twoDPopoverBody = document.createElement('div');
  twoDPopoverBody.innerHTML = `
    <p class="demo-info-kicker">Honest Physics · 2D TMz FDTD</p>
    <h2 class="uk-popover__title">What 2D TMz means</h2>
    <p class="uk-popover__body">
      Maxwell Studio solves <strong>(E<sub>z</sub>, H<sub>x</sub>, H<sub>y</sub>)</strong> with <strong>∂/∂z = 0</strong>.
      Every shape is infinitely tall out of the screen:
    </p>
    <ul style="margin:8px 0 0;padding-left:16px;font-size:12px;line-height:1.55;color:var(--text-secondary);">
      <li>A point <strong>Port</strong> is an infinite z-directed line current.</li>
      <li><strong>Dipole / Yagi</strong> are 2D cross-sections, not full 3D wire antennas.</li>
      <li><strong>H-plane waveguides &amp; iris filters</strong> (TE<sub>10</sub>) and normal-incidence <strong>Bragg mirrors</strong> are mathematically exact in 2D TMz.</li>
    </ul>
  `;
  const twoDPopover = createPopover(twoDPopoverBody);
  studioRoot.append(twoDPopover.el);
  twoDPill.addEventListener('click', () => twoDPopover.toggle(twoDPill));
  topbar.append(twoDPill);

  // Advanced Toggle
  const advToggle = document.createElement('button');
  advToggle.type = 'button';
  advToggle.className = 'studio-adv-toggle';
  advToggle.setAttribute('aria-pressed', advanced ? 'true' : 'false');
  advToggle.innerHTML = '<span class="studio-adv-dot"></span><span>Advanced</span>';
  advToggle.title = 'Toggle pro tools: Smith chart, S21, sweeps, layers, polygon/arc, Touchstone export';
  advToggle.addEventListener('click', () => {
    advanced = !advanced;
    syncAdvancedVisibility();
    toast.show(advanced ? 'Advanced tools enabled' : 'Simple mode');
  });
  topbar.append(advToggle);
  studioRoot.append(topbar);

  // ── 2. Left Compact Rail: Drag-and-Drop Shapes + 5 Material Color Chips ──
  const rail = createGlassPanel('studio-rail');
  const shapesSec = document.createElement('div');
  shapesSec.className = 'studio-rail-section';
  const shapesLabel = document.createElement('span');
  shapesLabel.className = 'studio-rail-label';
  shapesLabel.textContent = 'Add';
  shapesSec.append(shapesLabel);

  const shapePaletteDefs: Array<{ id: string; label: string; icon: keyof typeof SHAPE_ICONS; adv?: boolean; port?: boolean }> = [
    { id: 'rect', label: 'Rect', icon: 'rect' },
    { id: 'circle', label: 'Circle', icon: 'circle' },
    { id: 'wire', label: 'Wire', icon: 'wire' },
    { id: 'port', label: 'Port', icon: 'port', port: true },
    { id: 'polygon', label: 'Poly', icon: 'polygon', adv: true },
    { id: 'arc', label: 'Arc', icon: 'arc', adv: true },
    { id: 'probe', label: 'Probe', icon: 'probe', adv: true },
  ];

  for (const item of shapePaletteDefs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `studio-shape-item${item.port ? ' studio-shape-item--port' : ''}${item.adv ? ' studio-adv-only' : ''}`;
    if (item.adv) btn.hidden = !advanced;
    btn.draggable = true;
    btn.title = `Drag onto canvas or click to add ${item.label}`;
    btn.innerHTML = `${SHAPE_ICONS[item.icon]}<span>${item.label}</span>`;
    btn.addEventListener('dragstart', (e) => {
      e.dataTransfer?.setData('application/x-maxwell-item', item.id);
      e.dataTransfer?.setData('text/plain', item.id);
    });
    btn.addEventListener('click', () => {
      const jitter = ((project.shapes.length % 5) - 2) * project.snapMm * 2;
      spawnItem(item.id, project.domainMm.width * 0.5 + jitter, project.domainMm.height * 0.5 + jitter);
    });
    shapesSec.append(btn);
  }

  const railDiv = document.createElement('div');
  railDiv.className = 'studio-rail-divider';

  const matSec = document.createElement('div');
  matSec.className = 'studio-rail-section';
  const matLabel = document.createElement('span');
  matLabel.className = 'studio-rail-label';
  matLabel.textContent = 'Mat';
  matSec.append(matLabel);

  const matChipContainer = document.createElement('div');
  matChipContainer.className = 'studio-rail-section';
  matSec.append(matChipContainer);

  // Custom Material popover (Advanced only)
  const customMatBtn = document.createElement('button');
  customMatBtn.type = 'button';
  customMatBtn.className = 'studio-mat-chip studio-adv-only';
  customMatBtn.hidden = !advanced;
  customMatBtn.title = 'Create custom dielectric material (εr, σ)';
  customMatBtn.innerHTML = '<span class="studio-mat-swatch" style="background:linear-gradient(135deg,#a78bfa,#38bdf8)"></span><span>+ εr</span>';

  const customMatBody = document.createElement('div');
  customMatBody.innerHTML = `
    <p class="demo-info-kicker">Custom Dielectric</p>
    <h2 class="uk-popover__title">Add material preset</h2>
    <div class="studio-modal-row">
      <label class="studio-sweep-full">Name<input id="cm-name" type="text" value="Alumina" /></label>
      <label>εr (1–65)<input id="cm-eps" type="number" min="1" max="65" step="0.1" value="9.8" /></label>
      <label>σ (S/m)<input id="cm-sig" type="number" min="0" max="10" step="0.005" value="0.002" /></label>
    </div>
    <div style="display:flex;justify-content:flex-end;margin-top:10px;">
      <button type="button" class="uk-btn uk-btn--accent" id="cm-add">Add Material</button>
    </div>
  `;
  const customMatPop = createPopover(customMatBody);
  studioRoot.append(customMatPop.el);
  customMatBtn.addEventListener('click', () => customMatPop.toggle(customMatBtn));
  customMatBody.querySelector('#cm-add')?.addEventListener('click', () => {
    const nameEl = customMatBody.querySelector<HTMLInputElement>('#cm-name');
    const epsEl = customMatBody.querySelector<HTMLInputElement>('#cm-eps');
    const sigEl = customMatBody.querySelector<HTMLInputElement>('#cm-sig');
    const name = (nameEl?.value.trim() || 'Custom').slice(0, 16);
    const epsR = Math.max(1, Math.min(65, Number(epsEl?.value) || 4));
    const sigmaSi = Math.max(0, Math.min(50, Number(sigEl?.value) || 0));
    const id = `custom-${Date.now().toString(36)}`;
    const mat: StudioMaterial = {
      id,
      name,
      shortName: name.slice(0, 7),
      kind: 'dielectric',
      epsR,
      sigmaSi,
      color: '#a78bfa',
      note: `Custom dielectric (εr = ${epsR}, σ = ${sigmaSi} S/m).`,
    };
    project.customMaterials.push(mat);
    activeMaterialId = id;
    commitHistory();
    renderMaterialChips();
    customMatPop.close();
    toast.show(`Added ${name} (εr=${epsR})`);
  });
  matSec.append(customMatBtn);

  const renderMaterialChips = () => {
    matChipContainer.innerHTML = '';
    const mats = advanced
      ? allMaterials(project.customMaterials)
      : BUILTIN_MATERIALS.filter((m) => (CORE_MATERIAL_IDS as readonly string[]).includes(m.id));
    for (const m of mats) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'studio-mat-chip';
      btn.setAttribute('aria-pressed', m.id === activeMaterialId ? 'true' : 'false');
      btn.title = `${m.name}: ${m.note}`;
      const swatch = document.createElement('span');
      swatch.className = `studio-mat-swatch${m.kind === 'air' ? ' studio-mat-swatch--air' : ''}`;
      if (m.kind !== 'air') swatch.style.background = m.color;
      const lbl = document.createElement('span');
      lbl.textContent = m.shortName;
      btn.append(swatch, lbl);
      btn.addEventListener('click', () => {
        activeMaterialId = m.id;
        // If a shape is currently selected, apply this material immediately!
        if (selection?.kind === 'shape') {
          const s = project.shapes.find((sh) => sh.id === selection!.id);
          if (s) {
            s.materialId = m.id;
            commitHistory();
            syncMaterialsAndSources(false);
            refreshLayersList();
          }
        }
        renderMaterialChips();
      });
      matChipContainer.append(btn);
    }
  };
  renderMaterialChips();

  rail.append(shapesSec, railDiv, matSec);
  studioRoot.append(rail);

  // ── 3. Contextual Selection Micro-Bar ──
  const inspector = createGlassPanel('studio-inspector uk-glass-pill');
  inspector.hidden = true;
  studioRoot.append(inspector);

  const refreshInspector = () => {
    inspector.innerHTML = '';
    if (!selection) {
      inspector.hidden = true;
      return;
    }
    inspector.hidden = false;

    const addNumField = (label: string, value: number, step: number, onChange: (v: number) => void) => {
      const wrap = document.createElement('label');
      wrap.className = 'studio-field';
      const span = document.createElement('span');
      span.textContent = label;
      const input = document.createElement('input');
      input.type = 'number';
      input.step = String(step);
      input.value = String(Math.round(value * 10) / 10);
      input.addEventListener('change', () => {
        const v = Number(input.value);
        if (Number.isFinite(v)) {
          onChange(v);
          commitHistory();
          syncMaterialsAndSources(false);
        }
      });
      wrap.append(span, input);
      inspector.append(wrap);
    };

    if (selection.kind === 'shape') {
      const shape = project.shapes.find((s) => s.id === selection!.id);
      if (!shape) {
        inspector.hidden = true;
        return;
      }
      const title = document.createElement('span');
      title.className = 'studio-inspector-name';
      title.textContent = shape.name;
      inspector.append(title);

      if (shape.kind === 'rect') {
        addNumField('W', shape.w, 1, (v) => (shape.w = Math.max(1, v)));
        addNumField('H', shape.h, 1, (v) => (shape.h = Math.max(1, v)));
        addNumField('°', shape.rotationDeg, 15, (v) => (shape.rotationDeg = v));
      } else if (shape.kind === 'circle') {
        addNumField('R', shape.r, 1, (v) => (shape.r = Math.max(1, v)));
      } else if (shape.kind === 'wire') {
        addNumField('T', shape.thickness, 1, (v) => (shape.thickness = Math.max(1, v)));
        addNumField('°', shape.rotationDeg, 15, (v) => (shape.rotationDeg = v));
      } else if (shape.kind === 'arc') {
        addNumField('R', shape.radius, 1, (v) => (shape.radius = Math.max(2, v)));
        addNumField('T', shape.thickness, 1, (v) => (shape.thickness = Math.max(1, v)));
      }

      const dupBtn = createButton({
        label: 'Dup',
        variant: 'ghost',
        pill: true,
        title: 'Duplicate (D)',
        onClick: () => duplicateSelected(),
      });
      dupBtn.style.height = '24px';
      dupBtn.style.padding = '0 8px';
      inspector.append(dupBtn);

      if (advanced) {
        const arrBtn = createButton({
          label: 'Array ×3',
          variant: 'ghost',
          pill: true,
          title: 'Create 3-element linear array',
          onClick: () => arraySelected(),
        });
        arrBtn.style.height = '24px';
        arrBtn.style.padding = '0 8px';
        inspector.append(arrBtn);
      }

      const delBtn = createButton({
        label: 'Delete',
        variant: 'ghost',
        pill: true,
        title: 'Delete (Backspace)',
        onClick: () => deleteSelected(),
      });
      delBtn.style.height = '24px';
      delBtn.style.padding = '0 8px';
      delBtn.style.color = '#fda4af';
      inspector.append(delBtn);
    } else if (selection.kind === 'port') {
      const port = project.ports.find((p) => p.id === selection!.id);
      if (!port) {
        inspector.hidden = true;
        return;
      }
      const title = document.createElement('span');
      title.className = 'studio-inspector-name';
      title.textContent = port.name;
      inspector.append(title);
      addNumField('Z₀ Ω', port.z0Ohm, 5, (v) => (port.z0Ohm = Math.max(5, Math.min(1000, v))));
      addNumField('Len', port.lengthMm, 2, (v) => (port.lengthMm = Math.max(0, Math.min(200, v))));
      if (project.ports.length > 1) {
        const delBtn = createButton({
          label: 'Remove',
          variant: 'ghost',
          pill: true,
          onClick: () => deleteSelected(),
        });
        delBtn.style.height = '24px';
        delBtn.style.color = '#fda4af';
        inspector.append(delBtn);
      }
    } else if (selection.kind === 'probe') {
      const pr = project.probes.find((p) => p.id === selection!.id);
      if (!pr) {
        inspector.hidden = true;
        return;
      }
      const title = document.createElement('span');
      title.className = 'studio-inspector-name';
      title.textContent = pr.name;
      inspector.append(title);
      const delBtn = createButton({
        label: 'Remove',
        variant: 'ghost',
        pill: true,
        onClick: () => deleteSelected(),
      });
      delBtn.style.height = '24px';
      delBtn.style.color = '#fda4af';
      inspector.append(delBtn);
    }
  };

  // ── 4. Bottom Floating Lab Dock (Freq + λ, Ez/|E|², Undo/Redo, Big Analyze CTA) ──
  const dock = createGlassPanel('studio-dock uk-glass-pill');

  const freqGroup = document.createElement('div');
  freqGroup.className = 'studio-freq-group';
  const freqSlider = document.createElement('input');
  freqSlider.type = 'range';
  freqSlider.style.width = '104px';
  freqSlider.style.accentColor = 'var(--accent)';
  freqSlider.setAttribute('aria-label', 'Active frequency (GHz)');
  const freqReadout = document.createElement('span');
  freqReadout.className = 'studio-freq-val';
  const lamReadout = document.createElement('span');
  lamReadout.className = 'studio-lam-val';

  const syncFreqSlider = () => {
    freqSlider.min = String(project.freqMinGhz);
    freqSlider.max = String(project.freqMaxGhz);
    freqSlider.step = '0.05';
    freqSlider.value = String(project.activeFreqGhz);
    freqReadout.textContent = `${project.activeFreqGhz.toFixed(2)} GHz`;
    lamReadout.textContent = `λ₀ ${lambdaMm(project.activeFreqGhz).toFixed(0)} mm`;
  };
  syncFreqSlider();

  freqSlider.addEventListener('input', () => {
    project.activeFreqGhz = Number(freqSlider.value);
    syncFreqSlider();
    backend?.setSources(buildLiveSources());
    if (analysis) renderPlots();
    editor.render();
  });
  freqGroup.append(freqSlider, freqReadout, lamReadout);
  dock.append(freqGroup);

  const dockSep1 = document.createElement('span');
  dockSep1.className = 'studio-topbar-sep';
  dock.append(dockSep1);

  // Ez / |E|² toggle
  const viewSeg = document.createElement('div');
  viewSeg.className = 'studio-seg';
  const ezBtn = document.createElement('button');
  ezBtn.type = 'button';
  ezBtn.textContent = 'Ez';
  ezBtn.setAttribute('aria-pressed', 'true');
  const enBtn = document.createElement('button');
  enBtn.type = 'button';
  enBtn.textContent = '|E|²';
  enBtn.setAttribute('aria-pressed', 'false');
  ezBtn.addEventListener('click', () => {
    viewMode = 'ez';
    simCanvas.dataset.view = 'ez';
    ezBtn.setAttribute('aria-pressed', 'true');
    enBtn.setAttribute('aria-pressed', 'false');
  });
  enBtn.addEventListener('click', () => {
    viewMode = 'energy';
    simCanvas.dataset.view = 'energy';
    ezBtn.setAttribute('aria-pressed', 'false');
    enBtn.setAttribute('aria-pressed', 'true');
  });
  viewSeg.append(ezBtn, enBtn);
  dock.append(viewSeg);

  // Undo / Redo / Reset wave
  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.className = 'uk-btn uk-btn--ghost uk-btn--icon';
  undoBtn.title = 'Undo (Ctrl/Cmd+Z)';
  undoBtn.innerHTML = SHAPE_ICONS.undo;
  undoBtn.addEventListener('click', () => undo());

  const redoBtn = document.createElement('button');
  redoBtn.type = 'button';
  redoBtn.className = 'uk-btn uk-btn--ghost uk-btn--icon';
  redoBtn.title = 'Redo (Ctrl/Cmd+Shift+Z)';
  redoBtn.innerHTML = SHAPE_ICONS.redo;
  redoBtn.addEventListener('click', () => redo());

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'uk-btn uk-btn--ghost uk-btn--icon';
  resetBtn.title = 'Reset field wave';
  resetBtn.innerHTML = SHAPE_ICONS.reset;
  resetBtn.addEventListener('click', () => {
    backend?.resetFields();
  });

  const updateUndoButtons = () => {
    undoBtn.style.opacity = undoStack.length ? '1' : '0.35';
    redoBtn.style.opacity = redoStack.length ? '1' : '0.35';
  };
  updateUndoButtons();

  dock.append(undoBtn, redoBtn, resetBtn);

  // Big primary Analyze button
  const analyzeBtn = document.createElement('button');
  analyzeBtn.type = 'button';
  analyzeBtn.className = 'studio-analyze-btn';
  analyzeBtn.title = 'Run broadband FDTD sweep for S11, resonances & radiation pattern (A)';
  analyzeBtn.innerHTML = `${SHAPE_ICONS.analyze}<span>Analyze</span>`;
  const analyzeProgress = document.createElement('span');
  analyzeProgress.className = 'studio-progress';
  analyzeProgress.style.width = '0%';
  analyzeBtn.append(analyzeProgress);
  analyzeBtn.addEventListener('click', () => {
    void runAnalysis();
  });
  dock.append(analyzeBtn);
  studioRoot.append(dock);

  // ── 5. Right Slide-In Analysis Results Drawer ──
  const drawer = createGlassPanel('studio-drawer');
  const drawerHead = document.createElement('div');
  drawerHead.className = 'studio-drawer-head';
  const drawerTitleWrap = document.createElement('div');
  const drawerTitle = document.createElement('h2');
  drawerTitle.className = 'studio-drawer-title';
  drawerTitle.textContent = 'Analysis';
  const drawerSub = document.createElement('div');
  drawerSub.className = 'studio-drawer-sub';
  drawerSub.textContent = 'Click Analyze to compute S11 & far-field';
  drawerTitleWrap.append(drawerTitle, drawerSub);

  const closeDrawerBtn = createButton({
    label: '×',
    variant: 'ghost',
    pill: true,
    ariaLabel: 'Close analysis drawer',
    onClick: () => {
      studioRoot.dataset.drawer = 'closed';
      setTimeout(sizeStageFrame, 280);
    },
  });
  closeDrawerBtn.style.width = '28px';
  closeDrawerBtn.style.height = '28px';
  closeDrawerBtn.style.padding = '0';
  drawerHead.append(drawerTitleWrap, closeDrawerBtn);
  drawer.append(drawerHead);

  // Advanced tabs (hidden in Simple mode!)
  const tabBar = document.createElement('div');
  tabBar.className = 'studio-tabs studio-adv-only';
  tabBar.hidden = !advanced;
  const tabButtons = new Map<DrawerTab, HTMLButtonElement>();
  const tabDefs: Array<{ id: DrawerTab; label: string }> = [
    { id: 'sparams', label: 'S-Params' },
    { id: 'smith', label: 'Smith' },
    { id: 'sweep', label: 'Sweep' },
    { id: 'layers', label: 'Layers' },
  ];
  for (const t of tabDefs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'studio-tab';
    b.textContent = t.label;
    b.setAttribute('aria-selected', t.id === activeTab ? 'true' : 'false');
    b.addEventListener('click', () => {
      activeTab = t.id;
      syncTabs();
    });
    tabButtons.set(t.id, b);
    tabBar.append(b);
  }
  drawer.append(tabBar);

  // Tab panels
  const paneSParams = document.createElement('div');
  paneSParams.className = 'studio-pane';

  // Card 1: S11 / Resonance Plot
  const sCard = document.createElement('div');
  sCard.className = 'studio-card';
  const sCardHead = document.createElement('div');
  sCardHead.className = 'studio-card-head';
  const sCardTitle = document.createElement('span');
  sCardTitle.className = 'studio-card-title';
  sCardTitle.textContent = 'Return Loss · S11';
  const sCardReadout = document.createElement('span');
  sCardReadout.className = 'studio-card-readout';
  sCardHead.append(sCardTitle, sCardReadout);

  const sCanvas = document.createElement('canvas');
  sCanvas.className = 'studio-plot-canvas';
  sCanvas.title = 'Click any frequency to animate the live wave at that frequency';

  const resChips = document.createElement('div');
  resChips.className = 'studio-res-chips';

  sCard.append(sCardHead, sCanvas, resChips);
  paneSParams.append(sCard);

  // Card 2: Radiation Pattern Polar Plot
  const rCard = document.createElement('div');
  rCard.className = 'studio-card';
  const rCardHead = document.createElement('div');
  rCardHead.className = 'studio-card-head';
  const rCardTitle = document.createElement('span');
  rCardTitle.className = 'studio-card-title';
  rCardTitle.textContent = 'Radiation Pattern';
  const rCardFreq = document.createElement('span');
  rCardFreq.className = 'studio-card-readout';
  rCardHead.append(rCardTitle, rCardFreq);

  const rCanvas = document.createElement('canvas');
  rCanvas.className = 'studio-polar-canvas';

  const rStats = document.createElement('div');
  rStats.className = 'studio-stat-grid';
  rCard.append(rCardHead, rCanvas, rStats);
  paneSParams.append(rCard);

  // Lesson note
  const lessonEl = document.createElement('p');
  lessonEl.className = 'studio-lesson';
  paneSParams.append(lessonEl);

  // Advanced pane: Smith Chart
  const paneSmith = document.createElement('div');
  paneSmith.className = 'studio-pane';
  paneSmith.hidden = true;
  const smithCard = document.createElement('div');
  smithCard.className = 'studio-card';
  const smithHead = document.createElement('div');
  smithHead.className = 'studio-card-head';
  const smithTitle = document.createElement('span');
  smithTitle.className = 'studio-card-title';
  smithTitle.textContent = 'Smith Chart · Z_in';
  const smithReadout = document.createElement('span');
  smithReadout.className = 'studio-card-readout';
  smithHead.append(smithTitle, smithReadout);
  const smithCanvas = document.createElement('canvas');
  smithCanvas.className = 'studio-polar-canvas';
  smithCanvas.style.height = '240px';
  const smithStats = document.createElement('div');
  smithStats.className = 'studio-stat-grid';
  smithCard.append(smithHead, smithCanvas, smithStats);
  paneSmith.append(smithCard);

  // Advanced pane: Parameter Sweep
  const paneSweep = document.createElement('div');
  paneSweep.className = 'studio-pane';
  paneSweep.hidden = true;
  const sweepCard = document.createElement('div');
  sweepCard.className = 'studio-card';
  sweepCard.innerHTML = `<div class="studio-card-head"><span class="studio-card-title">Parameter Sweep</span><span class="studio-card-readout" id="sw-status"></span></div>`;
  const sweepForm = document.createElement('div');
  sweepForm.className = 'studio-sweep-form';
  const swTargetSel = document.createElement('select');
  const swParamSel = document.createElement('select');
  for (const [val, lbl] of [
    ['w', 'Width (mm)'],
    ['h', 'Height (mm)'],
    ['r', 'Radius (mm)'],
    ['x', 'Center X (mm)'],
    ['y', 'Center Y (mm)'],
  ]) {
    const o = document.createElement('option');
    o.value = val;
    o.textContent = lbl;
    swParamSel.append(o);
  }
  const swMinIn = document.createElement('input');
  swMinIn.type = 'number';
  swMinIn.value = '20';
  const swMaxIn = document.createElement('input');
  swMaxIn.type = 'number';
  swMaxIn.value = '60';
  const swCountIn = document.createElement('input');
  swCountIn.type = 'number';
  swCountIn.min = '2';
  swCountIn.max = '7';
  swCountIn.value = '4';

  const mkLbl = (text: string, ctrl: HTMLElement, full = false) => {
    const l = document.createElement('label');
    if (full) l.className = 'studio-sweep-full';
    l.textContent = text;
    l.append(ctrl);
    return l;
  };
  sweepForm.append(
    mkLbl('Shape', swTargetSel, true),
    mkLbl('Parameter', swParamSel, true),
    mkLbl('Start', swMinIn),
    mkLbl('End', swMaxIn),
    mkLbl('Steps (2–7)', swCountIn, true),
  );
  const runSweepBtn = createButton({
    label: 'Run Sweep',
    variant: 'accent',
    pill: true,
    onClick: () => void runParameterSweep(),
  });
  const clearSweepBtn = createButton({
    label: 'Clear',
    variant: 'ghost',
    pill: true,
    onClick: () => {
      sweepTraces = [];
      renderPlots();
      refreshSweepTable();
    },
  });
  const swBtnRow = document.createElement('div');
  swBtnRow.style.display = 'flex';
  swBtnRow.style.gap = '6px';
  swBtnRow.append(runSweepBtn, clearSweepBtn);
  const swResultsEl = document.createElement('div');
  swResultsEl.style.display = 'flex';
  swResultsEl.style.flexDirection = 'column';
  swResultsEl.style.gap = '4px';
  sweepCard.append(sweepForm, swBtnRow, swResultsEl);
  paneSweep.append(sweepCard);

  // Advanced pane: Layers
  const paneLayers = document.createElement('div');
  paneLayers.className = 'studio-pane';
  paneLayers.hidden = true;
  const layersCard = document.createElement('div');
  layersCard.className = 'studio-card';
  layersCard.innerHTML = '<div class="studio-card-head"><span class="studio-card-title">Scene Objects &amp; Layers</span></div>';
  const layersList = document.createElement('div');
  layersList.style.display = 'flex';
  layersList.style.flexDirection = 'column';
  layersList.style.gap = '5px';
  layersCard.append(layersList);
  paneLayers.append(layersCard);

  // Advanced Export row
  const exportCard = document.createElement('div');
  exportCard.className = 'studio-card studio-adv-only';
  exportCard.hidden = !advanced;
  exportCard.innerHTML = '<div class="studio-card-head"><span class="studio-card-title">Project &amp; Export</span></div>';
  const exportRow = document.createElement('div');
  exportRow.className = 'studio-export-row';

  const saveJsonBtn = createButton({
    label: 'Save JSON',
    onClick: () => {
      downloadFile(`${slugify(project.name)}.maxwell.json`, JSON.stringify(project, null, 2), 'application/json');
      toast.show('Saved project JSON');
    },
  });
  const loadJsonInput = document.createElement('input');
  loadJsonInput.type = 'file';
  loadJsonInput.accept = '.json,application/json';
  loadJsonInput.hidden = true;
  loadJsonInput.addEventListener('change', async () => {
    const f = loadJsonInput.files?.[0];
    if (!f) return;
    try {
      const parsed = parseStudioProject(JSON.parse(await f.text()));
      project = parsed;
      selection = null;
      analysis = null;
      sweepTraces = [];
      commitHistory();
      syncFreqSlider();
      renderMaterialChips();
      refreshLayersList();
      await rebuildBackend();
      toast.show(`Loaded ${project.name}`);
    } catch (err) {
      toast.show(err instanceof Error ? err.message : 'Invalid JSON');
    }
    loadJsonInput.value = '';
  });
  const loadJsonBtn = createButton({ label: 'Load JSON', onClick: () => loadJsonInput.click() });
  const touchstoneBtn = createButton({
    label: '.s1p / .s2p',
    onClick: () => {
      if (!analysis) {
        toast.show('Run Analyze first');
        return;
      }
      const { filename, content } = exportTouchstone(analysis, project.name);
      downloadFile(filename, content, 'text/plain');
      toast.show(`Exported ${filename}`);
    },
  });
  const csvBtn = createButton({
    label: 'CSV',
    onClick: () => {
      if (!analysis) {
        toast.show('Run Analyze first');
        return;
      }
      const { filename, content } = exportCsv(analysis, project.name);
      downloadFile(filename, content, 'text/csv');
      toast.show(`Exported ${filename}`);
    },
  });
  const pngBtn = createButton({
    label: 'PNG Plots',
    onClick: () => {
      if (!analysis) {
        toast.show('Run Analyze first');
        return;
      }
      const link = document.createElement('a');
      link.download = `${slugify(project.name)}-s11.png`;
      link.href = sCanvas.toDataURL('image/png');
      link.click();
      toast.show('Exported S11 PNG');
    },
  });
  exportRow.append(saveJsonBtn, loadJsonBtn, loadJsonInput, touchstoneBtn, csvBtn, pngBtn);
  exportCard.append(exportRow);

  drawer.append(paneSParams, paneSmith, paneSweep, paneLayers, exportCard);
  studioRoot.append(drawer);

  // Interactive hover + click on S11 plot -> animate live GPU wave at clicked frequency!
  const freqFromPlotClientX = (clientX: number): number | null => {
    if (!analysis) return null;
    const rect = sCanvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const span = Math.max(1, sPlotBox.right - sPlotBox.left);
    const t = Math.max(0, Math.min(1, (x - sPlotBox.left) / span));
    const f0 = analysis.freqsGhz[0];
    const f1 = analysis.freqsGhz[analysis.freqsGhz.length - 1];
    return f0 + t * (f1 - f0);
  };

  sCanvas.addEventListener('pointermove', (e) => {
    hoverFreqGhz = freqFromPlotClientX(e.clientX);
    if (analysis) renderPlots();
  });
  sCanvas.addEventListener('pointerleave', () => {
    hoverFreqGhz = null;
    if (analysis) renderPlots();
  });
  sCanvas.addEventListener('click', (e) => {
    const f = freqFromPlotClientX(e.clientX);
    if (f === null) return;
    tuneToFrequency(f);
  });

  const tuneToFrequency = (freqGhz: number) => {
    project.activeFreqGhz = Math.round(freqGhz * 100) / 100;
    syncFreqSlider();
    backend?.setSources(buildLiveSources());
    backend?.resetFields();
    backend?.step(120);
    if (analysis) renderPlots();
    editor.render();
  };

  // Sync helpers
  const syncTabs = () => {
    for (const [id, b] of tabButtons) {
      b.setAttribute('aria-selected', id === activeTab ? 'true' : 'false');
    }
    paneSParams.hidden = activeTab !== 'sparams';
    paneSmith.hidden = activeTab !== 'smith';
    paneSweep.hidden = activeTab !== 'sweep';
    paneLayers.hidden = activeTab !== 'layers';
    if (analysis) renderPlots();
  };

  const syncAdvancedVisibility = () => {
    advToggle.setAttribute('aria-pressed', advanced ? 'true' : 'false');
    studioRoot.querySelectorAll<HTMLElement>('.studio-adv-only').forEach((el) => {
      el.hidden = !advanced;
    });
    if (!advanced && activeTab !== 'sparams') {
      activeTab = 'sparams';
      syncTabs();
    }
    renderMaterialChips();
    refreshInspector();
    if (analysis) renderPlots();
  };

  const refreshSweepTargets = () => {
    swTargetSel.innerHTML = '';
    for (const s of project.shapes) {
      const o = document.createElement('option');
      o.value = s.id;
      o.textContent = `${s.name} (${s.kind})`;
      swTargetSel.append(o);
    }
    syncSweepDefaults();
  };

  const syncSweepDefaults = () => {
    const s = project.shapes.find((sh) => sh.id === swTargetSel.value);
    if (!s) return;
    const p = swParamSel.value;
    let base = 20;
    if (s.kind === 'rect') base = p === 'w' ? s.w : p === 'h' ? s.h : p === 'x' ? s.x : s.y;
    else if (s.kind === 'circle') base = p === 'r' ? s.r : p === 'x' ? s.x : s.y;
    swMinIn.value = String(Math.max(2, Math.round(base * 0.7)));
    swMaxIn.value = String(Math.round(base * 1.3));
  };
  swTargetSel.addEventListener('change', syncSweepDefaults);
  swParamSel.addEventListener('change', syncSweepDefaults);

  const refreshLayersList = () => {
    layersList.innerHTML = '';
    for (let i = project.shapes.length - 1; i >= 0; i--) {
      const s = project.shapes[i];
      const mat = findMaterial(s.materialId, project.customMaterials);
      const row = document.createElement('div');
      row.className = 'studio-layer-row';
      row.dataset.selected = selection?.kind === 'shape' && selection.id === s.id ? 'true' : 'false';
      row.addEventListener('click', () => {
        selection = { kind: 'shape', id: s.id };
        refreshInspector();
        refreshLayersList();
        editor.render();
      });

      const left = document.createElement('div');
      left.style.display = 'flex';
      left.style.alignItems = 'center';
      left.style.gap = '7px';
      const dot = document.createElement('span');
      dot.className = 'studio-layer-dot';
      dot.style.background = mat.color;
      const name = document.createElement('span');
      name.textContent = `${s.name}`;
      name.style.opacity = s.visible ? '1' : '0.4';
      left.append(dot, name);

      const visBtn = document.createElement('button');
      visBtn.type = 'button';
      visBtn.className = 'uk-btn uk-btn--ghost';
      visBtn.style.height = '22px';
      visBtn.style.padding = '0 6px';
      visBtn.style.fontSize = '10.5px';
      visBtn.textContent = s.visible ? 'Hide' : 'Show';
      visBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        s.visible = !s.visible;
        commitHistory();
        syncMaterialsAndSources(false);
        refreshLayersList();
      });
      row.append(left, visBtn);
      layersList.append(row);
    }
    refreshSweepTargets();
  };

  const refreshSweepTable = () => {
    swResultsEl.innerHTML = '';
    const palette = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#22d3ee'];
    sweepTraces.forEach((tr, i) => {
      const row = document.createElement('div');
      row.className = 'studio-layer-row';
      row.innerHTML = `
        <span style="display:flex;align-items:center;gap:6px;">
          <span class="studio-layer-dot" style="background:${palette[i % palette.length]}"></span>
          <span>${tr.label}</span>
        </span>
        <span style="font-family:var(--font-mono);color:var(--accent-bright)">${tr.bestFreqGhz.toFixed(2)} GHz · ${tr.bestS11Db.toFixed(1)} dB</span>
      `;
      swResultsEl.append(row);
    });
  };

  const renderPlots = () => {
    if (!analysis) return;
    const fQuery = hoverFreqGhz ?? project.activeFreqGhz;
    const idx = nearestFreqIdx(analysis.freqsGhz, fQuery);
    const s11Val = analysis.s11Db[idx];
    const zVal = analysis.zIn[idx];
    const s21Txt = advanced && analysis.s21Db ? ` · S21 ${analysis.s21Db[idx].toFixed(1)} dB` : '';
    sCardReadout.textContent = `${analysis.freqsGhz[idx].toFixed(2)} GHz · ${s11Val.toFixed(1)} dB${s21Txt}`;

    sPlotBox = drawSParamPlot(sCanvas, {
      result: analysis,
      activeFreqGhz: project.activeFreqGhz,
      hoverFreqGhz,
      showS21: advanced && analysis.s21Db !== null,
      sweepTraces: sweepTraces.length > 0 ? sweepTraces : undefined,
    });

    // Resonance chips
    resChips.innerHTML = '';
    if (analysis.resonances.length === 0) {
      const hint = document.createElement('span');
      hint.style.fontSize = '11px';
      hint.style.color = 'var(--text-muted)';
      hint.textContent = 'Click plot to inspect field at any frequency';
      resChips.append(hint);
    } else {
      for (const res of analysis.resonances) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'studio-res-chip';
        const qStr = res.qFactor ? ` · Q=${res.qFactor.toFixed(1)}` : '';
        chip.textContent = `f₀ ${res.freqGhz.toFixed(2)} GHz (${res.s11Db.toFixed(1)} dB${qStr})`;
        chip.title = 'Click to animate live field at this resonance';
        chip.addEventListener('click', () => tuneToFrequency(res.freqGhz));
        resChips.append(chip);
      }
    }

    // Radiation pattern closest to activeFreqGhz
    let pat = analysis.pattern;
    let bestD = Infinity;
    for (const p of analysis.patternsByFreq) {
      const d = Math.abs(p.freqGhz - project.activeFreqGhz);
      if (d < bestD) {
        bestD = d;
        pat = p;
      }
    }
    rCardFreq.textContent = `${pat.freqGhz.toFixed(2)} GHz`;
    drawRadiationPlot(rCanvas, pat);
    rStats.innerHTML = `
      <div class="studio-stat"><span class="studio-stat-k">Peak Beam</span><span class="studio-stat-v">${pat.peakAngleDeg}°</span></div>
      <div class="studio-stat"><span class="studio-stat-k">2D Direct.</span><span class="studio-stat-v">${pat.directivityDb.toFixed(1)} dB</span></div>
      <div class="studio-stat"><span class="studio-stat-k">${pat.hpbwDeg ? 'HPBW' : 'Front/Back'}</span><span class="studio-stat-v">${pat.hpbwDeg ? `${pat.hpbwDeg}°` : `${pat.frontToBackDb.toFixed(1)} dB`}</span></div>
    `;

    lessonEl.textContent = project.lesson ?? 'Edit geometry or drag the Port, then click Analyze to recompute S11 and far-field radiation.';

    // Smith Chart (Advanced)
    if (advanced && activeTab === 'smith') {
      drawSmithChart(smithCanvas, analysis, project.activeFreqGhz);
      const sign = zVal.im >= 0 ? '+' : '−';
      smithReadout.textContent = `${zVal.re.toFixed(1)} ${sign} j${Math.abs(zVal.im).toFixed(1)} Ω`;
      const gMag = Math.min(0.999, Math.hypot(analysis.s11[idx].re, analysis.s11[idx].im));
      const vswr = (1 + gMag) / Math.max(1e-3, 1 - gMag);
      smithStats.innerHTML = `
        <div class="studio-stat"><span class="studio-stat-k">R_in</span><span class="studio-stat-v">${zVal.re.toFixed(1)} Ω</span></div>
        <div class="studio-stat"><span class="studio-stat-k">X_in</span><span class="studio-stat-v">${sign}${Math.abs(zVal.im).toFixed(1)} Ω</span></div>
        <div class="studio-stat"><span class="studio-stat-k">VSWR</span><span class="studio-stat-v">${vswr > 50 ? '>50' : vswr.toFixed(2)}</span></div>
      `;
    }
  };

  // Actions: spawn, duplicate, array, delete, undo/redo, template load, analyze, sweep
  const spawnItem = (itemType: string, xMm: number, yMm: number) => {
    const id = `obj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const baseSize = Math.max(10, Math.round(Math.min(project.domainMm.width, project.domainMm.height) * 0.14));

    if (itemType === 'port') {
      if (!advanced && project.ports.length >= 1) {
        // Simple mode keeps a single clean port — dropping a port moves P1 cleanly!
        project.ports[0].x = xMm;
        project.ports[0].y = yMm;
        selection = { kind: 'port', id: project.ports[0].id };
        toast.show('Moved Port P1');
      } else {
        const num = project.ports.length + 1;
        const p: PortSpec = {
          id,
          name: `P${num}`,
          x: xMm,
          y: yMm,
          lengthMm: 0,
          angleDeg: 90,
          z0Ohm: 50,
          mode: 'lumped',
        };
        project.ports.push(p);
        selection = { kind: 'port', id };
        toast.show(`Added Port P${num}`);
      }
      commitHistory();
      syncMaterialsAndSources(false);
      refreshInspector();
      return;
    }

    if (itemType === 'probe') {
      const num = project.probes.length + 1;
      project.probes.push({ id, name: `Pr${num}`, x: xMm, y: yMm });
      selection = { kind: 'probe', id };
      commitHistory();
      refreshInspector();
      editor.render();
      return;
    }

    let shape: StudioShape;
    if (itemType === 'circle') {
      shape = {
        id,
        kind: 'circle',
        name: `Circle ${project.shapes.length + 1}`,
        materialId: activeMaterialId,
        layer: 'Geometry',
        visible: true,
        rotationDeg: 0,
        x: xMm,
        y: yMm,
        r: Math.round(baseSize * 0.5),
      };
    } else if (itemType === 'wire') {
      shape = {
        id,
        kind: 'wire',
        name: `Wire ${project.shapes.length + 1}`,
        materialId: activeMaterialId,
        layer: 'Geometry',
        visible: true,
        rotationDeg: 0,
        x1: xMm - baseSize * 0.7,
        y1: yMm,
        x2: xMm + baseSize * 0.7,
        y2: yMm,
        thickness: Math.max(4, Math.round(baseSize * 0.16)),
      };
    } else if (itemType === 'polygon') {
      const r = baseSize * 0.55;
      const pts: Array<[number, number]> = [];
      for (let k = 0; k < 5; k++) {
        const a = -Math.PI / 2 + (k * 2 * Math.PI) / 5;
        pts.push([Math.round(xMm + Math.cos(a) * r), Math.round(yMm + Math.sin(a) * r)]);
      }
      shape = {
        id,
        kind: 'polygon',
        name: `Polygon ${project.shapes.length + 1}`,
        materialId: activeMaterialId,
        layer: 'Geometry',
        visible: true,
        rotationDeg: 0,
        points: pts,
      };
    } else if (itemType === 'arc') {
      shape = {
        id,
        kind: 'arc',
        name: `Arc ${project.shapes.length + 1}`,
        materialId: activeMaterialId,
        layer: 'Geometry',
        visible: true,
        rotationDeg: 0,
        x: xMm,
        y: yMm,
        radius: Math.round(baseSize * 0.75),
        thickness: Math.max(4, Math.round(baseSize * 0.16)),
        startDeg: -60,
        endDeg: 60,
      };
    } else {
      shape = {
        id,
        kind: 'rect',
        name: `Rect ${project.shapes.length + 1}`,
        materialId: activeMaterialId,
        layer: 'Geometry',
        visible: true,
        rotationDeg: 0,
        x: xMm,
        y: yMm,
        w: baseSize,
        h: Math.round(baseSize * 0.6),
      };
    }

    project.shapes.push(shape);
    selection = { kind: 'shape', id };
    commitHistory();
    syncMaterialsAndSources(false);
    refreshInspector();
    refreshLayersList();
  };

  const duplicateSelected = () => {
    if (selection?.kind !== 'shape') return;
    const src = project.shapes.find((s) => s.id === selection!.id);
    if (!src) return;
    const copy = structuredClone(src);
    copy.id = `obj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    copy.name = `${src.name} copy`;
    offsetShape(copy, 12, 12);
    project.shapes.push(copy);
    selection = { kind: 'shape', id: copy.id };
    commitHistory();
    syncMaterialsAndSources(false);
    refreshInspector();
    refreshLayersList();
  };

  const arraySelected = () => {
    if (selection?.kind !== 'shape') return;
    const src = project.shapes.find((s) => s.id === selection!.id);
    if (!src) return;
    for (let k = 1; k <= 2; k++) {
      const copy = structuredClone(src);
      copy.id = `arr-${Date.now().toString(36)}-${k}`;
      copy.name = `${src.name} #${k + 1}`;
      offsetShape(copy, 20 * k, 0);
      project.shapes.push(copy);
    }
    commitHistory();
    syncMaterialsAndSources(false);
    refreshLayersList();
    toast.show('Created 3× linear array');
  };

  const deleteSelected = () => {
    if (!selection) return;
    if (selection.kind === 'shape') {
      project.shapes = project.shapes.filter((s) => s.id !== selection!.id);
    } else if (selection.kind === 'port' && project.ports.length > 1) {
      project.ports = project.ports.filter((p) => p.id !== selection!.id);
    } else if (selection.kind === 'probe') {
      project.probes = project.probes.filter((p) => p.id !== selection!.id);
    }
    selection = null;
    commitHistory();
    syncMaterialsAndSources(false);
    refreshInspector();
    refreshLayersList();
  };

  const undo = () => {
    const prev = undoStack.pop();
    if (!prev) return;
    redoStack.push(snapshot());
    project = JSON.parse(prev);
    lastSavedSnap = prev;
    selection = null;
    updateUndoButtons();
    syncFreqSlider();
    syncMaterialsAndSources(false);
    refreshInspector();
    refreshLayersList();
  };

  const redo = () => {
    const next = redoStack.pop();
    if (!next) return;
    undoStack.push(snapshot());
    project = JSON.parse(next);
    lastSavedSnap = next;
    selection = null;
    updateUndoButtons();
    syncFreqSlider();
    syncMaterialsAndSources(false);
    refreshInspector();
    refreshLayersList();
  };

  const loadTemplate = async (id: string) => {
    analyzeAbort?.abort();
    project = templateById(id);
    selection = null;
    analysis = null;
    sweepTraces = [];
    for (const [k, b] of tplButtons) {
      b.setAttribute('aria-pressed', k === id ? 'true' : 'false');
    }
    commitHistory();
    syncFreqSlider();
    renderMaterialChips();
    refreshInspector();
    refreshLayersList();
    await rebuildBackend();
    toast.show(`Loaded ${project.name}`);
  };

  const runAnalysis = async () => {
    analyzeAbort?.abort();
    const ctrl = new AbortController();
    analyzeAbort = ctrl;
    analyzeBtn.disabled = true;
    analyzeBtn.dataset.busy = 'true';
    analyzeBtn.querySelector('span')!.textContent = 'Solving…';
    analyzeProgress.style.width = '4%';
    studioRoot.dataset.drawer = 'open';
    setTimeout(sizeStageFrame, 280);

    try {
      const res = await analyzeStudioProject(project, {
        maxCells: 184,
        numFreqs: 101,
        patternFreqCount: 15,
        signal: ctrl.signal,
        onProgress(f) {
          analyzeProgress.style.width = `${Math.round(f * 100)}%`;
        },
      });
      if (disposed || ctrl.signal.aborted) return;
      analysis = res;
      sweepTraces = [];
      drawerTitle.textContent = project.name;
      drawerSub.textContent = `${res.meta.gridWidth}×${res.meta.gridHeight} · Δx=${res.meta.dxMm.toFixed(2)}mm · ${Math.round(res.meta.elapsedMs)}ms`;
      if (res.resonances.length > 0 && project.templateId !== 'bragg') {
        const deepest = res.resonances.reduce((best, r) => (r.s11Db < best.s11Db ? r : best), res.resonances[0]);
        project.activeFreqGhz = Math.round(deepest.freqGhz * 100) / 100;
        syncFreqSlider();
        if (backend && backend.width === fit.width && backend.height === fit.height) {
          backend.setSources(buildLiveSources());
          backend.resetFields();
          backend.step(Math.min(340, Math.round(Math.max(fit.width, fit.height) * 0.9)));
        }
      }
      renderPlots();
      refreshSweepTable();
      toast.show(`Analyzed in ${(res.meta.elapsedMs / 1000).toFixed(2)}s`);
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        toast.show(err instanceof Error ? err.message : 'Analysis failed');
      }
    } finally {
      if (analyzeAbort === ctrl) {
        analyzeBtn.disabled = false;
        analyzeBtn.dataset.busy = 'false';
        analyzeBtn.querySelector('span')!.textContent = 'Analyze';
        analyzeProgress.style.width = '0%';
      }
    }
  };

  const runParameterSweep = async () => {
    const shapeId = swTargetSel.value;
    const param = swParamSel.value;
    const vMin = Number(swMinIn.value);
    const vMax = Number(swMaxIn.value);
    const count = Math.max(2, Math.min(7, Math.round(Number(swCountIn.value) || 4)));
    if (!shapeId || !Number.isFinite(vMin) || !Number.isFinite(vMax)) return;

    const statusEl = sweepCard.querySelector<HTMLElement>('#sw-status');
    runSweepBtn.disabled = true;
    sweepTraces = [];
    try {
      for (let k = 0; k < count; k++) {
        const val = vMin + (k / Math.max(1, count - 1)) * (vMax - vMin);
        if (statusEl) statusEl.textContent = `${k + 1} / ${count}`;
        const copy = structuredClone(project);
        const s = copy.shapes.find((sh) => sh.id === shapeId);
        if (s) {
          if (s.kind === 'rect') {
            if (param === 'w') s.w = Math.max(1, val);
            else if (param === 'h') s.h = Math.max(1, val);
            else if (param === 'x') s.x = val;
            else if (param === 'y') s.y = val;
          } else if (s.kind === 'circle') {
            if (param === 'r') s.r = Math.max(1, val);
            else if (param === 'x') s.x = val;
            else if (param === 'y') s.y = val;
          }
        }
        const res = await analyzeStudioProject(copy, { maxCells: 144, numFreqs: 71, patternFreqCount: 3 });
        let bestI = 0;
        for (let i = 1; i < res.s11Db.length; i++) {
          if (res.s11Db[i] < res.s11Db[bestI]) bestI = i;
        }
        sweepTraces.push({
          label: `${param}=${val.toFixed(1)}mm`,
          value: val,
          unit: 'mm',
          freqsGhz: res.freqsGhz,
          s11Db: res.s11Db,
          bestFreqGhz: res.freqsGhz[bestI],
          bestS11Db: res.s11Db[bestI],
        });
        if (!analysis) analysis = res;
      }
      activeTab = 'sparams';
      syncTabs();
      renderPlots();
      refreshSweepTable();
      toast.show(`Sweep complete (${count} runs)`);
    } finally {
      runSweepBtn.disabled = false;
      if (statusEl) statusEl.textContent = '';
    }
  };

  // Share link encoder
  const copyShareLink = async (): Promise<boolean> => {
    try {
      const payload = await encodeStudioProject(project);
      const url = new URL(location.href);
      url.searchParams.set('mode', 'studio');
      url.hash = `#studio=${payload}`;
      history.replaceState(null, '', url.toString());
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url.toString());
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  // Keyboard shortcuts
  const onKeyDown = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (e.key === ' ') {
      e.preventDefault();
      paused = !paused;
      chromeBridge?.syncPaused(paused);
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selection) {
        e.preventDefault();
        deleteSelected();
      }
      return;
    }
    if (e.key === 'd' || e.key === 'D') {
      if (selection?.kind === 'shape') {
        e.preventDefault();
        duplicateSelected();
      }
      return;
    }
    if (e.key === 'r' || e.key === 'R') {
      if (selection?.kind === 'shape') {
        const s = project.shapes.find((sh) => sh.id === selection!.id);
        if (s) {
          e.preventDefault();
          s.rotationDeg = (s.rotationDeg + 15) % 360;
          commitHistory();
          syncMaterialsAndSources(false);
          refreshInspector();
        }
      }
      return;
    }
    if (e.key === 'a' || e.key === 'A') {
      e.preventDefault();
      void runAnalysis();
      return;
    }
    if (['1', '2', '3', '4', '5'].includes(e.key)) {
      const idx = Number(e.key) - 1;
      activeMaterialId = CORE_MATERIAL_IDS[idx];
      renderMaterialChips();
      return;
    }
    if (selection && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      const step = e.shiftKey ? project.snapMm * 5 : project.snapMm;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      if (selection.kind === 'shape') {
        const s = project.shapes.find((sh) => sh.id === selection!.id);
        if (s) offsetShape(s, dx, dy);
      } else if (selection.kind === 'port') {
        const p = project.ports.find((pt) => pt.id === selection!.id);
        if (p) {
          p.x += dx;
          p.y += dy;
        }
      } else if (selection.kind === 'probe') {
        const pr = project.probes.find((pt) => pt.id === selection!.id);
        if (pr) {
          pr.x += dx;
          pr.y += dy;
        }
      }
      commitHistory();
      syncMaterialsAndSources(false);
      refreshInspector();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  const onResize = () => {
    sizeStageFrame();
    if (analysis) renderPlots();
  };
  window.addEventListener('resize', onResize);

  // Boot the GPU backend and start 60fps loop
  refreshLayersList();
  await rebuildBackend();
  document.body.dataset.ready = '1';

  let fpsFrames = 0;
  let fpsLast = performance.now();
  let lastFps = 60;

  const frame = (now: number) => {
    if (disposed) return;
    rafId = requestAnimationFrame(frame);

    if (backend) {
      if (!paused) {
        backend.step(4);
      }
      backend.render({
        mode: viewMode,
        gain: 1,
        showMaterials: false, // Studio's crisp CAD vector overlay draws translucent dielectrics & brushed metal!
        cmap: viewMode === 'energy' ? 0 : 2,
        lo: -44,
        hi: viewMode === 'energy' ? -8 : 0.24,
      });
    }
    editor.render();

    fpsFrames++;
    if (now - fpsLast >= 600) {
      lastFps = Math.round((fpsFrames * 1000) / (now - fpsLast));
      fpsFrames = 0;
      fpsLast = now;
      if (backend) {
        chromeBridge?.setStatus(`${backend.kind} · ${lastFps} fps`);
        document.body.dataset.studioFps = String(lastFps);
        document.body.dataset.studioBackend = backend.kind;
      }
    }
  };
  rafId = requestAnimationFrame(frame);

  // Auto-open analysis drawer if `?analyze=1` is passed (handy for links & screenshots)
  if (new URLSearchParams(location.search).get('analyze') === '1') {
    void runAnalysis();
  }

  return {
    isPaused: () => paused,
    togglePause() {
      paused = !paused;
      return paused;
    },
    copyShareLink,
    setChrome(c) {
      chromeBridge = c;
      if (backend) c.setStatus(`${backend.kind} · ${lastFps} fps`);
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      analyzeAbort?.abort();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
      editor.dispose();
      twoDPopover.dispose();
      customMatPop.dispose();
      backend?.dispose();
      delete simCanvas.dataset.view;
      studioRoot.remove();
    },
  };
}

async function loadInitialProject(): Promise<StudioProject> {
  if (location.hash.startsWith('#studio=') && location.hash.length > 8) {
    try {
      return await decodeStudioProject(location.hash.slice('#studio='.length));
    } catch {
      /* fall through to template */
    }
  }
  const tpl = new URLSearchParams(location.search).get('template') ?? 'yagi';
  return templateById(tpl);
}

function resolveLiveGridBudget(): number {
  const q = Number(new URLSearchParams(location.search).get('grid'));
  if (Number.isFinite(q) && q >= 128) return Math.min(1024, Math.round(q / 16) * 16);
  const mobile = typeof window !== 'undefined' && Math.min(window.innerWidth, window.innerHeight) < 700;
  return mobile ? 288 : 384;
}

function offsetShape(s: StudioShape, dx: number, dy: number) {
  if (s.kind === 'rect' || s.kind === 'circle' || s.kind === 'arc') {
    s.x += dx;
    s.y += dy;
  } else if (s.kind === 'wire') {
    s.x1 += dx;
    s.y1 += dy;
    s.x2 += dx;
    s.y2 += dy;
  } else if (s.kind === 'polygon') {
    s.points = s.points.map(([px, py]) => [px + dx, py + dy]);
  }
}

function nearestFreqIdx(freqs: readonly number[], target: number): number {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < freqs.length; i++) {
    const d = Math.abs(freqs[i] - target);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'maxwell-studio';
}

function downloadFile(filename: string, text: string, mime: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
