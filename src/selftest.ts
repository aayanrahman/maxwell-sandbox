import { measureDielectricSpeed, measurePulseSpeed, measureReflection, CpuSim } from './sim/cpu';
import { omegaFromCellsPerLambda, packMaterial, MAT_DIELECTRIC, MAT_PEC, CONCRETE } from './sim/constants';
import { paintRect } from './sim/paint';
import { WebGL2Backend } from './sim/webgl2';
import { WebGPUBackend } from './sim/webgpu';
import type { SourceSpec } from './sim/types';

/**
 * Headless-friendly check. Prints one JSON line and stamps data-selftest on <body>.
 * Compares 30 leapfrog steps of the GPU against the CPU reference, and reports
 * the planar pulse speed (must be within 2% of c).
 */
export async function runSelfTest(canvas: HTMLCanvasElement): Promise<void> {
  const lines: string[] = [];
  const speed = measurePulseSpeed();
  const reflection = measureReflection();
  const dielectric = measureDielectricSpeed(4);
  lines.push(
    `speed=${speed.speed.toFixed(4)} err=${(speed.error * 100).toFixed(2)}% x ${speed.x1.toFixed(1)}→${speed.x2.toFixed(1)}`,
  );
  lines.push(
    `reflect=${(reflection.ratio * 100).toFixed(3)}% incident=${reflection.incident.toExponential(3)} reflected=${reflection.reflected.toExponential(3)}`,
  );
  lines.push(
    `dielectric=${dielectric.speed.toFixed(4)} (c/2=${(0.5).toFixed(3)}) err=${(dielectric.error * 100).toFixed(2)}%`,
  );

  const w = 96;
  const h = 48;
  const pml = 8;
  const cpu = new CpuSim(w, h, { pml });
  paintRect(cpu.material, w, h, 60, 8, 8, 32, packMaterial(MAT_PEC));
  paintRect(cpu.material, w, h, 30, 16, 14, 16, packMaterial(MAT_DIELECTRIC, 4));
  const source: SourceSpec = {
    id: 1,
    kind: 0,
    x: 18,
    y: 24,
    x2: 18,
    y2: 24,
    amplitude: 0.4,
    omega: omegaFromCellsPerLambda(20),
    phase: 0.4,
    t0: 0,
    tau: 8,
  };
  cpu.sources = [source];

  let gpuNote = 'gpu=skipped';
  try {
    const gpu = await WebGPUBackend.create(canvas, { width: w, height: h, pml });
    gpu.setMaterials(cpu.material);
    gpu.setSources([source]);
    cpu.step(30);
    gpu.step(30);
    const ez = await gpu.readEz();
    let maxAbs = 0;
    let maxErr = 0;
    for (let i = 0; i < cpu.ez.length; i++) {
      maxAbs = Math.max(maxAbs, Math.abs(cpu.ez[i]));
      maxErr = Math.max(maxErr, Math.abs(cpu.ez[i] - ez[i]));
    }
    const rel = maxErr / Math.max(maxAbs, 1e-8);
    gpuNote = `gpu rel=${rel.toExponential(3)} maxErr=${maxErr.toExponential(3)} max=${maxAbs.toExponential(3)}`;
    gpu.dispose();
    if (rel > 2e-3) gpuNote += ' FAIL';
  } catch (err) {
    gpuNote = `gpu=unavailable ${err instanceof Error ? err.message.split('\n')[0] : err}`;
  }
  lines.push(gpuNote);

  const webglNote = await compareWebGL2(w, h, pml, cpu.material, [source]);
  lines.push(webglNote);

  const okSpeed = speed.error < 0.02;
  const okReflect = reflection.ratio < 0.01;
  const text = lines.join('\n');
  const pre = document.createElement('pre');
  pre.id = 'selftest';
  pre.textContent = text;
  document.body.append(pre);
  const webglFail = webglNote.includes('FAIL');
  document.body.dataset.selftest = okSpeed && okReflect && !webglFail ? 'pass' : 'fail';
  document.body.dataset.speedError = speed.error.toFixed(5);
  document.body.dataset.reflect = reflection.ratio.toFixed(5);
  document.body.dataset.webgl = webglNote.startsWith('webgl=unavailable')
    ? 'unavailable'
    : webglFail
      ? 'fail'
      : 'pass';
  console.log(text);
}

/**
 * A few leapfrog steps of the WebGL2 backend against the same CPU fields.
 * 32-bit targets should land near 2e-3 relative. Half-float is the phone
 * path and is allowed a few percent.
 */
async function compareWebGL2(
  w: number,
  h: number,
  pml: number,
  material: Uint32Array,
  sources: SourceSpec[],
): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = 8;
  canvas.height = 8;
  let gl: WebGL2Backend | null = null;
  try {
    const cpu = new CpuSim(w, h, { pml });
    cpu.material.set(material);
    // A lossy slab on top of the shared pattern, so Ca/Cb conductivity is in the compare.
    paintRect(cpu.material, w, h, 22, 18, 12, 14, packMaterial(MAT_DIELECTRIC, CONCRETE.epsR, CONCRETE.sigma));
    cpu.sources = sources;
    gl = WebGL2Backend.create(canvas, { width: w, height: h, pml });
    gl.setMaterials(cpu.material);
    gl.setSources(sources);
    const steps = 30;
    cpu.step(steps);
    gl.step(steps);
    const ez = await gl.readEz();
    const rel = relativeError(cpu.ez, ez);
    const limit = gl.floatFormat === 'rgba16f' ? 0.05 : 2e-3;
    let note = `webgl ${gl.floatFormat} rel=${rel.rel.toExponential(3)} maxErr=${rel.maxErr.toExponential(3)} max=${rel.maxAbs.toExponential(3)} gpu=${gl.deviceName}`;
    if (!(rel.maxAbs > 0) || rel.rel > limit) note += ' FAIL';
    document.body.dataset.webglRel = rel.rel.toExponential(3);
    document.body.dataset.floatFormat = gl.floatFormat;
    return note;
  } catch (err) {
    return `webgl=unavailable ${err instanceof Error ? err.message.split('\n')[0] : err}`;
  } finally {
    gl?.dispose();
    canvas.remove();
  }
}

function relativeError(cpu: Float32Array, gpu: Float32Array): { rel: number; maxErr: number; maxAbs: number } {
  let maxAbs = 0;
  let maxErr = 0;
  const n = Math.min(cpu.length, gpu.length);
  for (let i = 0; i < n; i++) {
    maxAbs = Math.max(maxAbs, Math.abs(cpu[i]));
    maxErr = Math.max(maxErr, Math.abs(cpu[i] - gpu[i]));
  }
  return { rel: maxErr / Math.max(maxAbs, 1e-8), maxErr, maxAbs };
}
