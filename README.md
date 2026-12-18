# itr-validator

Zero-dependency Node.js CLI and library that runs the official Income Tax Department (`ITDe-Filing`) client-side validation rules engine for **ITR-1, ITR-2, ITR-3, and ITR-4** (AY 2026–27) without Chromium, Playwright, or Excel — plus optional offline cross-checks against portal prefill, Form 26AS, decrypted AIS/TIS, GSTR-1/3B, Draft-04 CBDT schemas, and prior/original returns.

## Quick Start

Requires **Node.js >= 20** (no `npm install` needed), plus **Python 3** and `7z` (`p7zip-full`) for the one-time local bundle extraction (`extracted/` is `.gitignore`d):

```bash
npm run update                      # downloads ITDe-Filing-2026 + CBDT JSON Schemas into extracted/
npm run update:schemas              # downloads only CBDT JSON Schemas (no Python or 7z required)
./bin/itr-validate.mjs return.json --check-schema --redact
node bin/itr-validate.mjs return.json --form ITR3 --json --quiet
npm test
```

If `extracted/` (or a form's cached JSON schema for `--check-schema` / `--schema auto`) is not present yet, `itr-validate` automatically downloads it from `incometax.gov.in` on first use unless `--offline` is passed.

Or run the `itr-validate` binary directly if linked (`npm link`).

### CLI Flags

| Flag | Description |
|---|---|
| `--form <ITR1..ITR7>` | Override auto-detected form (`ITR.<FORM>`) |
| `--ay <YYYY>` | Override auto-detected AssessmentYear |
| `--extracted-dir <dir>` | Path to extracted JS directory (default: `./extracted`) |
| `--skip-engine` | Skip the `ITDe-Filing` rules engine and run only optional checks |
| `--offline` | Disable automatic download of missing `ITDe-Filing` bundles and CBDT schemas |
| `--redact` | Mask PAN, TAN, GSTIN, IFSC, Aadhaar, email, dates, and amounts in output |
| `--json` | Emit structured JSON (`{ form, assessment_year, utility_version, duration_ms, error_count, errors, check_counts?, checks?, total_error_count? }`) |
| `--quiet` | Print only summary line(s) (or JSON) |
| `--debug` | Print stack traces and underlying JS console messages |
| `-h, --help` | Print usage and exit |

### Optional Online / CPC Cross-Checks

| Flag | Description |
|---|---|
| `--prefill <file>` | Cross-check PAN, DOB, base64 Aadhaar, bank IFSC/refund accounts, TDS by TAN, and SFT/interest figures vs portal prefill JSON |
| `--26as <file>` | Cross-check TDS (`Part-I`), 194IA/IB/M/S (`Part-IV`), TCS (`Part-VI`), refund interest (`Part-VII`), and legacy `Part-C` challans vs TRACES `^`-delimited 26AS text |
| `--ais <file>` | Cross-check savings/FD/dividend/refund interest, securities CG presence, TDS/TCS, GST turnover, and `paymentOfTaxes` challans vs decrypted AIS JSON |
| `--tis <file>` | Cross-check derived/confirmed income & GST category totals vs TIS JSON |
| `--gst <path>` | Auto-detect GSTR-1 / GSTR-3B JSON file or directory (skipping `*errorreport*` / `*_r2b*`) and tie out `ScheduleGST` + gross receipts (repeatable) |
| `--gstr1 <path>` | Explicit GSTR-1 JSON file or directory (`b2b`, `b2cl`, `b2cs`, `exp`, `cdnr`/`cdnur` credit/debit notes, `nil`, `hsn` fallback; repeatable) |
| `--gstr3b <path>` | Explicit GSTR-3B JSON file or directory (`sup_details` outward supplies; repeatable) |
| `--prev-itr <file>` | Check `ScheduleCFL`, `ScheduleAMTC`, brought-forward TDS/TCS, `ScheduleFA`, and `Form10IEA` continuity vs prior AY return |
| `--orig-itr <file>` | Check PAN, AY, `ReceiptNo`, and `OrigRetFiledDate` for revised/updated returns (`ReturnFileSec` 17/21) |
| `--check-schema` | Validate against CBDT JSON Schema Draft-04 (auto-downloads and caches under `extracted/schemas/` if missing) |
| `--schema <file\|auto>` | Validate against a local CBDT Draft-04 schema path, or `auto` to auto-download & cache |
| `--companion-forms` | Warn if schedules claim relief/deductions requiring Form 67, 10E, 10-IEA, 3CA/3CB-3CD, 3CEB, 29C, 56F, 10CCB, or 10DA |
| `--forms-dir <dir>` | Directory of filed companion form PDFs/JSONs to confirm against triggers (implies `--companion-forms`) |
| `--diff-computed` | Compare input JSON totals against post-formula `ITDe-Filing` calculation (`PartB-TI`, `PartB_TTI`, `IntrstPay`, `RefundDue`, etc.) |
| `--fail-on-warnings` | Exit `1` if optional cross-checks produce any warning |

Example multi-source run:

```bash
./bin/itr-validate.mjs return.json \
  --prefill prefill.json \
  --26as form26as.txt \
  --ais ais_decrypted.json \
  --tis tis.json \
  --gst gst_dir/ \
  --prev-itr prev_return.json \
  --check-schema \
  --companion-forms --diff-computed --redact
```

**Exit codes:** `0` = passed (`0` errors, and `0` warnings if `--fail-on-warnings`), `1` = validation or cross-check errors found, `2` = runtime/input error.

## Programmatic Usage

```js
import fs from "node:fs";
import { validateITR } from "./src/validate.mjs";
import { runOptionalChecks } from "./src/checks/index.mjs";

const doc = JSON.parse(fs.readFileSync("return.json", "utf8"));
const result = validateITR(doc, { form: "ITR3", includeComputed: true });
const cross = runOptionalChecks(doc, {
  form: result.form,
  ay: result.ay,
  computedDoc: result.computedDoc,
  options: { prefillPath: "prefill.json", companionForms: true },
});
console.log(result.errors, cross.findings);
```

## How Extraction & Auto-Update Work

CBDT's `ITDe-Filing-2026` macOS release ships as an unpacked 64-bit Mach-O Wails binary (`Go + Angular 19`). All validation rules live in `JSONService`, `MapService`, `RootService`, the lookup tables (`pinToState`, `countries`, `ifsc`, `trDTAA`, `isin`), and the per-form `staticMap*` / `jTree*` / `ChangeMap*Service` closures — not in Go.

* **[`scripts/extract.py`](scripts/extract.py)** (Python 3 stdlib + `7z`) — Unpacks the Go `embed.FS` assets from either a `.dmg_.zip` / `.dmg` (`--input`) or an already-extracted `itr-offline` directory (`--dist-dir`), slices only the validation classes + lookup tables (excluding signing/digest code and all HMAC keys/iteration numbers — `_RootService.iteration = 0`, `_RootService.key = ""`), copies English i18n JSONs, verifies syntax with `node --check`, and writes `extracted/manifest.json`.
* **[`scripts/update.mjs`](scripts/update.mjs)** & **[`src/downloader.mjs`](src/downloader.mjs)** (`npm run update` / `npm run update:check` / `npm run update:schemas`) — Scrapes the ITD downloads page for newer `ITDe-Filing-<AY>-<ver>.dmg_.zip` releases (supports `--suite 1-4` as well as `--suite 5|6|7`) and CBDT official JSON Schema Draft-04 files (`ITR-<N>_<AY>_Main_V*.json`), compares against `extracted/manifest.json` and `extracted/schemas/manifest.json`, downloads updates atomically, and re-runs `scripts/extract.py`.
* **[`.github/workflows/update.yml`](.github/workflows/update.yml)** — Weekly GitHub Actions smoke check that downloads the latest ITD release + JSON schemas, extracts `extracted/`, verifies every JS bundle and schema, and runs `npm test`.

## Layout

* `bin/itr-validate.mjs` — CLI entrypoint
* `src/` — Zero-dependency ESM loader (`loader.mjs`), DOM/Angular/i18n shims (`shims.mjs`), `validateITR()` (`validate.mjs`), auto-downloader/cache (`downloader.mjs`), and optional offline cross-checks (`checks/`)
* `scripts/` — `extract.py` and `update.mjs`
* `tests/` — Synthetic unit & CLI tests (`npm test` via `node --test`)
* `extracted/` *(gitignored, populated automatically or via `npm run update`)* — `core.js`, `lookups.js`, `itr1.js`–`itr4.js`, `i18n/*.json`, `manifest.json`, and `schemas/` (`ITR1_2026.json`–`ITR4_2026.json`, `manifest.json`)

## Limitations & Notes

* **UI wizard rules vs. upload schema:** `InternalValidationComponent` (`validateJSON`) enforces interactive **UI wizard** `changeValidation` rules, which can be slightly stricter than the e-filing portal's JSON upload validator. Known wizard-only strictness patterns (unrounded `0.06 * gross` float check on 44AD, omitted optional Seventh Proviso radio flags, `"OTH"` row description text) are tagged `[UI wizard strictness]` without being hidden.
* **Schedule selection:** Importing a raw JSON enables the utility's default schedule set; any error whose top-level path key is absent from `ITR.<FORM>` (e.g., `parta_oi` when `PARTA_OI` is not in the JSON) is tagged `[schedule absent from input JSON]` rather than hidden.
* **Checks that still require the live portal:** Live PAN–Aadhaar linkage & e-KYC status, live bank account pre-validation / EVC eligibility, live UDIN / CA verification of audit forms, duplicate return / DIN / prior intimation order lookup, TRACES revisions filed after your downloaded 26AS/AIS snapshot, and DSC signature verification cannot be performed offline.
* **No signing / secrets:** `CommonFunctionService`, HMAC signing keys, and iteration counts are intentionally omitted from `extracted/`.

## License

Tooling and shims in this repository are licensed under the **GNU General Public License v3.0 or later** ([`LICENSE`](LICENSE)). Files generated into `extracted/` (gitignored) are derived locally by the user from CBDT's official `ITDe-Filing` utility (`incometax.gov.in`).
