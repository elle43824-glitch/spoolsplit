# Third-party material

The application code in this repository was written for this project and is released under the MIT licence (see `LICENSE`).

The files below are derived from the U1 presets shipped with **Snapmaker Orca 2.4.2** (<https://github.com/Snapmaker/OrcaSlicer>, presets at <https://github.com/Snapmaker/snapmaker-profiles>). Orca is distributed under the GNU Affero General Public License v3.0, so these files are released under the same licence (see `LICENSE-AGPL-3.0`):

- `js/profiles.js`: the Snapmaker U1 machine, process and filament presets shipped with Orca, flattened into one object;
- `js/configkeys.js`: the list of per-filament and array configuration keys;
- `js/defaults.js`: the `project_settings.config` that Orca itself writes for a default project;
- `samples/spoolsplit-demo.gcode` and the copy in `js/samples.js`: G-code sliced by Orca from the sample cube, with the U1 start and end G-code of the Orca machine preset;
- `app.bundle.js`: the bundle built from `js/`, which contains the files above.

Snapmaker, Snapmaker U1 and Snapmaker Orca are trademarks of their owner. This project is not affiliated with Snapmaker or the OrcaSlicer project.
