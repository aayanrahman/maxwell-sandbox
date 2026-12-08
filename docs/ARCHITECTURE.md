# Architecture

This is the contract for the Maxwell sandbox. The interactive page, the CPU reference, the WebGPU backend, and the WebGL2 backend follow it. The UI talks only to `MaxwellBackend`. Touch, the narrow toolbar, and copy-link live in `src/ui.ts`.

Owner override after the TRD: WebGL2 and touch are in v1. `createMaxwellBackend` picks WebGPU when the adapter exists, otherwise WebGL2. `?backend=webgl2` forces the fallback. If neither context exists, the page shows the WebGPU notice.

## Units

| Symbol | Value | Meaning |
| --- | --- | --- |
| `c` | 1 | speed of light, in cells per unit time |
| `dx = dy` | 1 | cell size |
| `μ` | 1 | non-magnetic |
| `ε0` | 1 | vacuum permittivity |
| `S` | **0.5** | Courant number `c dt / dx` |
| `dt` | 0.5 | `S * dx / c` |

The 2D stability limit is `S ≤ 1/sqrt(2) ≈ 0.707`. Do not raise `S` past 0.5 without a comment in both `src/sim/constants.ts` and the CPU reference. Vacuum wavelength in cells is the frequency slider (`cellsPerLambda`). Angular frequency is `ω = 2π / cellsPerLambda`.

Coordinates are **Ez sample indices**. Cell `(i, j)` sits at `(i, j)`. Pointer events map with

```ts
x = (clientX - rect.left) / rect.width * width - 0.5
y = (clientY - rect.top) / rect.height * height - 0.5
```

so a click in the middle of a cell lands on that cell's integer coordinate. Row 0 is the top of the screen. All input is Pointer Events (`pointerdown` / `move` / `up`), including touch. `touch-action: none` is set on the canvas.

## Fields (TMz Yee grid)

Leapfrog, one step:

1. **H update** from `Ez^n`, including CPML auxiliaries. `Hx` lives at `(i, j+½)` and is stored at index `(i, j)`. `Hy` lives at `(i+½, j)` and is stored at `(i, j)`.
2. **E update** from `H^{n+½}` with per-cell `Ca`, `Cb`, then **inject sources**, then force the outer frame of `Ez` to 0 (PEC wall behind the PML).
3. Advance time by `dt`. Sources are evaluated at the new time (the time of the `Ez` just written).

```
Hx ← Hx − (dt/μ) ( ∂Ez/∂y / κy + ψHx )
Hy ← Hy + (dt/μ) ( ∂Ez/∂x / κx + ψHy )
Ez ← Ca Ez + Cb [ (∂Hy/∂x)/κx + ψEzx − ((∂Hx/∂y)/κy + ψEzy) ]
```

Differences are over one cell (`dx = 1`), so `∂Ez/∂x` at `Hy(i)` is `Ez[i+1] − Ez[i]`. `Ca = 1`, `Cb = dt / εr` in lossless media. PEC (`kind == 1`) forces `Ca = Cb = 0` and skips injection, so `Ez` stays 0. The outer frame is cleared after injection.

Indexing is row-major: `index = y * width + x`.

## Material word (u32, one per cell)

| Bits | Contents |
| --- | --- |
| 0–7 | kind: `0` air, `1` PEC, `2` dielectric |
| 8–23 | `round(εr * 1000)`, dielectric only. Slider range is 1–10. |
| 24–31 | `round(σ * 200)`. Normalized conductivity, ε0 = 1. 0 is lossless. Drywall is 0.02, concrete is 0.25. |

`packMaterial` / `unpackMaterial` / `caCb` in `src/sim/constants.ts` are the only writers of this layout. Air and anything that is not dielectric behave as `εr = 1`.

## Buffers

All field buffers are length `width * height`, row-major, tightly packed.

| Name | Format | Notes |
| --- | --- | --- |
| `ez`, `hx`, `hy` | f32 | Yee components above |
| `psiH` | vec2 f32 | `.x` is `ψ` on `∂Ez/∂x` (Hy update). `.y` is `ψ` on `∂Ez/∂y` (Hx update). |
| `psiE` | vec2 f32 | `.x` is `ψ` on `∂Hy/∂x`. `.y` is `ψ` on `∂Hx/∂y`. |
| `material` | u32 | word above |
| `sources` | 48-byte records, max 32 | see below |
| `params` | 48 bytes | see below |
| `pml` | f32 table | see below |

