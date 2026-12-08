import type { GridConfig, MaxwellBackend } from './types';
import { WebGPUUnavailableError } from './types';
import { WebGL2Backend } from './webgl2';
import { WebGPUBackend } from './webgpu';

export { WebGPUUnavailableError } from './types';

export type SolverKind = 'webgpu' | 'webgl2';

/** `?backend=webgl2` skips WebGPU. Anything else probes WebGPU and falls back. */
export function forcedBackend(): SolverKind | null {
  if (typeof location === 'undefined') return null;
  const value = new URLSearchParams(location.search).get('backend');
  if (value === 'webgl2' || value === 'webgpu') return value;
  return null;
}

/**
 * Which solver the page should size the grid for.
 * WebGPU when the adapter exists, unless the query forces WebGL2.
 */
export async function detectBackendKind(): Promise<SolverKind> {
  if (forcedBackend() === 'webgl2') return 'webgl2';
  if (typeof navigator === 'undefined' || !navigator.gpu) return 'webgl2';
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    return adapter ? 'webgpu' : 'webgl2';
  } catch {
    return 'webgl2';
  }
}

/**
 * Build the interactive backend.
 * WebGPU when it is available, WebGL2 otherwise. `?backend=webgl2` forces
 * the fallback. If both are missing, throw WebGPUUnavailableError so the
 * UI can show the existing notice.
 */
export async function createMaxwellBackend(
  canvas: HTMLCanvasElement,
  grid: GridConfig,
): Promise<MaxwellBackend> {
  if (forcedBackend() === 'webgl2') return openWebGL2(canvas, grid);
  try {
    return await WebGPUBackend.create(canvas, grid);
  } catch (err) {
    if (!isWebGPUFailure(err)) throw err;
    return openWebGL2(canvas, grid);
  }
}

function openWebGL2(canvas: HTMLCanvasElement, grid: GridConfig): MaxwellBackend {
  try {
    return WebGL2Backend.create(canvas, grid);
  } catch (err) {
    if (err instanceof WebGPUUnavailableError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new WebGPUUnavailableError(message);
  }
}

function isWebGPUFailure(err: unknown): boolean {
  if (err instanceof WebGPUUnavailableError) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /webgpu|adapter|requestDevice|GPU/i.test(message);
}
