# Demo Ideas & Feasibility Assessment

An engineering evaluation of candidate hero demos for **Maxwell Sandbox** — ranked by visual clarity, physics honesty in the existing 2D TMz FDTD engine (`Ez`, `Hx`, `Hy`, isotropic `εr >= 1`, `σ >= 0`, PEC, CPML), and implementation simplicity.

Design lens: **clean, minimal, high-tech**. Each demo should make its physics obvious within two seconds of landing on it, with at most 1–2 tactile controls and zero HUD clutter.

---

## Summary Matrix

| # | Demo | 2D TMz Feasibility | Engine Changes | FPS Risk | Wow Factor | Recommended Tier |
|---|---|---|---|---|---|---|
| 1 | **Phased-Array Mouse Tracking (5G / Starlink)** | Native today | None (preset + pointer steering) | None (`60 fps` @ `1024²`) | Very High | **Ship first** |
| 2 | **Faraday Cage (Mesh Gap vs Wavelength)** | Native today | None (parametric preset + 1 slider) | None (`60 fps` @ `1024²`) | High | **Ship first** |
| 3 | **Double Slit / Lens / Fiber-Optic TIR Gallery** | Native today | None (presets; curved fiber via polyline) | None (`60 fps` @ `1024²`) | High | **Ship first** |
| 4 | **Microwave Oven Cavity & Hot Spots** | Native today | Minimal (optional rotating food disk or toggle) | Low (`60 fps` @ `512²–1024²`) | High | **Ship first** |
| 5 | **Stealth Shape vs. Cow Radar Cross-Section (Polar Plot)** | Native (2D bistatic RCS) | Small (near-to-far-field ring + SVG polar overlay) | Low–Medium (1× lightweight ring readback) | Very High | **Ship second** |
| 6 | **Professor Mode (Maxwell Terms + Probes)** | Native today | Small–Medium (pause/step, point probes, curl-term callout) | Low (reads 1–3 probe cells) | High | **Ship second** |
| 7 | **Negative-Index Flat Lens (Veselago Slab)** | Needs dispersive solver | Medium–High (Drude/Lorentz ADE `Jz`/`Mz` fields in WGSL + GLSL + CPU) | Medium (+50% memory bandwidth in slab/grid) | Very High | **Phase 2 solver** |
| 8 | **Transformation-Optics Invisibility Cloak** | Needs anisotropic dispersive solver | High (full tensor `μ_xx, μ_xy, μ_yy` + `ε_zz < 1` ADE; Courant sensitive) | High (~2× bandwidth, sub-`0.5` Courant or smaller steps) | Very High | **Phase 2 solver** |

---

## Detailed Assessment

### 1. Phased-Array Beam Steering Following the Mouse (5G / Starlink)
- **Physics in 2D TMz**: Exact match. `presetPhasedArray` already packs an 8-element line array with progressive phase shifts `Δφ = k·d·sin(θ)`. Computing `θ = atan2(cursorY - arrayY, cursorX - arrayX)` (or focusing phase `φ_i = -k · |r_i - r_cursor|` for true near-field focal spot tracking) turns it into an immediate, tactile demo.
- **Minimal UI**: Click-or-hover target reticle on canvas; optional toggle between **Far-field beam** (angle steering) and **Focal spot** (converging wavefront onto a moving satellite/phone dot). No extra sliders required.
- **Engine changes**: None — only a pointer handler that calls `backend.setSources(...)` on move (already zero-allocation buffer upload).
- **Effort**: Trivial (1 small module / preset mode in `src/scene.ts` + pointer hook in `src/ui.ts`).
- **FPS risk**: None. With hoisted `waveform()` inside the hit check, 8–16 elements add negligible compute cost.
- **Wow factor**: Very high. Instant physical intuition for how Starlink dishes and 5G towers steer without moving parts; visually striking in both `Ez` wave view and `energy` persistence view.

