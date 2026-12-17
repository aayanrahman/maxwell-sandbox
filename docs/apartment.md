# Apartment plan

The wi-fi view is a floor plan in metres, a router, and optional phone readings. y points down, the same way as the screen. The origin can sit anywhere; the grid is fitted around the walls.

Two ways in:

1. **Photo.** Upload a picture of a plan. It is drawn over the field, translucent. Click two points, then type the real distance in metres. That scale is metres per pixel. The solver then picks metres per cell so the picture fits the grid at about 16 cells per vacuum wavelength (never below 10). Trace walls as segments. Endpoints snap together, and a stroke near 0, 45, or 90 degrees locks to that angle. Each segment is one material.
2. **JSON.** Load a file, or open `public/plans/example.json`. The same buttons save one back out.

The photo itself is not stored in the share link. The walls, router, and readings are, when the compressed hash stays under about 7 000 characters. Past that, copy link downloads the JSON instead.

## Schema

`version` is 1. `frequency_ghz` is `2.4` or `5`. `router` is `[x, y]` in metres (an `{x, y}` object is also accepted). `walls` is a list of

```
[x1, y1, x2, y2, material, thickness_m]
```

The segment is the centreline. Thickness is the full width, in metres. `material` is one of `drywall`, `concrete`, `glass`, `wood`, `metal`. `measurements` is optional:

```
[x, y, rssi_dbm]
```

```json
{
  "version": 1,
  "frequency_ghz": 2.4,
  "router": [2.6, 2.4],
  "walls": [
    [0, 0, 9.4, 0, "concrete", 0.2],
    [1.0, 0, 3.4, 0, "glass", 0.012]
  ],
  "measurements": [
    [2.2, 1.6, -40]
  ]
}
```

Tracing from a photo uses a default thickness: concrete 0.20 m, drywall 0.10 m, wood 0.045 m, glass 0.012 m, metal 0.60 m (a fridge-sized block). Edit the JSON if you need a different width.

## Materials

Permittivity and conductivity follow ITU-R P.2040-1 Table 3, with frequency in GHz:

| UI | ITU row | a | b | c | d |
| --- | --- | --- | --- | --- | --- |
| drywall | plasterboard | 2.94 | 0 | 0.0116 | 0.7076 |
| concrete | concrete | 5.31 | 0 | 0.0326 | 0.8095 |
| glass | glass | 6.27 | 0 | 0.0043 | 1.1925 |
| wood | wood | 1.99 | 0 | 0.0047 | 1.0718 |
| metal | — | perfect electric conductor | | | |

εr = a · f^b and σ = c · f^d (S/m). The same table lists brick (a = 3.75, b = 0, c = 0.038, d = 0). The concrete brush is the heavier structural wall; brick would be the milder sibling of that slot. Metal is treated as a PEC, which is what P.2040 does when the skin depth is far below a cell.

The solver's conductivity is normalized (ε0 = 1, time in units of dx/c):

```
σ_code = σ · dx_metres · Z0
```

Z0 ≈ 376.73 Ω. A coarser cell therefore carries a larger code conductivity for the same physical wall. Sources are soft: the leapfrog adds the sine into Ez. It does not clamp the cell.

## Grid

Free-space wavelength is c / f. The fit prefers 16 cells per that wavelength and will step down to 10 if the plan does not fit the device grid. The readout says so. Below 10 the plan is clipped to the centre and the note says how many metres the grid can hold. A phone-class WebGL2 grid (256²) will clip a full apartment; `?grid=` raises the cap.

## Readings

Measurement mode: click, type an RSSI in dBm. The dot uses the same colormap as the field. The label is measured dBm, then the simulated value shifted by one global offset.

The simulated number is the time average of |Ez|², in dB, averaged over a disk of about λ/4 (0.305λ, the first Bessel zero for standing-wave nulls) so a standing-wave null does not own the sample. The heatmap displays that same wall-aware local mean of linear |Ez|² (spokes stop at walls so power does not bleed across them). The offset is the least-squares constant that lines the simulated dB up with the measured dBm, because the router's absolute power is not known. The corner panel shows `settling` while the wavefront is still crossing the plan or the running average is drifting, and reports `steady` with the offset, RMSE, mean absolute error, and Spearman rank correlation once the whole plan has converged.

`example.json` is a synthetic two-bedroom with ten made-up readings. They are not a survey.

## What this is not

2D TMz. A router here is a line current into the screen. Furniture, people, and the third dimension are absent. The comparison is a picture of whether the rooms rank the way the phone says, not a link budget.