`params` (host writes it with a `DataView` / interleaved `Uint32Array` + `Float32Array`, little-endian, 4-byte packing):

| Offset (u32 index) | Type | Field |
| --- | --- | --- |
| 0 | u32 | width |
| 1 | u32 | height |
| 2 | u32 | `pmlYOffset` (= width). Y coefficients start here, in groups of 6 floats. |
| 3 | u32 | nSources |
| 4 | f32 | dt |
| 5 | f32 | db = dt/μ |
| 6 | f32 | time (inject timestamp for this E update) |
| 7 | f32 | display gain |
| 8 | u32 | view mode: 0 = signed Ez, 1 = energy `Ez²` |
| 9 | u32 | show materials (1 / 0) |

Source record, 48 bytes, little-endian:

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u32 | kind: 0 sine point, 1 gaussian point, 2 sine line |
| 4 | f32 | amplitude |
| 8 | f32 | omega (0 + kind 1 = baseband gaussian) |
| 12 | f32 | phase (radians) |
| 16, 20 | f32 | x, y |
| 24, 28 | f32 | x2, y2 (line end; ignored otherwise) |
| 32 | f32 | t0 (gaussian peak time) |
| 36 | f32 | tau |

Point and gaussian sources hit exactly one cell: `i = round(x)`, `j = round(y)`, with round implemented as `floor(v + 0.5)` (coordinates are non-negative). A line hits every cell whose integer coordinate is within `LINE_HIT` (0.71) of the segment. Sources do not write PEC or the outer frame.

Workgroup size is **16×16**. Dispatch `ceil(width/16)` by `ceil(height/16)`. Grids used by the app are multiples of 16.

There is no ping-pong. H and E are different buffers, and each dispatch writes only the cell it owns. A WebGL2 backend **does** need ping-pong, because a fragment shader cannot read and write the same texture. See below.

## CPML

Convolutional PML (Roden & Gedney), polynomial order `m = 3`, `κ_max = 8`, `α_max = 0.02`, target normal-incidence amplitude reflection `R0 = 1e-6`.

```
σ_max = −ln(R0) * (m + 1) / (2 * thickness)
σ = σ_max (dist/thickness)^m
κ = 1 + (κ_max − 1) (dist/thickness)^m
α = α_max (1 − dist/thickness)^m
b = exp(−(σ/κ + α) dt)
a = σ (b − 1) / (κ (σ + κ α))     // ≤ 0
```

`dist` is the distance in cells from the inner face of the PML toward the outer wall (`pmlDistance` in `src/sim/pml.ts`). Node coefficients are sampled at integer coordinates (Ez). Face coefficients are sampled at `i + 0.5` (the H faces).

Table layout, 6 floats per index, X axis first (`width` entries) then Y (`height` entries):

```
[a_node, b_node, invK_node, a_face, b_face, invK_face]
```

Update the auxiliary with the raw difference `dF` (already `dx = 1`):

```
ψ ← b ψ + a dF
dF_corrected = dF * invK + ψ
```

Outside the PML this is `a = 0`, `b = 1`, `invK = 1`, so `ψ` stays 0. The CPU reference (`src/sim/cpu.ts`) and the WGSL (`src/sim/shaders.ts`) must stay in lockstep. `test/physics.test.ts` checks the interior stencil, pulse speed, dielectric slowdown, and CPML reflection.

Default thickness is 24 cells on a 512 or 1024 grid (`pmlFor`).

## Backend interface

`src/sim/types.ts` defines `MaxwellBackend`. The UI only calls this:

```ts
interface MaxwellBackend {
  readonly kind: 'webgpu' | 'webgl2';
  readonly width: number;
  readonly height: number;
  readonly dx: number;
  readonly dt: number;
  readonly courant: number;
  time: number;
  setMaterials(words: Uint32Array): void;
  stampDisk(cx, cy, radius, word): void;
  stampRect(x, y, w, h, word): void;
  setSources(sources: readonly SourceSpec[]): void;
  step(n: number): void;      // n leapfrog steps; default 4 per frame
  stepBackward?(n: number): void; // optional. WebGPU inverts the leapfrog. Exact only in lossless cells, outside the CPML.
  resetFields(): void;
  render(view: RenderView): void;
  readEz(): Promise<Float32Array>;
  dispose(): void;
}
```

