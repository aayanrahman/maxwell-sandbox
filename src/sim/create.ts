import type { GridConfig, MaxwellBackend } from './types';
import { WebGPUUnavailableError } from './types';
import { WebGPUBackend } from './webgpu';

export { WebGPUUnavailableError } from './types';

/**
 * Build the interactive backend.
 *
 * WebGL2 slot: when WebGPU is missing, catch WebGPUUnavailableError and
 * `return createWebGL2Backend(canvas, grid)` implementing MaxwellBackend
 * (see docs/ARCHITECTURE.md). Do not change call sites in the UI.
 */
export async function createMaxwellBackend(
  canvas: HTMLCanvasElement,
  grid: GridConfig,
): Promise<MaxwellBackend> {
  try {
    return await WebGPUBackend.create(canvas, grid);
  } catch (err) {
    if (err instanceof WebGPUUnavailableError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (/webgpu|adapter|requestDevice|GPU/i.test(message)) {
      throw new WebGPUUnavailableError(message);
    }
    throw err;
  }
}
