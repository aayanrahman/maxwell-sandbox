# maxwell sandbox

![floor plan, router already on](media/hero.gif)

where does your wi-fi die? the page opens on a floor plan with a 2.4 GHz router. walls are drywall or concrete. the picture is a phosphor scope, green on black, and the heat view is a running average of |Ez|² so the dark rooms are the dead zones.

it is a 2D TMz FDTD leapfrog on a Yee grid, on your GPU. no settings wall.

live: [maxwell-sandbox-five.vercel.app](https://maxwell-sandbox-five.vercel.app/)

## floor plan

free-space wavelength at 2.4 GHz is 12.5 cm. the solver keeps 16 cells per that wavelength, so one cell is 7.8125 mm. a 1024-cell grid is an 8.0 m apartment. a 512-cell grid is 4.0 m of the same plan. outer walls and the structural wall are concrete (εr 6.5, normalized σ 0.25). partitions are drywall (εr 2.5, σ 0.02). σ is the code conductivity with ε0 = 1, picked so a wall a few centimetres thick actually eats the wave. `plan` uploads a drawing and thresholds dark pixels into whichever of those two you have selected.

the sample plan is built in. nothing to upload.

## stills

| wi-fi, dead zones | double slit |
| --- | --- |
| ![wi-fi heatmap](media/wifi-heatmap.png) | ![double slit](media/double-slit.png) |
| phased array, mid-sweep | pcb bend |
| ![phased array](media/phased-array.png) | ![pcb bend](media/pcb-bend.png) |

square clip: [media/demo-1080.mp4](media/demo-1080.mp4). wide: [media/demo-1920x1080.mp4](media/demo-1920x1080.mp4). both are silent, 10 seconds, 1080-class. frame 0 is the apartment with the router already ringing.

## controls

pointer events, so a finger does what a mouse does.

| control | what it does |
| --- | --- |
| air / metal / drywall / concrete / glass | brush. drywall and concrete carry loss. glass uses the εr slider (1–10) and is lossless. |
| router / pulse / line | sources. click to place, drag to move. router is a continuous sine. |
| plan | upload a floor drawing. dark lines become the selected wall. |
| cells / λ | frequency, in grid cells per vacuum wavelength. the wi-fi plan uses 16. |
| steer | phased array only, ±60°. |
| trace / heat | trace is the live field with a phosphor trail. heat is the running average of \|Ez\|². |
| pause, clear | clear zeros the fields. geometry stays. |
| copy link | the scene is deflated into the URL hash. |

the corner readout is frames per second and the grid. laptops get 1024². a short window with a coarse pointer gets 512².

## presets

the page opens on **wi-fi**. the others are the same solver. the pcb bend is a 2D stand-in for a microstrip: the corner radiates, it is not a stackup.

`?demo=1` is the 10-second clip. bright rings leave the router, a crosshair seals the doorway, the wave stops at that new wall, then the heat map at 4.6 s leaves the far rooms dark. any tap cancels it.

same queries on either host. production:

| scene | link |
| --- | --- |
| wi-fi floor plan | https://maxwell-sandbox-five.vercel.app/?preset=wifi |
| double slit | https://maxwell-sandbox-five.vercel.app/?preset=double-slit |
| phased array | https://maxwell-sandbox-five.vercel.app/?preset=phased-array |
| array at 40° | https://maxwell-sandbox-five.vercel.app/?preset=phased-array&steer=40 |
| pcb bend | https://maxwell-sandbox-five.vercel.app/?preset=pcb-bend |
| parabolic reflector | https://maxwell-sandbox-five.vercel.app/?preset=reflector |
| patch | https://maxwell-sandbox-five.vercel.app/?preset=patch |
| launch clip | https://maxwell-sandbox-five.vercel.app/?demo=1 |

pages, once it is serving: `https://aayanrahman.github.io/maxwell-sandbox/?preset=wifi` and the same query strings.

a copied link is the scene in the hash (`#s=…`), on whatever origin you copied it from. `demo` and `capture` are stripped so the link is the picture, not the recorder.

## how the solver works

the grid is a Yee lattice for the TMz set. one electric sample Ez at each cell, Hx and Hy on the cell edges. time is staggered too. each step advances H from the curl of E, then E from the curl of the new H. that is the leapfrog. in vacuum the update is dt times the curl. in glass, Ez is scaled by 1/εr, so the wave slows by √εr and the wavelength shrinks. inside metal, Ez is forced to zero (a perfect electric conductor). drywall and concrete are dielectrics with a conductivity term, so the wave also decays while it is inside the wall.

the time step is the Courant condition. with cell size dx and speed of light c, a 2D grid goes unstable if c·dt/dx is larger than 1/√2. this sandbox uses S = 0.5, under that limit (dt = 0.5 when c = 1 and dx = 1). the edges are a convolutional PML (Roden & Gedney, order 3, target reflection 1e-6): a graded conductivity so an outgoing wave dies instead of bouncing. the outer cell is still a metal backstop. the check is a planar pulse aimed at the boundary. the echo that comes back is under 1% of the incident amplitude (`measureReflection` in `src/sim/cpu.ts`, asserted in `npm test`).

## limits

- 2D and TMz only. no Hz, no Ex/Ey, no 3D pattern. a point source here is a line current into the screen.
- glass is a constant εr from 1 to 10, lossless, non-magnetic. drywall and concrete add a scalar conductivity. no dispersion, no μr.
- a picture of the physics, not S-parameters or impedance. do not pull a trace width out of it.
- the microstrip and the patch are 2D analogues. the bend radiation and the shadow of a metal patch are the point, not a fab stackup.
- WebGL2 is the intended fallback for phones and in-app browsers. it is not in this tree yet. the interface is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). until that lands, a browser without WebGPU gets a notice instead of a blank page.

