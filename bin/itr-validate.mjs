#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { runOptionalChecks } from "../src/checks/index.mjs";
import { ensureSchemaForForm, ensureUtilityBundle } from "../src/downloader.mjs";
import { redact } from "../src/shims.mjs";
import { DEFAULT_EXTRACTED_DIR, detectFormAndAy, validateITR } from "../src/validate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function printHelp() {
  console.log(`Usage: itr-validate [options] <json_path>

Validate an Indian ITR-1..4 JSON using CBDT's extracted ITDe-Filing rules engine in pure Node.js,
plus optional offline CPC/portal cross-checks against prefill, 26AS, AIS/TIS, GST, schemas, and prior ITRs.

Arguments:
  json_path                 Path to ITR JSON file

Options:
  --form <ITR1..ITR7>       Override auto-detected ITR form
  --ay <YYYY>               Override auto-detected AssessmentYear (default: from Form_ITR*)
  --extracted-dir <dir>     Path to extracted JS bundle directory (default: ${DEFAULT_EXTRACTED_DIR})
  --skip-engine             Skip the extracted ITDe-Filing rules engine (run only optional checks)
  --offline                 Disable automatic download of missing ITDe-Filing bundles and CBDT schemas
  --redact                  Mask PAN, TAN, GSTIN, IFSC, Aadhaar, email, dates, and amounts in output
  --json                    Emit JSON result to stdout
  --quiet                   Print summary or JSON only (suppress per-error lines)
  --debug                   Show stack trace on runtime failures
  -h, --help                Show this help message and exit

Optional Cross-Checks & Structural Checks:
  --prefill <file>          Cross-check PAN/DOB/Aadhaar/banks/TDS/interest against portal prefill JSON
  --26as <file>             Cross-check TDS/TCS/refund interest/Part-C challans against TRACES 26AS text
  --ais <file>              Cross-check interest/dividends/CG/TDS/TCS/GST/challans against decrypted AIS JSON
  --tis <file>              Cross-check income/GST categories against TIS JSON derived values
  --gst <path>              Cross-check GST turnover against GSTR-1/3B JSON file or dir (repeatable)
  --gstr1 <path>            Cross-check against GSTR-1 JSON file or directory (repeatable)
  --gstr3b <path>           Cross-check against GSTR-3B JSON file or directory (repeatable)
  --prev-itr <file>         Verify ScheduleCFL/AMTC/b-f TDS/ScheduleFA/10-IEA continuity vs prior AY ITR
  --orig-itr <file>         Verify ReceiptNo/OrigRetFiledDate & PAN/AY for revised returns (u/s 139(5))
  --check-schema            Validate against CBDT JSON Schema Draft-04 (auto-downloads & caches if absent)
  --schema <file|auto>      Validate against a local Draft-04 JSON Schema path, or 'auto' to auto-download
  --companion-forms         Warn when schedules require Form 67 / 10E / 10-IEA / 3CB-3CD / 29C / 56F / etc.
  --forms-dir <dir>         Directory of filed companion form PDFs/JSONs (implies --companion-forms)
  --diff-computed           Compare input JSON totals against post-formula utility computation
  --fail-on-warnings        Exit 1 if optional cross-checks produce any warning

Exit codes:
  0  Validation passed (0 errors; or 0 warnings if --fail-on-warnings)
  1  Validation or cross-check errors found
  2  Runtime / input error

Examples:
  itr-validate return.json --check-schema --redact
  itr-validate return.json --prefill prefill.json --ais ais_decrypted.json --tis tis.json --redact
  itr-validate return.json --26as form26as.txt --gstr1 gst_dir/ --prev-itr prev_return.json --redact
  itr-validate return.json --check-schema --skip-engine --companion-forms --json
  node bin/itr-validate.mjs return.json --schema auto --offline --diff-computed --redact`);
}

