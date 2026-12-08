# Maxwell sandbox

where does your wi-fi die? The page opens on a floor plan with a 2.4 GHz router. Walls are drywall or concrete (permittivity plus a loss term). The picture is a phosphor scope: green on black, with a running average of |Ez|² so the dark rooms are the dead zones.

It is a 2D TMz FDTD leapfrog on a Yee grid, on your GPU. No settings wall.

## Floor-plan scale

Free-space wavelength at 2.4 GHz is 12.5 cm. The solver keeps 16 cells per that wavelength, so one cell is 7.8125 mm on every grid. A smaller grid is a smaller floor, not a coarser wave:

| Grid | Floor | When |
| --- | --- | --- |
| 1024² | 8.0 m | WebGPU on a laptop |
| 512² | 4.0 m | WebGPU on a phone, WebGL2 on a laptop |
| 256² | 2.0 m | WebGL2 on a phone or a weak device |

`?grid=` overrides that (multiple of 16, minimum 128). Dropping the cell count but keeping an 8 m plan would leave 2.4 GHz with too few cells to propagate, so the phone path simulates a smaller room at the same resolution. Outer walls and the structural wall are concrete (εr 6.5, normalized σ 0.25). Partitions are drywall (εr 2.5, σ 0.02). σ here is the code conductivity with ε0 = 1, chosen so a wall a few centimetres thick actually attenuates the wave. `plan` uploads a drawing and thresholds dark pixels into whichever of those two you have selected. The file input accepts an image from the camera roll.

The sample plan is built in, so the page works with nothing uploaded.

The stills below were taken in Chrome on SwiftShader (a software GPU) at 512², so the wave has only had a few seconds to travel. On a laptop GPU the same scenes fill the grid much faster.

| Double slit | Phased array, steer 40° |
| --- | --- |
| ![Double slit](docs/media/double-slit.png) | ![Phased array](docs/media/phased-array.png) |
| Microstrip bend | Parabolic reflector |
| ![Microstrip](docs/media/microstrip.png) | ![Reflector](docs/media/reflector.png) |

## Controls

The canvas is pointer-driven, so a finger works the same way a mouse does. The name box takes the keyboard, including the one on a phone.

| Control | What it does |
| --- | --- |
| **air / metal / drywall / concrete / glass** | Brush. Drywall and concrete carry loss. Glass uses the εr slider (1–10) and is lossless. |
| **router / pulse / line** | Sources. Click to place, drag to move. Router is a continuous sine. |
| **plan** | Upload a floor drawing. Dark lines become the selected wall type. |
| **cells / λ** | Frequency, in grid cells per vacuum wavelength. The wi-fi plan uses 16. |
| **steer** | Phased-array preset only. |
| **trace / heat** | Trace is the live field with a phosphor trail. Heat is the running average of \|Ez\|². |
| **pause, clear** | Clear zeros the fields. Geometry stays. |
| **rewind** | Runs the leapfrog backward. Exact in lossless air, glass, and metal. The absorbing border does not give energy back. |
| **name** | Text preset. The on-screen keyboard works. 16px type so a phone does not zoom the page. |
| **copy link** | The scene is deflated into the URL hash. |

The readout in the corner is frames per second, the grid size, and which solver is running (`webgpu` or `webgl2`). Laptops get 1024×1024 on WebGPU and 512×512 on WebGL2. A phone-sized window gets 512×512 on WebGPU and 256×256 on WebGL2. Drawing uses pointer events on the canvas, and the page does not scroll or pinch-zoom while that canvas has the gesture.

## Presets

The page opens on **wi-fi**. The others are the same solver, kept as follow-ups. The pcb bend is a 2D stand-in for a microstrip: the corner radiates, it is not a stackup.

`?demo=1` is the 10-second clip. Frame 0 is the floor plan with the router already on. At 3 seconds the view switches from the live trace to the heat map. Any tap cancels it.

Stable links:

| Scene | Link |
| --- | --- |
| Wi-fi floor plan | `?preset=wifi` |
| Double slit | `?preset=double-slit` |
| Phased array | `?preset=phased-array` |
| PCB bend | `?preset=pcb-bend` |
| Parabolic reflector | `?preset=reflector` |
| Patch | `?preset=patch` |
| Type a name | `?preset=text&t=ada` |
| Launch clip | `?demo=1` |

A copied link is the same scene in the URL hash (`#s=…`). Add `&steer=30` to open the array mid-sweep.

## Type a name