`RenderView` is `{ mode: 'ez' | 'energy', gain, showMaterials }`.

`createMaxwellBackend(canvas, grid)` in `src/sim/create.ts` is the integration point:

```ts
if (forcedBackend() === 'webgl2') return WebGL2Backend.create(canvas, grid);
try {
  return await WebGPUBackend.create(canvas, grid);
} catch (err) {
  if (isWebGPUFailure(err)) return WebGL2Backend.create(canvas, grid);
  throw err;
}
```

### WebGL2 mapping

- One `R32F` or `RGBA16F` texture per field, **two copies** (read and write) because the fragment shader samples one and renders to the other. Swap after each H pass and each E pass.
- `psiH` and `psiE` are the same: ping-pong float textures, two channels.
- Material can be an `R32UI` texture if the implementation supports integer sampling, or an `RGBA8` texture with kind in R and `εr * 10` in G. Unpack to the same `Ca`, `Cb` as `caCb`.
- Sources: a uniform array of the 48-byte record, or a small data texture. Keep the same waveforms (`src/sim/cpu.ts` `waveform`).
- Render: a fullscreen triangle sampling the Ez texture (and the material texture) with the same colormap as `renderShader` in `src/sim/shaders.ts`. Blue is negative Ez, red is positive, magnitude adds a glow. PEC is silver with an edge highlight. Dielectric is tinted cyan in proportion to `(εr − 1) / 9`. Energy view maps `Ez²`.
- Grid: `chooseGridSize` / `resolveGridSize` in `src/scene.ts`. WebGPU is 1024², or 512² on a phone or a weak device. WebGL2 is 512², or 256² on a phone or a weak device. `?grid=` overrides both. The wi-fi scale stays 16 cells = 12.5 cm, so those grids are 8.0 m, 4.0 m, and 2.0 m floors (`planMetres`). A smaller grid is a smaller room, not fewer cells per wavelength.
- `readEz` can `readPixels` into a float buffer. The self-test compares it to `CpuSim`.

Do not silently change the stencil. If a GLSL limit forces a simplification (for example no CPML auxiliaries), fall back to the same first-order Mur boundary on all four sides and say so in the README. The CPU reference is the numerical spec.

## Scene format

`Scene` in `src/scene.ts`:

```json
{
  "version": 1,
  "grid": { "width": 1024, "height": 1024 },
  "shapes": [
    { "kind": "rect", "material": "pec", "x": 0, "y": 0, "w": 10, "h": 20 },
    { "kind": "disk", "material": "dielectric", "epsR": 4, "x": 0, "y": 0, "r": 8 },
    { "kind": "polyline", "material": "pec", "radius": 3, "points": [[0, 0], [1, 2]], "x": 0, "y": 0 }
  ],
  "sources": [
    { "kind": "sine", "x": 10, "y": 20, "amplitude": 0.5, "phase": 0, "array": true },
    { "kind": "gaussian", "x": 10, "y": 20, "t0": 40, "tau": 12 },
    { "kind": "line", "x": 10, "y": 0, "x2": 10, "y2": 100, "amplitude": 0.05 }
  ],
  "params": {
    "cellsPerLambda": 32,
    "epsR": 4,
    "stepsPerFrame": 4,
    "view": "ez",
    "steerDeg": 0,
    "preset": "double-slit",
    "simTime": 0,
    "gain": 1.35,
    "text": "ada"
  }
}
```

Shapes rasterize in order; later shapes overwrite. `rasterize` produces the material buffer. Painting appends a `polyline` and also `stampDisk`s so the GPU updates without a full re-upload.

URL: JSON → `CompressionStream('deflate')` (zlib wrapper) → base64url, stored as `#s=<payload>`. `encodeScene` / `decodeScene` in `src/codec.ts`. On load, `normalizeTiming` restarts the clock at 0 and keeps a gaussian that was still in the future. Copy link and the address bar are built from `location.href` (`shareHref` in `src/ui.ts`): same origin, path, and query the page was opened with, hash replaced. Nothing in the app hardcodes `/` or `/maxwell-sandbox/`.

