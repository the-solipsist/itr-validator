# itr-validator

Zero-dependency Node.js CLI and library that runs the official Income Tax Department (`ITDe-Filing`) client-side validation rules engine for **ITR-1, ITR-2, ITR-3, and ITR-4** (AY 2026–27) without Chromium, Playwright, or Excel.

## Quick Start

Requires **Node.js >= 20** (no `npm install` needed), plus **Python 3** and `7z` (`p7zip-full`) for the one-time local bundle extraction (`extracted/` is `.gitignore`d):

```bash
npm run update                      # downloads ITDe-Filing-2026 from incometax.gov.in and populates extracted/
./bin/itr-validate.mjs return.json --redact
node bin/itr-validate.mjs return.json --form ITR3 --json --quiet
```

Or run the `itr-validate` binary directly if linked (`npm link`).

### CLI Flags

| Flag | Description |
|---|---|
| `--form <ITR1..ITR7>` | Override auto-detected form (`ITR.<FORM>`) |
| `--ay <YYYY>` | Override auto-detected AssessmentYear |
| `--extracted-dir <dir>` | Path to extracted JS directory (default: `./extracted`) |
| `--redact` | Mask PAN, TAN, Aadhaar, and rupee/ID numbers in output |
| `--json` | Emit structured JSON (`{ form, assessment_year, utility_version, duration_ms, error_count, errors }`) |
| `--quiet` | Print only the summary line (or JSON) |
| `--debug` | Print stack traces and underlying JS console messages |
| `-h, --help` | Print usage and exit |

**Exit codes:** `0` = passed (`0` errors), `1` = validation errors found, `2` = runtime/input error.

## Programmatic Usage

```js
import fs from "node:fs";
import { validateITR } from "./src/validate.mjs";

const doc = JSON.parse(fs.readFileSync("return.json", "utf8"));
const result = validateITR(doc, { form: "ITR3" });
console.log(result.errors);
```

## How Extraction & Auto-Update Work

CBDT's `ITDe-Filing-2026` macOS release ships as an unpacked 64-bit Mach-O Wails binary (`Go + Angular 19`). All validation rules live in `JSONService`, `MapService`, `RootService`, the lookup tables (`pinToState`, `countries`, `ifsc`, `trDTAA`, `isin`), and the per-form `staticMap*` / `jTree*` / `ChangeMap*Service` closures — not in Go.

* **[`scripts/extract.py`](scripts/extract.py)** (Python 3 stdlib + `7z`) — Unpacks the Go `embed.FS` assets from either a `.dmg_.zip` / `.dmg` (`--input`) or an already-extracted `itr-offline` directory (`--dist-dir`), slices only the validation classes + lookup tables (excluding signing/digest code and all HMAC keys/iteration numbers — `_RootService.iteration = 0`, `_RootService.key = ""`), copies English i18n JSONs, verifies syntax with `node --check`, and writes `extracted/manifest.json`.
* **[`scripts/update.mjs`](scripts/update.mjs)** (`npm run update` / `npm run update:check`) — Scrapes the ITD downloads page for newer `ITDe-Filing-<AY>-<ver>.dmg_.zip` releases (supports `--suite 1-4` as well as `--suite 5|6|7`), compares against `extracted/manifest.json`, downloads updates, and re-runs `scripts/extract.py`.
* **[`.github/workflows/update.yml`](.github/workflows/update.yml)** — Weekly GitHub Actions smoke check that downloads the latest ITD release, extracts `extracted/`, and verifies every JS bundle passes `node --check` so upstream CBDT layout changes are caught immediately.

## Layout

* `bin/itr-validate.mjs` — CLI entrypoint
* `src/` — Zero-dependency ESM loader (`loader.mjs`), DOM/Angular/i18n shims (`shims.mjs`), and `validateITR()` (`validate.mjs`)
* `scripts/` — `extract.py` and `update.mjs`
* `extracted/` *(gitignored, populated by `npm run update`)* — `core.js`, `lookups.js`, `itr1.js`–`itr4.js`, `i18n/*.json`, and `manifest.json`

## Limitations & Notes

* **UI wizard rules vs. upload schema:** `InternalValidationComponent` (`validateJSON`) enforces interactive **UI wizard** `changeValidation` rules, which can be slightly stricter than the e-filing portal's JSON upload validator (e.g., unrounded `parseFloat(val) < 0.06 * gross` for 44AD vs. Excel VBA integer floor, requiring explicit `"Y"`/`"N"` radio flags for optional Seventh Proviso sub-clauses, and requiring `OthSrcOthNatOfInc` detail text on `"OTH"` other-income rows).
* **Schedule selection:** Importing a raw JSON enables the utility's default schedule set; any error whose top-level path key is absent from `ITR.<FORM>` (e.g., `parta_oi` when `PARTA_OI` is not in the JSON) is tagged `[schedule absent from input JSON]` rather than hidden.
* **Portal-only rules:** This runs client-side `InternalValidationComponent` (`validateJSON`). Server-side `UploadLevelValidationComponent` checks (PAN DB, filing history, 26AS/AIS cross-checks) still run only on the e-filing portal.
* **No signing / secrets:** `CommonFunctionService`, HMAC signing keys, and iteration counts are intentionally omitted from `extracted/`.

## License

Tooling and shims in this repository are licensed under the **GNU General Public License v3.0 or later** ([`LICENSE`](LICENSE)). Files generated into `extracted/` (gitignored) are derived locally by the user from CBDT's official `ITDe-Filing` utility (`incometax.gov.in`).