`?preset=text&t=ada` draws the letters in metal and sends a plane wave down from the top. Just under the type, the shadow is the name. Further down, the edges throw waves that interfere, and that pattern belongs to the letters you typed.

The letters are solid metal, not slits. This is a 2D grid, so a hole only survives downstream as the one-dimensional profile of its exit. A stroke aimed along the beam is a tunnel, and a tunnel narrower than half a wavelength is cut off, so the field never fills the letter. A metal letter blocks the beam. The shadow stays readable, and every edge still launches a wave.

The face is a bold stencil. A hairline stroke is much thinner than the wave, and every letter then fringes the same way. A stroke near half a wavelength keeps the shadow and still diffracts.

The typed string is part of the scene. Copy link deflates it into the hash with the letters, and opening that link fills the name box again. `t` is the same string when you want a link you can read.

![ada](docs/media/text.png)

`ada` after the wave has passed, from the CPU reference at 192². The same stencil is what `?preset=text&t=ada` loads.

## Rewind

Rewind inverts the leapfrog. It subtracts the sources at the current time, inverts the E update, then inverts the H update. In lossless air, glass, and metal that returns the wave to where it was, so a scattered field reconverges on the source.

This is the backward update. It is not a stored recording of the frames. It is exact only while the wave is still in that lossless region. The convolutional PML does not run backward: energy that entered the absorbing border stays gone. Drywall and concrete carry loss, and rewind does not promise to undo that. The button reads forward while time is running backward.

## How the solver works

The grid is a Yee lattice for the TMz set: one electric sample Ez at each cell, and two magnetic samples Hx and Hy on the cell edges. Time is staggered too. Each step first advances H from the spatial curl of E, then advances E from the curl of the new H. That is the leapfrog. In vacuum the update is just “add dt times the curl”; in glass, Ez is scaled by 1/εr, so the wave slows down by √εr and the wavelength shrinks. Inside metal, Ez is forced to zero, which is a perfect electric conductor.

The time step is fixed by the Courant condition. With cell size dx and speed of light c, a 2D grid goes unstable if c·dt/dx is larger than 1/√2. This sandbox uses S = 0.5, which is comfortably under that limit (dt = 0.5 in units where c = 1 and dx = 1). The edges of the domain are a convolutional PML: a few dozen cells where the conductivity is graded so an outgoing wave decays instead of bouncing off the wall. The outer cell is still a metal backstop, but the wave should be gone before it gets there. The check is a planar pulse aimed at the boundary; the echo that returns is under 1% of the incident amplitude (see the tests).

## Limits of this model

- It is **2D and TMz only**. There is no Hz, no Ex/Ey, and no 3D radiation pattern. A point source here is an infinite line current into the screen.
- Materials are non-magnetic. εr is a constant between 1 and 10. Drywall and concrete add a conductivity term; there is no dispersion and no μr.
- It is a picture of the physics, not a tool for S-parameters or impedance. Do not extract a trace width from it.
- The microstrip and patch presets are 2D analogues. They are there so the bend radiation and the shadow of a metal patch are obvious, not so the numbers match a fab stackup.
- WebGL2 is the fallback when WebGPU is missing (phones, and in-app browsers such as the one inside X). It runs the same leapfrog, including loss and CPML, on ping-pong float textures. `?backend=webgl2` forces it. If neither WebGPU nor WebGL2 can start, the page shows the WebGPU notice instead of a blank screen.

## Run

```bash
npm install
npm test
npm run dev
```

`npm run build` writes `dist/` with Vite `base` `/`. That is the Vercel build, and it is what `npm run preview` serves at `http://127.0.0.1:4173/`.

GitHub Pages is the same build with a different asset prefix:

```bash
BASE_PATH=/maxwell-sandbox/ npm run build
npm run preview
# http://127.0.0.1:4173/maxwell-sandbox/
```

`BASE_PATH` defaults to `/`. A missing trailing slash is added. Copy link builds the URL from `location.href` (origin, path, and query of the page you are on) and only replaces the hash, so a link copied on Vercel stays on Vercel and a link copied on Pages stays under `/maxwell-sandbox/`.

## Deploy