### 2. Faraday Cage (Mesh Hole Size vs. Wavelength)
- **Physics in 2D TMz**: Exact match. A closed PEC box or circle with periodic gaps of width `g` illuminated by a plane wave (`line` source) cleanly demonstrates the waveguide cutoff threshold (`g << λ/2` blocks, `g ~ λ/2` leaks strongly, `g > λ` transmits freely).
- **Minimal UI**: One slider (`gap` or `wavelength`), plus a single clean numeric readout `g / λ = 0.18` and interior attenuation `−28 dB` (sampled at the cage center). Keep the cage geometry crisp — a clean octagon or rounded square with a single glowing interior probe dot.
- **Engine changes**: None. Re-rasterizes the PEC ring when the gap slider moves and reads a single center cell (or small disk) for the dB readout.
- **Effort**: Small (parametric preset builder + lightweight probe readout).
- **FPS risk**: None.
- **Wow factor**: High. Answers an everyday question ("why can I see through the microwave door mesh without getting cooked?") in three seconds of dragging one slider.

### 3. Double Slit / Lens / Fiber-Optic TIR Gallery
- **Physics in 2D TMz**: Exact match. Double slit (`presetDoubleSlit`) and converging lens (`presetLens`) already exist and look sharp. Adding a **curved glass fiber waveguide** (`εr = 2.25–4.0` S-bend polyline with an angled Gaussian/CW beam entering one end) immediately demonstrates **Total Internal Reflection (TIR)** — and dragging a second high-index block close to the bend demonstrates **evanescent coupling / optical tunneling**!
- **Minimal UI**: Keep each as a clean, uncluttered preset card with zero extra chrome — just the existing `Ez`/`energy` toggle and ability to drag/paint a second piece of glass near the fiber to "tap" the light out.
- **Engine changes**: None. `rasterize()` already supports smooth polylines with `radius` and `epsR`.
- **Effort**: Small (add `presetFiber` + optionally `presetPrism` / `presetWhisperingGallery` in `src/scene.ts`).
- **FPS risk**: None.
- **Wow factor**: High. Light bending smoothly around a curved S-shaped fiber and leaking out when you touch it with another glass brush stroke is effortless magic.

### 4. Microwave Oven Cavity & Hot Spots (Why the Plate Spins)
- **Physics in 2D TMz**: Exact match for a horizontal cross-section of a metal cavity (`MAT_PEC` walls) fed by a small waveguide slot on one wall at `2.45 GHz` (`λ ≈ 12.2 cm`, scaled cleanly to a ~`32 × 28 cm` cavity). Standing modes form unmistakable bright antinodes (hot spots) and dead nodes (cold spots) spaced every `λ/2 ≈ 6 cm`. Placing a lossy dielectric food disk (`εr ≈ 4–10`, `σ > 0` for food/water) inside shows real energy absorption and cavity mode shifting.
- **Minimal UI**: One toggle (`spin plate` on/off) plus `energy` (time-averaged `|E|²` thermal map) as the default view. Even simpler: show the stationary standing-wave hot spots first, then toggle `spin` to rotate the lossy disk (or show the time-averaged thermal dose accumulated on the spinning disk) so the hot rings even out!
- **Engine changes**: Minimal. Static cavity works with zero engine changes. Rotating an off-center food item only requires stamping/updating a small bounding box in `material` every few frames (already fast with contiguous `uploadDirty`).
- **Effort**: Small (static cavity + lossy plate) to Medium (accumulated thermal-dose overlay on rotating plate).
- **FPS risk**: Low. Standing modes in a closed PEC cavity converge quickly; `stepsPerFrame = 6–8` at `512²` runs at full `60 fps`.
- **Wow factor**: High. Immediately relatable ("why is the center of my burrito still frozen?") and pairs naturally with the existing 3D microwave cow demo in PR #6.

