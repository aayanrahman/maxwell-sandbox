import { base64urlDecode, base64urlEncode } from '../codec';
import type { AnalysisResult, StudioProject } from './types';

/** Encode a StudioProject into deflate + base64url for `#studio=<payload>` share links. */
export async function encodeStudioProject(project: StudioProject): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(project));
  const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(new CompressionStream('deflate'));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  return base64urlEncode(buf);
}

/** Decode a `#studio=<payload>` string back into a validated StudioProject. */
export async function decodeStudioProject(payload: string): Promise<StudioProject> {
  const bytes = base64urlDecode(payload);
  const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(new DecompressionStream('deflate'));
  const text = await new Response(stream).text();
  return parseStudioProject(JSON.parse(text));
}

export function parseStudioProject(raw: unknown): StudioProject {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid Studio project JSON');
  const o = raw as Record<string, unknown>;
  if (o.version !== 1) throw new Error('Unsupported Studio project version');
  const dom = o.domainMm as { width?: unknown; height?: unknown } | undefined;
  const width = clampNum(dom?.width, 20, 20000, 220);
  const height = clampNum(dom?.height, 20, 20000, 220);
  return {
    version: 1,
    name: typeof o.name === 'string' && o.name.trim() ? o.name.slice(0, 64) : 'Untitled Project',
    templateId: typeof o.templateId === 'string' ? o.templateId : 'custom',
    domainMm: { width, height },
    snapMm: clampNum(o.snapMm, 0.25, 200, 2),
    freqMinGhz: clampNum(o.freqMinGhz, 0.1, 100, 1.5),
    freqMaxGhz: clampNum(o.freqMaxGhz, 0.2, 120, 6.5),
    activeFreqGhz: clampNum(o.activeFreqGhz, 0.1, 120, 3.5),
    customMaterials: Array.isArray(o.customMaterials) ? (o.customMaterials as StudioProject['customMaterials']) : [],
    shapes: Array.isArray(o.shapes) ? (o.shapes as StudioProject['shapes']) : [],
    ports: Array.isArray(o.ports) ? (o.ports as StudioProject['ports']) : [],
    probes: Array.isArray(o.probes) ? (o.probes as StudioProject['probes']) : [],
    ...(typeof o.lesson === 'string' ? { lesson: o.lesson } : {}),
  };
}

/** Export S-parameters as standard Touchstone 1.0 (.s1p or .s2p) text. */
export function exportTouchstone(result: AnalysisResult, projectName: string): { filename: string; content: string } {
  const twoPort = result.s21 !== null;
  const ext = twoPort ? 's2p' : 's1p';
  const slug = projectName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'maxwell-studio';
  const lines: string[] = [
    `! Maxwell Sandbox Studio — 2D TMz FDTD S-Parameters`,
    `! Project: ${projectName}`,
    `! Grid: ${result.meta.gridWidth}x${result.meta.gridHeight}, dx = ${result.meta.dxMm.toFixed(3)} mm, steps = ${result.meta.steps}`,
    `! Note: 2D TMz simulation (infinite along z).`,
    `# GHz S RI R ${result.z0Ohm.toFixed(2)}`,
  ];

  if (twoPort && result.s21) {
    lines.push('! Freq(GHz)  Re(S11) Im(S11)  Re(S21) Im(S21)  Re(S12) Im(S12)  Re(S22) Im(S22)');
    for (let i = 0; i < result.freqsGhz.length; i++) {
      const f = result.freqsGhz[i];
      const s11 = result.s11[i];
      const s21 = result.s21[i];
      // Reciprocal symmetric assumption for S12 = S21, S22 = S11 when only Port 1 is excited
      lines.push(
        `${f.toFixed(5)}  ${s11.re.toFixed(6)} ${s11.im.toFixed(6)}  ${s21.re.toFixed(6)} ${s21.im.toFixed(6)}  ${s21.re.toFixed(6)} ${s21.im.toFixed(6)}  ${s11.re.toFixed(6)} ${s11.im.toFixed(6)}`,
      );
    }
  } else {
    lines.push('! Freq(GHz)  Re(S11)  Im(S11)');
    for (let i = 0; i < result.freqsGhz.length; i++) {
      const f = result.freqsGhz[i];
      const s11 = result.s11[i];
      lines.push(`${f.toFixed(5)}  ${s11.re.toFixed(6)}  ${s11.im.toFixed(6)}`);
    }
  }

  return { filename: `${slug}.${ext}`, content: `${lines.join('\n')}\n` };
}

/** Export S-parameters & input impedance as CSV. */
export function exportCsv(result: AnalysisResult, projectName: string): { filename: string; content: string } {
  const slug = projectName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'maxwell-studio';
  const twoPort = result.s21 !== null && result.s21Db !== null;
  const header = twoPort
    ? 'freq_ghz,s11_db,s11_re,s11_im,s21_db,s21_re,s21_im,zin_re_ohm,zin_im_ohm'
    : 'freq_ghz,s11_db,s11_re,s11_im,zin_re_ohm,zin_im_ohm';
  const rows = [header];
  for (let i = 0; i < result.freqsGhz.length; i++) {
    const f = result.freqsGhz[i].toFixed(5);
    const s11 = result.s11[i];
    const z = result.zIn[i];
    if (twoPort && result.s21 && result.s21Db) {
      const s21 = result.s21[i];
      rows.push(
        `${f},${result.s11Db[i].toFixed(3)},${s11.re.toFixed(6)},${s11.im.toFixed(6)},${result.s21Db[i].toFixed(3)},${s21.re.toFixed(6)},${s21.im.toFixed(6)},${z.re.toFixed(2)},${z.im.toFixed(2)}`,
      );
    } else {
      rows.push(
        `${f},${result.s11Db[i].toFixed(3)},${s11.re.toFixed(6)},${s11.im.toFixed(6)},${z.re.toFixed(2)},${z.im.toFixed(2)}`,
      );
    }
  }
  return { filename: `${slug}-sparams.csv`, content: `${rows.join('\n')}\n` };
}

function clampNum(v: unknown, lo: number, hi: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(lo, Math.min(hi, v));
}
