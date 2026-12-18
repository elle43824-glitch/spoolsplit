# SpoolSplit

Use up your leftover filament spools on the [Snapmaker U1](https://www.snapmaker.com/), with Snapmaker Orca.

SpoolSplit is a browser app. You drop in a model, say how much filament is left on each of the four spools (T0–T3), and it plans the print so that the leftovers are used up **inside the infill**: the primary spool prints the walls and the surfaces, and bands of layers get their sparse infill from the leftover spools. The tool switches are hidden in the infill, so the outside of the part looks like a normal print. Nothing is uploaded; everything runs locally in the page.

## Use it

1. Open `index.html` in a browser (double-click works, no server needed), or use the [hosted page](https://elle43824-glitch.github.io/spoolsplit/).
2. Drop an STL, OBJ or 3MF file, or click one of the samples.
3. Enter the material, the colour and the length left on each spool. T0–T3 are the four spools of the U1 in the order shown in Orca.
4. Check the plan: the bands, the filament use per spool, the number of tool changes and the extra time.
5. Click **Download the project for Orca (.3mf)**, open it in Snapmaker Orca, slice, and print.
6. Optional: drop the sliced `.gcode` back into the page. SpoolSplit reads the real filament use of every layer, re-plans with it, and can update the amounts left on your spools.

The project keeps the U1 presets, has no prime tower, and uses modifier volumes to switch the infill filament band by band.

### Modes

- **Hidden** (default): the leftovers print the sparse infill only. Walls and surfaces stay in the primary colour.
- **Hidden, solid infill too**: the leftovers also print the internal solid infill, so more leftover filament is used.
- **Visible**: the leftovers print the whole band (walls included), for deliberate colour bands.

## What was verified

All of the following was done on a PC, with the real **Snapmaker Orca 2.4.2** in headless mode:

- **Settings**: 724 combinations of nozzle, process preset, material and number of filaments. The project has the 609 keys Orca expects, with the same number of values per key as in Orca's own export (600 of 606 keys compared; the rest are export-only metadata).
- **Estimator**: calibrated on 55 sliced test parts; 49 are within ±1 % of the G-code, the worst case is lightning infill at +5 %.
- **End to end**: 10 cases (1–4 filaments, all modes, PLA and PETG) go from the app to a `.3mf`, are sliced by Orca, and the planned filament per spool matches the G-code within 10 %.
- **Browser**: the page was driven in Chromium, from `http://` and from `file://`. The exported project slices in Orca to 100 layers, 94 tool changes, 26 min 40 s and no prime tower; a 3MF imported back into the page is planned within 0.6–1.6 % of Orca's own numbers.

The filament estimate is a model of Orca's infill, not a slicer: expect a few percent of difference, more with lightning infill. The tool never changes the G-code; Orca does the slicing and the printer does the printing.

## How it works

- `js/estimate.js`: per-layer filament estimate (walls, surfaces, solid and sparse infill) for the chosen settings.
- `js/planner.js`: assigns leftover spools to bands of layers and builds the modifier volumes.
- `js/threeMF.js`, `js/zip.js`: the `.3mf` writer (Orca/Snapmaker conventions).
- `js/gcode.js`: G-code analysis for the optional verification step.
- `js/settings.js`, `js/profiles.js`, `js/configkeys.js`, `js/defaults.js`: U1 presets and project settings, generated from the Orca profiles by `tools/gen_*.py`.
- `js/app.js`, `js/preview.js`, `index.html`, `css/style.css`: the page.
- `tools/`: `build.sh` (bundle to `app.bundle.js`), `e2e.mjs`, `calibrate.mjs`, `test_settings.mjs`, `make_samples.mjs`.

## Development

```bash
bash tools/build.sh                                # rebuild app.bundle.js after changing anything in js/
node tools/test_settings.mjs /path/to/orca-test    # settings checks against Orca's own export
node tools/e2e.mjs /path/to/orca-test              # needs Snapmaker Orca 2.4.2 extracted at /tmp/orca
node tools/calibrate.mjs /path/to/orca-test --fit  # refit the estimator on the sliced test parts
```

The page loads `app.bundle.js`, so `index.html` works from `file://` and from GitHub Pages. Only `index.html`, `css/`, `app.bundle.js` and the docs are needed to publish.

## Licence

- Application code: **MIT**, see [LICENSE](LICENSE).
- U1 preset data (`js/profiles.js`, `js/configkeys.js`, `js/defaults.js`), the demo G-code and `app.bundle.js`, which contains them: **AGPL-3.0**, see [LICENSE-AGPL-3.0](LICENSE-AGPL-3.0). The preset data is derived from Snapmaker Orca 2.4.2; [NOTICE.md](NOTICE.md) lists every file.

Not affiliated with Snapmaker or OrcaSlicer.