function hasAnyOptionalChecks(values) {
  return Boolean(
    values.prefill ||
      values["26as"] ||
      values.ais ||
      values.tis ||
      (values.gst && values.gst.length > 0) ||
      (values.gstr1 && values.gstr1.length > 0) ||
      (values.gstr3b && values.gstr3b.length > 0) ||
      values["prev-itr"] ||
      values["orig-itr"] ||
      values["check-schema"] ||
      values.schema ||
      values["companion-forms"] ||
      values["forms-dir"] ||
      values["diff-computed"]
  );
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        form: { type: "string" },
        ay: { type: "string" },
        "extracted-dir": { type: "string" },
        "skip-engine": { type: "boolean", default: false },
        offline: { type: "boolean", default: false },
        prefill: { type: "string" },
        "26as": { type: "string" },
        ais: { type: "string" },
        tis: { type: "string" },
        gst: { type: "string", multiple: true },
        gstr1: { type: "string", multiple: true },
        gstr3b: { type: "string", multiple: true },
        "prev-itr": { type: "string" },
        "orig-itr": { type: "string" },
        "check-schema": { type: "boolean", default: false },
        schema: { type: "string" },
        "companion-forms": { type: "boolean", default: false },
        "forms-dir": { type: "string" },
        "diff-computed": { type: "boolean", default: false },
        "fail-on-warnings": { type: "boolean", default: false },
        redact: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        quiet: { type: "boolean", default: false },
        debug: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    printHelp();
    return 0;
  }
  if (positionals.length !== 1) {
    console.error("ERROR: Expected exactly one <json_path> argument (pass --help for usage).");
    return 2;
  }

  const jsonPath = path.resolve(positionals[0]);
  const extractedDir = path.resolve(values["extracted-dir"] || DEFAULT_EXTRACTED_DIR);
  const updateScriptPath = path.resolve(__dirname, "..", "scripts", "update.mjs");

  try {
    const startAll = performance.now();
    const doc = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    const meta = detectFormAndAy(doc, { form: values.form, ay: values.ay });

    let result;
    if (values["skip-engine"]) {
      result = {
        form: meta.form,
        ay: meta.ay,
        utilityVersion: "skipped",
        durationMs: 0,
        errors: [],
        computedDoc: null,
      };
    } else {
      ensureUtilityBundle({
        extractedDir,
        ay: meta.ay,
        form: meta.form,
        offline: Boolean(values.offline),
        updateScriptPath,
        log: console.error,
      });
      result = validateITR(doc, {
        extractedDir,
        form: values.form,
        ay: values.ay,
        debug: values.debug,
        includeComputed: Boolean(values["diff-computed"]),
      });
    }

    const formatted = result.errors.map((item) => ({
      fieldName: values.redact ? redact(item.fieldName) : item.fieldName,
      path: item.path,
      err: values.redact ? redact(item.err) : item.err,
      schedule_absent: item.schedule_absent,
      ui_strictness: Boolean(item.ui_strictness),
    }));

    const wantAutoSchema =
      Boolean(values["check-schema"]) || String(values.schema || "").trim().toLowerCase() === "auto";
    let resolvedSchemaPath = null;
    if (wantAutoSchema) {
      resolvedSchemaPath = await ensureSchemaForForm({
        extractedDir,
        ay: result.ay,
        form: result.form,
        offline: Boolean(values.offline),
        log: console.error,
      });
    } else if (values.schema) {
      resolvedSchemaPath = path.resolve(values.schema);
    }

    const anyChecks = hasAnyOptionalChecks(values);
    let checkCounts = { error: 0, warning: 0, info: 0 };
    let formattedChecks = [];
    if (anyChecks) {
      const checkRes = runOptionalChecks(doc, {
        form: result.form,
        ay: result.ay,
        computedDoc: result.computedDoc || null,
        options: {
          prefillPath: values.prefill ? path.resolve(values.prefill) : null,
          form26asPath: values["26as"] ? path.resolve(values["26as"]) : null,
          aisPath: values.ais ? path.resolve(values.ais) : null,
          tisPath: values.tis ? path.resolve(values.tis) : null,
          gstPaths: (values.gst || []).map((p) => path.resolve(p)),
          gstr1Paths: (values.gstr1 || []).map((p) => path.resolve(p)),
          gstr3bPaths: (values.gstr3b || []).map((p) => path.resolve(p)),
          prevItrPath: values["prev-itr"] ? path.resolve(values["prev-itr"]) : null,
          origItrPath: values["orig-itr"] ? path.resolve(values["orig-itr"]) : null,
          schemaPath: resolvedSchemaPath,
          companionForms: Boolean(values["companion-forms"]),
          formsDir: values["forms-dir"] ? path.resolve(values["forms-dir"]) : null,
          diffComputed: Boolean(values["diff-computed"]),
        },
      });
      checkCounts = checkRes.counts;
      formattedChecks = checkRes.findings.map((f) => ({
        severity: f.severity,
        source: f.source,
        code: f.code,
        path: values.redact ? redact(f.path) : f.path,
        message: values.redact ? redact(f.message) : f.message,
      }));
    }

    const totalMs = Math.round(performance.now() - startAll);

    if (values.json) {
      const payload = {
        form: result.form,
        assessment_year: result.ay,
        utility_version: result.utilityVersion,
        duration_ms: values["skip-engine"] ? totalMs : result.durationMs,
        error_count: formatted.length,
        errors: formatted,
      };
      if (anyChecks) {
        payload.check_counts = checkCounts;
        payload.checks = formattedChecks;
        payload.total_error_count = formatted.length + checkCounts.error;
      }
      console.log(JSON.stringify(payload, null, 2));
    } else {
      const secs = ((values["skip-engine"] ? totalMs : result.durationMs) / 1000).toFixed(2);
      console.log(
        `Form: ${result.form} (AY ${result.ay}) | Utility: ${result.utilityVersion === "skipped" ? "skipped" : `v${result.utilityVersion}`} | Errors: ${formatted.length} (${secs}s)`
      );
      if (!values.quiet) {
        formatted.forEach((item, idx) => {
          const tags = [
            item.schedule_absent ? " [schedule absent from input JSON]" : "",
            item.ui_strictness ? " [UI wizard strictness]" : "",
          ].join("");
          console.log(`  ${String(idx + 1).padStart(2, " ")}. [${item.path}]${tags} ${item.fieldName}: ${item.err}`);
        });
      }
      if (anyChecks) {
        console.log(
          `Optional checks: ${checkCounts.error} error(s), ${checkCounts.warning} warning(s), ${checkCounts.info} info`
        );
        if (!values.quiet) {
          formattedChecks.forEach((item, idx) => {
            const loc = item.path ? ` (${item.path})` : "";
            console.log(
              `  ${String(idx + 1).padStart(2, " ")}. [${item.severity.toUpperCase()}] [${item.source}/${item.code}]${loc} ${item.message}`
            );
          });
        }
      }
    }

    const hasError =
      formatted.length > 0 ||
      checkCounts.error > 0 ||
      (values["fail-on-warnings"] && checkCounts.warning > 0);
    return hasError ? 1 : 0;
  } catch (err) {
    const msg = values.redact ? redact(err.message) : err.message;
    console.error(`ERROR: ${msg}`);
    if (values.debug) console.error(err.stack);
    return 2;
  }
}

main().then((code) => {
  process.exitCode = code;
});