### 5. Stealth Shape vs. Cow — Radar Cross-Section (RCS) Polar Plot
- **Physics in 2D TMz**: Strong match for 2D bistatic scattering width (`σ_2D(θ)`). Illuminate a PEC target (F-117-style faceted diamond, sphere/cylinder, corner reflector, or 2D cow silhouette) with a plane wave (`line` source), and subtract the incident field (either via a precomputed/cached empty-grid reference or a Total-Field / Scattered-Field (TFSF) box) on a circular ring of ~180 sensor angles around the target to plot `10·log10(|E_scat(θ)|²)` as a live polar radar diagram!
- **Minimal UI**: Clean toggle between 3–4 targets (`faceted stealth`, `corner reflector`, `sphere`, `cow`) + one subtle translucent polar plot tucked in the corner (with a bright vector showing the backscatter `180°` spike vanishing on the faceted stealth wedge and lighting up on the corner reflector).
- **Engine changes**: Small–Medium. Adding a clean TFSF plane-wave injection boundary (10–20 lines in `update_h`/`update_e`) avoids needing two grids and gives clean scattered fields outside the box with zero incident-wave leakage. A tiny GPU/CPU ring-sample pass extracts 180 complex phasor bins (`cos(ωt)`, `sin(ωt)`).
- **Effort**: Medium (TFSF source or background subtraction + 180-angle phasor accumulator + clean SVG polar overlay).
- **FPS risk**: Low–Medium. Reading back 180 floats (720 bytes) per ~10 frames is negligible compared to full-grid readbacks.
- **Wow factor**: Very high. Turning a flat faceted wedge a few degrees and watching the backscatter spike collapse by 20–30 dB while specular lobes shoot harmlessly off to the side is unforgettable.

### 6. "Professor Mode" (Maxwell Terms + Pause/Step + Probes)
- **Physics in 2D TMz**: Exact match. Every cell directly evaluates Faraday's law (`∂H/∂t = -1/μ · ∇×E`) and Ampère-Maxwell's law (`ε·∂E/∂t + σE = ∇×H`).
- **Minimal UI**: Keep it sleek and non-textbook:
  - A compact floating equation pill (`∇×E = −μ ∂H/∂t` | `∇×H = ε ∂E/∂t + σE`) where hovering/clicking a cell or dragging a probe highlights the dominant active term (e.g., `σE` glows inside concrete, `ε ∂E/∂t` glows inside glass, `E = 0` inside PEC, `∇×H` oscillates in air).
  - Clean `step +1` / `step −1` buttons next to `pause` (leverages the already-fixed `stepBackward`!).
  - Click to drop 1–2 minimalist probe dots with a tiny live oscilloscope sparkline (`Ez(t)` vs time).
- **Engine changes**: Small. Add a `step(1)` / `stepBackward(1)` UI hook and a tiny 1–4 cell probe readback (16 bytes instead of full-grid `readEz`).
- **Effort**: Small–Medium (UI probe overlay + 16-byte GPU probe copy + clean SVG sparkline).
- **FPS risk**: Low (negligible if reading only probe pixels).
- **Wow factor**: High for students, educators, and HN/Twitter technical audiences — turns a pretty animation into a live instrument without cluttering the default view when toggled off.