Deploy base: `BASE_PATH` in `vite.config.ts`, default `/` (Vercel and `npm run build`). The Pages workflow sets `BASE_PATH=/maxwell-sandbox/` so asset URLs in `index.html` are prefixed. Output is always `dist/`.

Phased-array elements have `array: true`. Their phase is **not** stored as the source of truth; `sourcesFromScene` sets `phase = -k (y − y0) sin θ` with `k = 2π / cellsPerLambda` and `θ = steerDeg`. Positive θ steers toward +y, which is downward on screen. The slider range is ±60°.

Presets (`presetById`): `wifi`, `text`, `double-slit`, `phased-array`, `microstrip`, `reflector`, `patch`. They are functions of the grid size, in cell coordinates, and they stay out of the outer PML.

`params.text` is the name for the `text` preset. The shapes are the PEC stencil. Copy link stores both, so the hash reproduces the letters and the string in the input. `?preset=text&t=` builds the same scene when there is no `#s=` hash.

## Query string

| Param | Effect |
| --- | --- |
| `?demo=1` | Floor-plan clip. Bright rings, a crosshair seals the doorway, heat map at 4.2 s. One leapfrog step per 1/60 s so the wavefront is visible. Cancelled by any pointer press. |
| `?capture=1` | No animation frame loop. `window.__maxwell.tick()` advances one simulated 1/60 s. Used to record `media/`. |
| `?preset=` | One of the preset ids, if there is no `#s=` hash. `text` is the type-to-diffract scene. |
| `?preset=text&t=` | Name drawn as metal letters. `t` is a–z, digits, space, hyphen. The hash wins when both are present. |
| `?grid=` | Override the grid (rounded to a multiple of 16, minimum 128). |
| `?view=energy` | Open in the \|E\| view. |
| `?steer=` | Initial steer angle. |
| `?steps=` | Leapfrog steps per frame (1–16). |
| `?backend=webgl2` | Force the WebGL2 solver even when WebGPU exists. |
| `?selftest=1` | CPU speed / reflection / dielectric numbers, plus a 30-step WebGPU-vs-CPU compare and a 30-step WebGL2-vs-CPU compare (lossy slab included). Result text is in `#selftest` and `document.body.dataset.selftest`. |

## Render

`renderShader` draws one oversized triangle. It reads `ez`, the running average of `Ez²`, and `material`. The heat view is that average in dB, stretched between a low and a high percentile, through inferno or turbo. Signed Ez uses a diverging map and saturates at a high percentile of `|Ez|`. Walls replace the field with a flat colour per material kind (1 metal, 3 drywall, 4 concrete, 5 glass, 6 wood). Kinds 3–6 are dielectrics: `caCb` reads εr and σ the same way it does for kind 2. The WebGL2 path samples the same fields as textures (`src/sim/glshaders.ts`) and uses the same maps.

## Files

| Path | Role |
| --- | --- |
| `src/sim/constants.ts` | Units, material packing, array phase |
| `src/sim/pml.ts` | CPML coefficients and the table |
| `src/sim/cpu.ts` | Reference leapfrog and the speed / reflection checks |
| `src/sim/shaders.ts` | WGSL |
| `src/sim/webgpu.ts` | WebGPU backend |
| `src/sim/webgl2.ts` | WebGL2 backend. Ping-pong float textures, same stencil. |
| `src/sim/glshaders.ts` | GLSL ES 3.00 for that backend |
| `src/sim/create.ts` | Factory. WebGPU, then WebGL2. |
| `src/sim/types.ts` | `MaxwellBackend`, `SourceSpec`, `RenderView` |
| `src/sim/paint.ts` | Disk / rect / polyline raster, shared by presets and brushes |
| `src/scene.ts` | Scene type, presets, grid choice |
| `src/codec.ts` | Hash codec |
| `src/ui.ts` | Toolbar, pointer input, frame loop |
| `src/demo.ts` | `?demo=1` |
| `test/physics.test.ts` | Stencil, speed, reflection, codec |
| `test/grid.test.ts` | Floor-plan metres and the WebGL2 / phone grid steps |

`src/sim/cpu.ts` accepts `{ periodicY: true }` for the planar tests only. The GPU and the interactive solver are **not** periodic: both axes are CPML, and the outer Ez frame is a PEC wall.