Two hosts, one repo: [github.com/aayanrahman/maxwell-sandbox](https://github.com/aayanrahman/maxwell-sandbox).

**Vercel** (site root `/`). Connect the GitHub repo. The project is a static Vite app: build command `npm run build`, output `dist`, no `BASE_PATH`. Set `SITE_URL` to the production origin so the share-card image is absolute (for example `https://maxwell-sandbox.vercel.app`). Without it, the card points at the Pages copy of `og.png`. Pushes to `main` deploy on their own.

The launch card is `public/og.png` (1200×630). Open Graph and Twitter `summary_large_image` tags are in `index.html`. The image URL is filled in at build time from `SITE_URL` plus the Vite base.

**GitHub Pages** ([aayanrahman.github.io/maxwell-sandbox/](https://aayanrahman.github.io/maxwell-sandbox/)). `.github/workflows/pages.yml` tests, builds with `BASE_PATH=/maxwell-sandbox/`, and deploys `dist/`. In the repo settings, set Pages to **GitHub Actions**.

## Development notes

- `?selftest=1` runs the pulse-speed check, the CPML reflection check, a 30-step WebGPU comparison, and a 30-step WebGL2 comparison (PEC, glass, and a lossy slab) against `src/sim/cpu.ts`. The page prints the numbers in `#selftest`.
- `?backend=webgl2` forces the fallback. `?grid=256` forces a smaller grid. `?steps=8` runs more leapfrog steps per frame.
- The technical requirements doc is checked in verbatim at [docs/TRD.md](docs/TRD.md). Where later direction disagrees with it (WebGL2 and touch are in scope; εr is 1–10), the code and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) follow the later direction.

## What was checked

`npm test` (CPU reference, no GPU):

- Courant number is 0.5, under `1/√2`.
- One leapfrog step of a single Ez sample matches the Yee stencil. PEC holds Ez at 0.
- A planar baseband pulse moves at `0.999 c` (0.07% off).
- Inside εr = 4 the same pulse moves at `0.498 c` against `c/2 = 0.5` (0.47% off).
- A pulse hitting the CPML at normal incidence comes back at `8.9×10⁻⁷` of the incident amplitude. The probe and the time window are in `measureReflection` in `src/sim/cpu.ts`.

Chrome 157 with WebGPU via SwiftShader (`google swiftshader`, a software Vulkan driver, not a discrete GPU):

- `?selftest=1` ran 30 leapfrog steps on a 96×48 grid with a PEC block, a dielectric block, and a sine source. GPU Ez matched the CPU reference to a relative error of `4.7×10⁻⁴`.
- At 1024² with the default 4 steps per frame the page reported about **4 fps**. At 512² the double-slit scene reported about **11 fps**. The 55 fps target on an M-series or RTX laptop was not measured here.
- The four stills above are from that same Chrome. The double slit is just starting to diffract, the array is steered to 40°, the microstrip trace is guiding, and the parabola is lighting up from the focus. None of them were given long enough for a full steady state, because SwiftShader only advances the wave a few dozen cells per second at these sizes.
- A 10-second screen recording was not captured. `?demo=1` plays that sequence (solid wall, slits drawn open, then the array steering from −60° to +60°) for whoever records it.
- The WebGPU-missing notice is implemented in `showWebGPUNotice`. With WebGL also disabled, headless Chrome showed that notice and did not draw a blank page.

Chrome 157 headless, WebGPU disabled, WebGL2 via SwiftShader (`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)`). This is a software GPU, not a phone and not a discrete GPU.

- `?selftest=1` ran 30 leapfrog steps on a 96×48 grid with PEC, lossless dielectric, a concrete slab (εr 6.5, σ 0.25), and a sine source. The WebGL2 RGBA32F field matched the CPU reference to a relative error of `4.5×10⁻⁴`.
- Auto-pick: with WebGPU turned on, the same Chrome selected WebGPU at 1024². `?backend=webgl2` selected WebGL2 at 512² instead.
- At 512² (desktop window) with the default 4 steps per frame the page reported about **4–7 fps**. At 256² (390×844) the wi-fi scene reported about **18 fps**. A real phone GPU was not available here; SwiftShader is much slower than one, so these numbers are a floor, not the expected phone rate.
- Not tested on a physical iPhone, Android phone, or the X in-app browser. The mobile layout was checked by emulation at 390×844: the toolbar fits, the plan control is a real image file input (`accept="image/*"`, no `capture`, so the camera roll is the picker), and copy link wrote the hash. Clipboard write succeeded in this Chrome once clipboard permission was granted; the execCommand fallback was not observed to succeed in headless Chrome. Pinch-zoom and a real camera-roll pick were not exercised on device.

## License

MIT. Copyright 2026 Aayan Rahman.
