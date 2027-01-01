# Lucide icons

`icons.ts` holds the paths of official `lucide-static` 0.576.0 icons. They are not redrawn. `source.json` records the package URL and its SHA-512 integrity. `LICENSE` has the complete ISC notice and the MIT notice for the parts derived from Feather. It must accompany redistributions.

All icons use a 24 × 24 view box, stroke width 2, no fill and round caps and joins. Size, colour, accessible label and hit area belong to the control that shows the icon. Agent, provider and app marks are not Lucide icons and keep their own artwork.

| Action | Icon |
| --- | --- |
| New conversation | `square-pen` |
| Send | `arrow-up` |
| Stop | `square` |
| Voice | `mic` |
| Attach | `paperclip` |
| Settings | `settings` |
| Adjust parameters | `sliders-horizontal` |
| Computer | `monitor` |
| Account | `user-round` |
| Delete | `trash-2` |
| Refresh | `refresh-cw` |
| Close | `x` |
| Back | `chevron-left`, mirrored in right-to-left layouts |
| Reorder | `grip-vertical` |
| Show / hide | `eye` / `eye-off` |

To add an icon, put its name into `NAMES` in `scripts/ui-icons/desktop-generate-icons.py` and run from the repository root:

```sh
python3 scripts/ui-icons/prepare-source.py
python3 scripts/ui-icons/desktop-generate-icons.py --source .artifacts/lucide-source/icons
```

The first command downloads the pinned package, checks its integrity and license and extracts the SVG files into an ignored folder. Pass `--archive` to use a file you already have.
