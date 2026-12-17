# Maxwell Studio — Electromagnetic Physics & Analytic Validation

Maxwell Studio (`?mode=studio`) couples an interactive 2D CAD workspace and real-time 60 fps FDTD field renderer (`WebGPU` / `WebGL2`) with a broadband 2D $\text{TM}_z$ FDTD analyzer (`src/studio/analysis.ts`) that extracts $S_{11}(f)$, $S_{21}(f)$, input impedance $Z_{\text{in}}(f)$, VSWR, resonance frequencies, and 360° far-field radiation patterns via Near-to-Far-Field (NTFF) transformation.

All validation benchmarks below are automated in `test/studio-validation.test.ts` and executed on every `npm test` run.

---

## 1. Governing Equations & Numerical Formulation

### 2D $\text{TM}_z$ Yee FDTD with CPML

Studio solves Maxwell's curl equations in 2D $\text{TM}_z$ polarization ($\mathbf{E} = E_z \hat{z}$, $\mathbf{H} = H_x \hat{x} + H_y \hat{y}$) on a staggered Yee lattice with stretched-coordinate Convolutional Perfectly Matched Layers (CPML, reusing `buildPmlTables` and `caCb` from `src/sim/`):

$$
\mu_0 \frac{\partial H_x}{\partial t} = -\frac{\partial E_z}{\partial y}, \qquad
\mu_0 \frac{\partial H_y}{\partial t} = +\frac{\partial E_z}{\partial x}, \qquad
\varepsilon \frac{\partial E_z}{\partial t} + \sigma E_z = \frac{\partial H_y}{\partial x} - \frac{\partial H_x}{\partial y} - J_z
$$

The Courant number is fixed at $S = c\,\Delta t / \Delta x = 1/\sqrt{2} \times 0.99$ (`COURANT = 0.7`), with $\Delta x$ automatically chosen from the project domain in millimeters (`fitStudioGrid`).

### Port Formulations

1. **Resistive Thevenin Lumped Port (`mode: 'lumped'`)**
   - Excites Port 1 via a semi-implicit Thevenin source $(E_s(t), R_1)$ directly in the cell update, sampling the exact half-step voltage $V_1^{n+1/2} = \frac{1}{2}(E_z^{n+1} + E_z^n)$ synchronized with $E_s^{n+1/2}$.
   - Broadband Gaussian-modulated excitation yields:
     $$S_{11}(f) = \frac{2 V_1(f)}{E_s(f)} - 1, \qquad Z_{\text{in}}(f) = Z_0 \frac{1 + S_{11}(f)}{1 - S_{11}(f)}$$
   - For single-cell two-port networks, Port 2 is resistively terminated with $R_2 = Z_{0,2}$ and $S_{21}(f) = 2\sqrt{Z_{0,1}/Z_{0,2}}\,V_2(f)/E_s(f)$.
   - For multi-cell waveguide ports, Port 2 extracts the Kurokawa outgoing power wave $b_2^{n+1/2} = \frac{1}{2}(E_z^{n+1/2} + \eta_0 H_{\text{out}}^{n+1/2})$, which cancels the dispersive waveguide wave impedance $Z_{\text{wg}}(f)$ above cutoff and yields passive $S_{21}(f) = 2 b_2(f) / E_s(f)$.

2. **Reference-Calibrated Plane-Wave Port (`mode: 'plane'`)**
   - Used for normal-incidence reflection benchmarks (such as the Bragg mirror): a free-space reference run records $E_{\text{inc}}(t)$ at a monitor plane between the source and DUT, then the DUT run yields $S_{11}(f) = \mathcal{F}\{E_{\text{tot}} - E_{\text{inc}}\} / \mathcal{F}\{E_{\text{inc}}\}$.