### 7. Negative-Index Flat Lens (Veselago Slab, `n = −1`)
- **Physics in 2D TMz**: **Cannot be done with the current non-dispersive `εr >= 1, μr = 1` solver** — setting negative static `ε` or `μ` in FDTD is unconditionally exponentially unstable. It requires a causal dispersive model (Auxiliary Differential Equation / Drude or Lorentz polarization `Jz` for `ε(ω) = 1 - ω_p²/(ω² + iγω)` and magnetic current `Mx, My` for `μ(ω) = 1 - ω_m²/(ω² + iγω)`) tuned so `ε(ω_0) ≈ -1, μ(ω_0) ≈ -1` at the CW source frequency `ω_0`.
- **Minimal UI**: Single slab of metamaterial with a point source on the left; rays refract *backward* at the first interface, form an internal focus inside the slab, and refocus into a sharp sub-wavelength image on the right! One slider for `frequency` (showing chromatic dispersion as `n(ω)` sweeps across `-1`).
- **Engine changes**: Medium–High. Requires adding 3 auxiliary fields (`jz`, `mx`, `my`) or a dedicated dispersive shader variant (to avoid penalizing standard presets' memory bandwidth), plus matching CPU reference + unit tests for Snell's law with `n < 0`.
- **Effort**: Medium–High (new dispersive ADE compute pass in `shaders.ts`, `glshaders.ts`, `cpu.ts`, plus careful numerical stability tuning at the slab boundary).
- **FPS risk**: Medium. Using a separate dispersive pipeline keeps standard presets untouched; within the Veselago preset, 3 extra `f32` fields add ~45% bandwidth (`512²` stays `60 fps` comfortably on Apple Silicon).
- **Wow factor**: Very high. Waves visibly bending the "wrong way" and refocusing through a completely flat slab is jaw-dropping.

### 8. Transformation-Optics Invisibility Cloak (Pendry Cylindrical Cloak)
- **Physics in 2D TMz**: **Hardest demo by far.** The reduced 2D TMz cylindrical cloak (`r ∈ [a, b]`) requires radially varying **anisotropic** permeability `μ_r(r) = (r - a)/r → 0` and `μ_θ(r) = r/(r - a) → ∞` (with `ε_z = (b/(b - a))² · (r - a)/r < 1`). Because `μ_r < 1` and `ε_z < 1` require causal Drude dispersion *and* full 2×2 rotated tensor updates `(μ_xx, μ_xy, μ_yy)` on a Cartesian Yee grid (where `Hx` and `Hy` live at staggered half-cell positions, requiring 4-point spatial interpolation that easily triggers late-time FDTD instability near the inner singularity `r → a`!).
- **Minimal UI**: Plane wave hitting a metal cylinder with a single `cloak on / off` switch — watching the shadow behind the cylinder disappear and planar wavefronts re-form untouched on the far side.
- **Engine changes**: High. Needs a dedicated anisotropic dispersive FDTD kernel (tensor `μ` + Drude ADE + inner-radius regularization `a + δ` + sub-Courant timestep `S ≈ 0.3–0.4`). A pragmatic alternative for a clean visual without the full singularity risk is a **carpet cloak** (quasi-conformal isotropic `ε(x, y) >= 1` dielectric bump hiding an object against a ground mirror — works **natively** in the current isotropic solver with zero engine changes, though less iconic than the free-space ring cloak).
- **Effort**: High (dedicated anisotropic dispersive solver) — or Small if scoped as a **quasi-conformal carpet cloak** first.
- **FPS risk**: High for full cylindrical cloak (tensor + ADE + smaller Courant timestep); None for carpet cloak.
- **Wow factor**: Very high — especially with a crisp `cloak on / off` toggle.

---

## Recommended Build Sequence

1. **Immediate Zero-Engine-Risk Pack** (highest wow-to-complexity ratio):
   - **Phased-Array Mouse Tracking** (interactive beam & focal spot following pointer)
   - **Faraday Cage** (1 slider: mesh gap vs. wavelength + clean `g/λ` & dB readout)
   - **Fiber-Optic TIR S-Bend** (curved waveguide preset; drag glass near it for optical tunneling)
   - **Microwave Oven Cavity** (standing-wave hot spots + `spin plate` toggle)
2. **Instrument Pack** (small, surgical engine additions):
   - **Stealth vs. Cow Polar RCS** (TFSF plane wave + 180-angle phasor ring + minimal polar plot)
   - **Professor Mode** (pause/step ±1, clickable probes with sparkline, active Maxwell-term highlight)
3. **Phase 2 Metamaterials Solver** (separate dispersive shader pipeline so baseline FPS never regresses):
   - **Negative-Index Flat Lens** (isotropic Drude ADE)
   - **Carpet Cloak** (isotropic transformation optics) → optionally full **Cylindrical Anisotropic Cloak**
