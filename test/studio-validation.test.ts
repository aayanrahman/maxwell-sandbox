import { describe, expect, it } from 'vitest';
import { C_LIGHT } from '../src/materials';
import { analyzeStudioProject } from '../src/studio/analysis';
import { decodeStudioProject, encodeStudioProject, exportCsv, exportTouchstone } from '../src/studio/codec';
import { templateBragg, templateDipole, templateFilter, templateWaveguide, templateYagi } from '../src/studio/templates';
import type { StudioProject } from '../src/studio/types';

describe('Studio analytic EM validations', () => {
  it('matches analytic TM1 cutoff fc = c / (2a) = 3.00 GHz for a 50 mm parallel-plate waveguide', async () => {
    const aMm = 50;
    const fcAnalyticGhz = (C_LIGHT / (2 * aMm * 1e-3)) / 1e9; // 2.9979 GHz
    const cy = 60;
    const wallT = 6;

    const project: StudioProject = {
      version: 1,
      name: 'Validation Waveguide',
      templateId: 'waveguide',
      domainMm: { width: 220, height: 120 },
      snapMm: 1,
      freqMinGhz: 1.5,
      freqMaxGhz: 5.5,
      activeFreqGhz: 4.0,
      customMaterials: [],
      shapes: [
        { id: 't', kind: 'rect', name: 'Top', materialId: 'metal', layer: 'WG', visible: true, rotationDeg: 0, x: 110, y: cy - aMm / 2 - wallT / 2, w: 340, h: wallT },
        { id: 'b', kind: 'rect', name: 'Bot', materialId: 'metal', layer: 'WG', visible: true, rotationDeg: 0, x: 110, y: cy + aMm / 2 + wallT / 2, w: 340, h: wallT },
      ],
      ports: [
        { id: 'p1', name: 'P1', x: 35, y: cy, lengthMm: aMm - 2, angleDeg: 90, z0Ohm: 50, mode: 'lumped', profile: 'sin' },
        { id: 'p2', name: 'P2', x: 185, y: cy, lengthMm: aMm - 2, angleDeg: 90, z0Ohm: 50, mode: 'lumped', profile: 'sin' },
      ],
      probes: [],
    };

    const res = await analyzeStudioProject(project, { maxCells: 224, numFreqs: 81, steps: 2000, patternFreqCount: 5 });
    expect(res.s21Db).not.toBeNull();
    const s21Db = res.s21Db!;

    // Below cutoff (2.0 GHz): evanescent decay -> strong attenuation
    const idxBelow = res.freqsGhz.findIndex((f) => f >= 2.0);
    // Above cutoff (4.2 GHz): clean guided TM1 propagation -> near 0 dB transmission
    const idxAbove = res.freqsGhz.findIndex((f) => f >= 4.2);

    expect(s21Db[idxBelow]).toBeLessThan(-25);
    expect(s21Db[idxAbove]).toBeGreaterThan(-1.5);
    expect(res.s11Db[idxBelow]).toBeGreaterThan(-1.5);
    expect(res.s11Db[idxAbove]).toBeLessThan(-10);

    // Find -6 dB transmission crossing as measured cutoff frequency
    let fcMeasured = 0;
    for (let i = 1; i < res.freqsGhz.length; i++) {
      if (s21Db[i - 1] < -6 && s21Db[i] >= -6) {
        const t = (-6 - s21Db[i - 1]) / (s21Db[i] - s21Db[i - 1]);
        fcMeasured = res.freqsGhz[i - 1] + t * (res.freqsGhz[i] - res.freqsGhz[i - 1]);
        break;
      }
    }

    const relErr = Math.abs(fcMeasured - fcAnalyticGhz) / fcAnalyticGhz;
    expect(fcMeasured).toBeGreaterThan(2.8);
    expect(fcMeasured).toBeLessThan(3.2);
    expect(relErr).toBeLessThan(0.04); // within 4% of exact c/(2a)
  });

  it('matches analytic quarter-wave Bragg mirror stopband center (5.00 GHz) and >95% peak reflection', async () => {
    const project = templateBragg();
    const f0AnalyticGhz = 5.0;
    const res = await analyzeStudioProject(project, { maxCells: 224, numFreqs: 101, steps: 1500, patternFreqCount: 5 });

    // Check high reflection at analytic stopband center f0 = 5.0 GHz
    const idxCenter = res.freqsGhz.findIndex((f) => f >= f0AnalyticGhz);
    const s11CenterMag = Math.hypot(res.s11[idxCenter].re, res.s11[idxCenter].im);
    const reflectanceCenter = s11CenterMag * s11CenterMag;
    expect(reflectanceCenter).toBeGreaterThan(0.95);
    expect(res.s11Db[idxCenter]).toBeGreaterThan(-0.5);

    // Measure stopband edges where |S11| > -3 dB around 5.0 GHz
    let fLo = res.freqsGhz[idxCenter];
    for (let i = idxCenter; i > 0; i--) {
      if (res.s11Db[i] < -3) {
        fLo = res.freqsGhz[i];
        break;
      }
    }
    let fHi = res.freqsGhz[idxCenter];
    for (let i = idxCenter; i < res.freqsGhz.length; i++) {
      if (res.s11Db[i] < -3) {
        fHi = res.freqsGhz[i];
        break;
      }
    }
    const fCenterMeasured = 0.5 * (fLo + fHi);
    const bwMeasured = fHi - fLo;

    // Analytic infinite-stack stopband for n1=2.5, n2=1.0: Δf/f0 = (4/π) arcsin((2.5-1)/(2.5+1)) = 0.564 -> [3.59, 6.41] GHz
    expect(Math.abs(fCenterMeasured - f0AnalyticGhz) / f0AnalyticGhz).toBeLessThan(0.05);
    expect(bwMeasured).toBeGreaterThan(2.0);
    expect(bwMeasured).toBeLessThan(3.6);

    // Outside the stopband (e.g. ~2.5 GHz or ~7.5 GHz) there should be passband transmission dips
    const minOutside = Math.min(
      ...res.freqsGhz
        .map((f, i) => ({ f, db: res.s11Db[i] }))
        .filter((p) => p.f < 3.2 || p.f > 6.8)
        .map((p) => p.db),
    );
    expect(minOutside).toBeLessThan(-6);
  });

  it('matches analytic TM11 resonance f11 = 4.504 GHz for a 60 mm × 40 mm rectangular PEC cavity', async () => {
    const lx = 60;
    const ly = 40;
    const f11AnalyticGhz = ((C_LIGHT / 2) * Math.hypot(1 / (lx * 1e-3), 1 / (ly * 1e-3))) / 1e9; // 4.504 GHz
    const cx = 60;
    const cy = 50;
    const t = 6;

    const project: StudioProject = {
      version: 1,
      name: 'Rectangular Cavity',
      templateId: 'custom',
      domainMm: { width: 120, height: 100 },
      snapMm: 1,
      freqMinGhz: 3.0,
      freqMaxGhz: 6.0,
      activeFreqGhz: 4.5,
      customMaterials: [],
      shapes: [
        { id: 'box', kind: 'rect', name: 'Outer PEC', materialId: 'metal', layer: 'Cavity', visible: true, rotationDeg: 0, x: cx, y: cy, w: lx + 2 * t, h: ly + 2 * t },
        { id: 'cav', kind: 'rect', name: 'Inner Air', materialId: 'air', layer: 'Cavity', visible: true, rotationDeg: 0, x: cx, y: cy, w: lx, h: ly },
      ],
      ports: [
        { id: 'p1', name: 'P1', x: cx - 10, y: cy - 5, lengthMm: 0, angleDeg: 90, z0Ohm: 50, mode: 'lumped' },
      ],
      probes: [{ id: 'pr1', name: 'Probe', x: cx + 10, y: cy + 5 }],
    };

    const res = await analyzeStudioProject(project, { maxCells: 192, numFreqs: 121, steps: 2000, patternFreqCount: 3 });
    const spec = res.probeSpectra['pr1'];
    expect(spec).toBeDefined();

    // Find peak frequency in the probe spectrum
    let bestI = 0;
    for (let i = 1; i < spec.length; i++) {
      if (spec[i] > spec[bestI]) bestI = i;
    }
    const fMeasured = res.freqsGhz[bestI];
    const relErr = Math.abs(fMeasured - f11AnalyticGhz) / f11AnalyticGhz;
    expect(relErr).toBeLessThan(0.03); // within 3% of analytic 4.504 GHz
  });
});

