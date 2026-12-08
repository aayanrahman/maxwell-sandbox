# Maxwell Sandbox: Technical Requirements Doc
Owner: Aayan Rahman (@aayanr07, GitHub `aayanrahman`) · Build: engineer + cloud agents · Doc: Char · Dec 7, 2026
Repo: github.com/aayanrahman/maxwell-sandbox (public, MIT) · Deploy: aayanrahman.github.io/maxwell-sandbox

## 1. Summary
A browser toy that solves Maxwell's equations in real time on the GPU. You paint metal and glass, drop wave sources, and watch waves reflect, diffract and focus at 60fps. It's built to be posted on X as a one-night project: it should be shareable, look good, and show real E&M and GPU skill to hardware/AI recruiters.

## 2. Goals
- G1: Real-time 2D FDTD (TMz, Yee grid) on WebGPU compute, >=1024x1024 cells at 60fps on a recent laptop GPU (M-series Mac / RTX 30xx).
- G2: Toy-first UX. The page opens on a running scene with waves visible within 1 s. No modal or settings wall.
- G3: Paint materials with the mouse/touch: air, PEC conductor, dielectric (eps_r slider 1-10). Eraser.
- G4: Sources: point (continuous sine), Gaussian pulse, line source; frequency slider; click to place, drag to move.
- G5: Absorbing boundaries (CPML preferred; Mur 1st-order acceptable for v1) with no visible edge reflections at normal incidence.
- G6: Presets (v1 must-have): double slit, phased array with steer slider, PCB microstrip with 90-degree bend radiating.
- G7: Good-looking render: signed-field colormap (blue -/red +), magnitude glow, material overlay; toggle Ez vs |E| energy view.
- G8: Shareable scenes: the full scene state encoded (compressed) in the URL hash; a "copy link" button.
- G9: Open source: MIT license, README with hero GIF, a 1-paragraph FDTD/Courant explainer, and run/deploy steps.
- G10: Launch assets: deployed GitHub Pages URL plus a 10-second silent clip (draw slit, waves bend through, then steer the phased array) and 2-3 screenshots.

## 3. Non-goals (v1)
- 3D simulation, TE mode, or full-vector 2D.
- Dispersive/lossy materials beyond a simple conductivity term, nonlinear media, or magnetic materials.
- Quantitative accuracy for engineering use (S-parameters, impedance extraction, far-field export). It's a teaching/visual tool.
- CPU or WebGL fallback. Unsupported browsers get a clear "needs WebGPU (Chrome/Edge/Safari 18+)" notice with a link to the clip.
- Accounts, backend, saving to server, collaboration.
- Mobile-first layout (touch should work; polish is stretch).
- Any posting to X. Aayan posts himself after approving the draft.

## 4. Stretch (only after v1 passes acceptance)
Parabolic reflector and patch antenna presets; Courant number and grid-size controls; FPS/grid overlay; recording to WebM in-app; mobile polish; WebGL2 fallback.

## 5. Technical design
- Stack: Vite + TypeScript, raw WebGPU (no framework), WGSL shaders. Minimal UI in plain TS/HTML or Preact. Deploy via GitHub Actions to Pages.
- Grid: storage buffers for Ez, Hx, Hy (f32), material buffer (u8/u32: type + eps index), CPML aux buffers. Courant S = 0.5 (2D stability limit 1/sqrt(2)).
- Passes per frame (N substeps, default 2-4): updateH, updateE (with material coefficients Ca/Cb precomputed per cell), inject sources, CPML. Workgroup size 16x16.
- Render: fullscreen triangle fragment shader that samples Ez and material buffers; colormap and glow in WGSL; optional bloom-lite pass.
- Input: pointer events map to grid coords; brush stamps written via a small compute pass or queue.writeBuffer on dirty rects.
- Scene format: JSON {version, grid, shapes[], sources[], params} -> deflate (CompressionStream) -> base64url in the hash. Presets use the same format.
- Phased array: N line-up point sources with per-element phase = k*d*sin(theta); slider drives theta.

## 6. Acceptance criteria
- A1: Fresh load on Chrome (WebGPU) shows moving waves within 1 s; >=55fps sustained at 1024^2 on the reference machine (log measured FPS and GPU in README).
- A2: A pulse hitting the boundary shows less than 1% reflected amplitude by eye/measurement (document how it was checked).
- A3: Double slit shows a visible interference pattern; PEC wall fully reflects; dielectric slab visibly slows/refracts the wave.
- A4: Phased-array slider steers the beam across +/-60 degrees smoothly.
- A5: Copy link, then open in a new tab, reproduces the same scene.
- A6: Unsupported browser shows the WebGPU notice, no blank page or console crash.
- A7: Repo is public with MIT, README, GIF; the Pages URL loads.
- A8: Clip + screenshots are saved and their paths/URLs reported back.

## 7. Suggested work split for cloud agents
1. Core solver: WebGPU setup, buffers, H/E update shaders, CPML, Courant, a unit sanity check (pulse speed = c within 2%).
2. Render + UX: colormap/glow shader, toolbar, painting, sources, energy-view toggle.
3. Scenes: scene format, URL encode/decode, presets (double slit, phased array, PCB bend).
4. Ship: README + FDTD explainer, GitHub Actions Pages deploy, WebGPU notice, screenshots and clip capture.
Integrate 1 first; 2 and 3 build on its buffer interface. Keep PRs small and merge to main behind passing build.

## 8. Risks
- Build machines may lack WebGPU for capturing the clip. Fallback: Aayan records it locally; agents provide a `?demo=1` scripted sequence that plays the clip moments automatically.
- CPML complexity. Fallback: Mur boundary for v1.
- Safari WebGPU quirks: test Chrome first, Safari as best-effort.

## 9. Launch (handled by Char, needs Aayan's yes)
Draft: "E&M still feels like black magic so i built a real-time maxwell's equations sandbox in the browser. draw a wall, watch the wave bend around it." + clip + link in reply.

## 10. Wow factor and design direction (Dec 7 revision, from Aayan: "make it less AI slop, something no one else has")
Priority order for what makes this unique. W1 and W5 are v1 must-haves; W2-W4 are next in line before other stretch items.
- W1 "Where does your Wi-Fi die?": upload a floor plan image, threshold dark lines into walls (drywall/concrete eps + loss presets), drop a router source at a scaled 2.4 GHz, and show the time-averaged |E| heatmap for dead zones. This is the headline feature and the launch clip.
- W2 Type-to-diffract: typed text rasterizes into PEC slits; a plane wave passes through and the far-side pattern shows. This is the reply hook ("type your name, reply with your link").
- W3 Time reversal: a "rewind" button runs the leapfrog update backward (or records/replays fields) so scattered waves reconverge to the source. Document how it's done honestly if replay is used.
- W4 Sonify: a draggable probe whose Ez time series is pitch-shifted to audible range through WebAudio.
- W5 Visual identity, not generic AI neon: an oscilloscope phosphor aesthetic (green on near-black, persistence trails, subtle scanline/grain), monospace hand-labelled controls, no gradients, no emoji, no glassmorphism, no template UI kits. Copy is lowercase and terse, in Aayan's voice.
Launch: lead with a W1 floor-plan clip; W2 is the reply CTA; the double slit, phased array and PCB bend are follow-ups.