## run

```bash
npm install
npm test
npm run dev
```

`npm run build` writes `dist/` with Vite base `/`. that is the Vercel build. `npm run preview` serves it at `http://127.0.0.1:4173/`.

pages is the same build with a different prefix:

```bash
BASE_PATH=/maxwell-sandbox/ SITE_URL=https://aayanrahman.github.io npm run build
npm run preview
# http://127.0.0.1:4173/maxwell-sandbox/
```

`BASE_PATH` defaults to `/`. a missing trailing slash is added. copy link builds the URL from `location.href` and only replaces the hash, so a link copied on Vercel stays on Vercel and a link copied on Pages stays under `/maxwell-sandbox/`.

## deploy

one repo, two hosts: [github.com/aayanrahman/maxwell-sandbox](https://github.com/aayanrahman/maxwell-sandbox).

**Vercel** (site root `/`). already linked. build command `npm run build`, output `dist`, no `BASE_PATH`, no `vercel.json`. production is [https://maxwell-sandbox-five.vercel.app/](https://maxwell-sandbox-five.vercel.app/) and auto-deploys `main`.

the card image is `public/og.png` (1200×630). `og:url`, `og:image`, and `twitter:image` are absolute and point at the host this build is served from:

- `SITE_URL` if you set it
- Vercel production: `VERCEL_PROJECT_PRODUCTION_URL`
- Vercel preview: `VERCEL_URL` (that deployment, so the image exists there)
- a plain `npm run build` with none of those set uses `https://maxwell-sandbox-five.vercel.app`

`https://maxwell-sandbox-five.vercel.app/og.png` returns 200. the HTML currently on production still points the card at the Pages copy of `og.png` until this build is on `main`.

**GitHub Pages** ([aayanrahman.github.io/maxwell-sandbox/](https://aayanrahman.github.io/maxwell-sandbox/)). `.github/workflows/pages.yml` runs on every push to `main` and on `workflow_dispatch`. it tests, builds with `BASE_PATH=/maxwell-sandbox/` and `SITE_URL=https://aayanrahman.github.io`, and deploys `dist/` with `actions/deploy-pages`.

pages will not publish until the source is switched on once: **Settings → Pages → Build and deployment → Source: GitHub Actions**. the Pages site API currently 404s for this repo, so that toggle is still required. the first run can sit queued until the `github-pages` environment exists.

`https://aayanrahman.github.io/` 301s to `http://aayanrahman.me/` because the user site has a custom domain. project pages follow that redirect, so `/maxwell-sandbox/` lands on `http://aayanrahman.me/maxwell-sandbox/` until the custom domain is removed or that host serves the path. the workflow itself publishes the project site. it does not change the user-site domain.

## what was checked

`npm test` (CPU, no GPU): Courant number 0.5. one leapfrog step matches the Yee stencil. PEC holds Ez at 0. a planar pulse moves within 2% of c. inside εr = 4 it moves within 2% of c/2. a pulse into the CPML reflects under 1%. the wi-fi plan round-trips through deflate and base64url, loss included.

the clip was re-cut brighter. it is 320², one leapfrog step per simulated 1/60 s, stepped on a virtual clock in Chrome (SwiftShader) and encoded with ffmpeg. frame 0 is a few bright rings. a crosshair then seals the doorway with metal, the wave stops there, and the heat map at 4.2 s leaves the far room dark. the square frame hides the toolbar and is zoomed slightly so the plan fills it. `?selftest=1` prints the CPU figures and a 30-step GPU-vs-CPU compare into `#selftest`. `?capture=1` is the recorder hook (`scripts/capture.mjs`).

chrome 157, swiftshader, this machine:

| check | result |
| --- | --- |
| A1 waves | pass. the page was ready in 198 ms. frame 0 of the clip already shows the router ringing. |
| A1 55 fps at 1024² | not on this GPU. the on-screen counter said 60 fps at 512², but that counts submitted frames. a waited 8-step frame at 640² took 0.34 s (24 frames in 8.1 s). default 4 steps would be about 6 completed frames/s there. 1024² was not waited. the 55 fps bar is an M-series or RTX laptop, and that machine was not here. |
| A2 boundary | pass. `?selftest=1`: incident 1.002, reflected 8.9×10⁻⁷, ratio 8.9×10⁻⁷. the probe and the window are `measureReflection` in `src/sim/cpu.ts`. |
| A3 slit, metal, glass | pass for the slit and the metal wall (`media/double-slit.png`). glass slowdown is the CPU number: 0.498 c against 0.500, 0.47% off. lossless glass is not inked in the phosphor view, so the slab is not a tinted block. |
| A4 steer | pass. at −60° the beam centroid on the right side of the screen is y = 0.27. at +60° it is y = 0.70 (down the screen). the 40° still is `media/phased-array.png`. |
| A5 share link | pass. open `?preset=phased-array&steer=40&grid=256`, read the hash, open that URL. preset, 40°, and 32 / λ match. the wi-fi plan also round-trips in `npm test`. |
| A6 no WebGPU | pass. chrome launched with `--disable-features=WebGPU`. the page shows the notice, `data-webgpu=unavailable`, detail "No WebGPU adapter is available.", no console exception. |
| A7 repo + pages | the repo side is in this change: MIT, readme, gif. the pages URL does not serve the app yet. see deploy. |
| A8 media | pass. paths under `media/`. |

the requirements doc is checked in at [docs/TRD.md](docs/TRD.md). where later direction disagrees with it (floor plan first, lossy walls, WebGL2 still to land), the code and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) follow the later direction.

## license

MIT. copyright 2026 Aayan Rahman.