3. **Windowed DFT & Near-to-Far-Field (NTFF) Transformation**
   - A raised-cosine Tukey taper over the final 35% of steps suppresses truncation sidelobes from slow cutoff/cavity modes without distorting passband amplitudes.
   - An enclosing Huygens contour just inside the CPML accumulates running DFT phasors of tangential $E_z$ and equivalent surface current $J_{sz} = \hat{n} \times \mathbf{H} \cdot \hat{z} = n_x H_y - n_y H_x$ across frequency samples, projecting them to the 360° far-field pattern:
     $$F(\phi) \propto \oint_C \left[-J_{sz}(\mathbf{r}') + (\hat{r}(\phi)\cdot\hat{n}') E_z(\mathbf{r}')\right] e^{+j k_0 \mathbf{r}'\cdot\hat{r}(\phi)}\,dl'$$
   - From $F(\phi)$, Studio computes 2D directivity $D = 10\log_{10}\!\left(\max_\phi |F|^2 \big/ \langle |F|^2 \rangle_\phi\right)$, half-power beamwidth (HPBW), peak angle, and front-to-back ratio.

---

## 2. Analytic Benchmark Results

Measured with `test/studio-validation.test.ts` (`npx vitest run test/studio-validation.test.ts`):

| Benchmark | Analytic Theory | Measured (Studio FDTD) | Relative Error | Key Verification Metrics |
| :--- | :--- | :--- | :--- | :--- |
| **1. Parallel-Plate Waveguide $\text{TM}_1$ Cutoff** ($a = 50\text{ mm}$ PEC plates) | $f_c = \dfrac{c}{2a} = \mathbf{2.998\text{ GHz}}$ | **3.003 GHz** (-6 dB $S_{21}$ crossing) | **0.15%** | Below cutoff ($2.0\text{ GHz}$): $S_{21} = -44.55\text{ dB}$, $S_{11} = -0.02\text{ dB}$. Above cutoff ($4.2\text{ GHz}$): $S_{21} = 0.00\text{ dB}$, $S_{11} = -15.21\text{ dB}$. |
| **2. Quarter-Wave Bragg Mirror Stopband** ($f_0 = 5.00\text{ GHz}$, 6 glass slabs $n_1 = 2.5$, $d_1 = 6\text{ mm}$, air $n_2 = 1.0$, $d_2 = 15\text{ mm}$) | Center $f_0 = \mathbf{5.000\text{ GHz}}$; infinite-stack stopband $\Delta f = f_0 \frac{4}{\pi}\arcsin\!\left(\frac{n_1 - n_2}{n_1 + n_2}\right) = \mathbf{2.82\text{ GHz}}$ | Center **5.055 GHz**; -3 dB band $[3.43, 6.68]\text{ GHz}$ ($\Delta f = 3.25\text{ GHz}$) | **1.10%** | Peak reflectance at $5.00\text{ GHz}$: **100.0%** ($|S_{11}| = 0.00\text{ dB}$). Clean transmission dips ($< -6\text{ dB}$) outside the stopband. |
| **3. Rectangular PEC Cavity $\text{TM}_{11}$ Resonance** ($60\text{ mm} \times 40\text{ mm}$ air-filled PEC box) | $f_{11} = \dfrac{c}{2}\sqrt{\dfrac{1}{L_x^2} + \dfrac{1}{L_y^2}} = \mathbf{4.504\text{ GHz}}$ | **4.575 GHz** (probe spectrum peak) | **1.58%** | Single sharp fundamental $\text{TM}_{11}$ resonance peak; residual +1.58% shift matches expected Yee staircase boundary quantization (~0.5 cell per wall). |
| **4. Bare Line-Source NTFF Isotropy** (point source in free space) | Exact isotropic circle: $0.00\text{ dB}$ directivity, $0.00\text{ dB}$ angular ripple | Directivity **0.06 dB**, max angular ripple **0.12 dB** ($\min|F|/\max|F| = 0.987$) | **< 1.3%** | Confirms accurate Huygens contour phase/sign conventions and CPML absorption. |

### Template Physics Sanity Checks

| Template | Observed Behavior |
| :--- | :--- |
| **Dipole** | Symmetric broadside figure-8 radiation pattern ($0^\circ$ and $180^\circ$ peaks; null ratio > 1.5× along $\pm 90^\circ$; directivity **3.45 dB**). |
| **Yagi-Uda** | Forward end-fire beam along $0^\circ$ (peak angle **$0^\circ$**, 2D directivity **7.69 dB**, front-to-back ratio **22.6 dB**, HPBW **$50^\circ$**). |
| **Coupled-Cavity Filter** | Distinct passband transmission vs out-of-band rejection (**58.5 dB** contrast between peak $S_{21} = -7.1\text{ dB}$ and stopband $-65.6\text{ dB}$). |

---

## 3. Honest Physics Scope & Limitations (2D $\text{TM}_z$ vs 3D Full-Wave)

Studio runs a genuine 2D $\text{TM}_z$ FDTD solver — it is **exact** for translationally invariant structures along $z$ and mathematically **isomorphic to 3D H-plane rectangular waveguide $\text{TE}_{10}$ circuits** (where $E_y$ maps to $E_z$ and parallel plates correspond to waveguide sidewalls).

Because it is 2D $\text{TM}_z$, users should keep these physical differences in mind compared to 3D commercial solvers (HFSS, CST, OpenEMS):

- **Infinite-$z$ extrusion**: Every shape is infinitely tall along $z$, and point sources are infinite line currents radiating cylindrical $1/\sqrt{r}$ waves rather than spherical $1/r$ waves.
- **No 3D ground-plane / microstrip height**: Structures like microstrip patches or 3D coax feeds cannot be modeled quantitatively in 2D $\text{TM}_z$; the advanced Patch template is an illustrative 2D cavity-radiator analog.
- **2D directivity vs 3D gain**: Reported directivity is azimuth-only 2D directivity ($2\pi$ integral), not 3D solid-angle ($4\pi$) gain.
- **Single-polarization & non-dispersive materials**: Only $E_z$ (TMz) polarization is simulated; materials use constant $(\varepsilon_r, \sigma)$ rather than Debye/Drude dispersive models, and PEC conductors are ideal zero-skin-depth perfect conductors.
- **Staircase meshing**: Rotated or curved boundaries are rasterized onto the Cartesian Yee grid without sub-cell conformal meshing (contributing ~1–2% resonant frequency error on typical 160–224 cell grids).