describe('Studio NTFF far-field & templates', () => {
  it('produces an isotropic radiation pattern for a bare 2D TMz line source in free space', async () => {
    const project: StudioProject = {
      version: 1,
      name: 'Isotropic Point',
      templateId: 'custom',
      domainMm: { width: 160, height: 160 },
      snapMm: 2,
      freqMinGhz: 2.0,
      freqMaxGhz: 5.0,
      activeFreqGhz: 3.5,
      customMaterials: [],
      shapes: [],
      ports: [{ id: 'p1', name: 'P1', x: 80, y: 80, lengthMm: 0, angleDeg: 90, z0Ohm: 50, mode: 'lumped' }],
      probes: [],
    };
    const res = await analyzeStudioProject(project, { maxCells: 160, numFreqs: 41, patternFreqCount: 5 });
    const minLin = Math.min(...res.pattern.magLinear);
    expect(minLin).toBeGreaterThan(0.95); // isotropic within < 0.45 dB
    expect(res.pattern.directivityDb).toBeLessThan(0.3);
  });

  it('produces a figure-8 pattern on Dipole and forward end-fire beam on Yagi', async () => {
    const dipRes = await analyzeStudioProject(templateDipole(), { maxCells: 160, numFreqs: 61, steps: 900, patternFreqCount: 9 });
    // Along +x (0 deg) and -x (180 deg) radiation is strong; along ±y (90 / 270 deg) it is shadowed
    const p0 = dipRes.pattern.magLinear[0];
    const p90 = dipRes.pattern.magLinear[45]; // 90 deg
    const p180 = dipRes.pattern.magLinear[90]; // 180 deg
    expect(Math.min(p0, p180)).toBeGreaterThan(p90 * 1.5);

    const yagiRes = await analyzeStudioProject(templateYagi(), { maxCells: 160, numFreqs: 61, patternFreqCount: 9 });
    // Main beam points forward (+x, near 0 deg) with good front-to-back ratio
    expect(Math.abs(yagiRes.pattern.peakAngleDeg)).toBeLessThanOrEqual(20);
    expect(yagiRes.pattern.frontToBackDb).toBeGreaterThan(6);
    expect(yagiRes.pattern.directivityDb).toBeGreaterThan(2.5);
  });

  it('runs Waveguide and Filter templates cleanly and shows passband/cutoff physics', async () => {
    const wgRes = await analyzeStudioProject(templateWaveguide(), { maxCells: 160, numFreqs: 61, steps: 900, patternFreqCount: 7 });
    const idx2 = wgRes.freqsGhz.findIndex((f) => f >= 2.0);
    const idx5 = wgRes.freqsGhz.findIndex((f) => f >= 5.0);
    expect(wgRes.s11Db[idx2]).toBeGreaterThan(-2); // reflected below 3 GHz cutoff
    expect(wgRes.s11Db[idx5]).toBeLessThan(-6); // radiating above cutoff

    const fltRes = await analyzeStudioProject(templateFilter(), { maxCells: 160, numFreqs: 61, steps: 1200, patternFreqCount: 5 });
    expect(fltRes.s21Db).not.toBeNull();
    const peakS21 = Math.max(...fltRes.s21Db!);
    const minS21 = Math.min(...fltRes.s21Db!);
    expect(peakS21 - minS21).toBeGreaterThan(15); // clear filter passband vs stopband contrast
  });
});

describe('Studio codec & exports', () => {
  it('round-trips a StudioProject through deflate + base64url share links', async () => {
    const orig = templateYagi();
    const encoded = await encodeStudioProject(orig);
    expect(encoded).not.toMatch(/[+/=]/);
    const decoded = await decodeStudioProject(encoded);
    expect(decoded.name).toBe(orig.name);
    expect(decoded.shapes.length).toBe(orig.shapes.length);
    expect(decoded.ports).toEqual(orig.ports);
    expect(decoded.domainMm).toEqual(orig.domainMm);
  });

  it('exports valid Touchstone .s1p/.s2p and CSV files', async () => {
    const res1 = await analyzeStudioProject(templateDipole(), { maxCells: 128, numFreqs: 21, steps: 400, patternFreqCount: 3 });
    const s1p = exportTouchstone(res1, 'My Dipole');
    expect(s1p.filename).toBe('my-dipole.s1p');
    expect(s1p.content).toContain('# GHz S RI R 50.00');
    const csv = exportCsv(res1, 'My Dipole');
    expect(csv.filename).toBe('my-dipole-sparams.csv');
    expect(csv.content.split('\n').length).toBeGreaterThan(21);
  });
});
