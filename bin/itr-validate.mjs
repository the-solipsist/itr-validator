#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { redact } from "../src/shims.mjs";
import { DEFAULT_EXTRACTED_DIR, validateITR } from "../src/validate.mjs";

function printHelp() {
  console.log(`Usage: itr-validate [options] <json_path>

Validate an Indian ITR-1..4 JSON using CBDT's extracted ITDe-Filing rules engine in pure Node.js.

Arguments:
  json_path                 Path to ITR JSON file

Options:
  --form <ITR1..ITR7>       Override auto-detected ITR form
  --ay <YYYY>               Override auto-detected AssessmentYear (default: from Form_ITR*)
  --extracted-dir <dir>     Path to extracted JS bundle directory (default: ${DEFAULT_EXTRACTED_DIR})
  --redact                  Mask PAN, TAN, Aadhaar, and rupee/ID numbers in output
  --json                    Emit JSON result to stdout
  --quiet                   Print summary or JSON only (suppress per-error lines)
  --debug                   Show stack trace on runtime failures
  -h, --help                Show this help message and exit

Exit codes:
  0  Validation passed (0 errors)
  1  Validation errors found
  2  Runtime / input error

Examples:
  itr-validate return.json --redact
  itr-validate /tmp/itr4.json --form ITR4 --json --quiet
  node bin/itr-validate.mjs itr1_return.json --redact`);
}

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        form: { type: "string" },
        ay: { type: "string" },
        "extracted-dir": { type: "string" },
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
  try {
    const doc = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    const result = validateITR(doc, {
      extractedDir: values["extracted-dir"],
      form: values.form,
      ay: values.ay,
      debug: values.debug,
    });

    const formatted = result.errors.map((item) => ({
      fieldName: values.redact ? redact(item.fieldName) : item.fieldName,
      path: item.path,
      err: values.redact ? redact(item.err) : item.err,
      schedule_absent: item.schedule_absent,
    }));

    if (values.json) {
      console.log(
        JSON.stringify(
          {
            form: result.form,
            assessment_year: result.ay,
            utility_version: result.utilityVersion,
            duration_ms: result.durationMs,
            error_count: formatted.length,
            errors: formatted,
          },
          null,
          2
        )
      );
    } else {
      const secs = (result.durationMs / 1000).toFixed(2);
      console.log(
        `Form: ${result.form} (AY ${result.ay}) | Utility: v${result.utilityVersion} | Errors: ${formatted.length} (${secs}s)`
      );
      if (!values.quiet) {
        formatted.forEach((item, idx) => {
          const tag = item.schedule_absent ? " [schedule absent from input JSON]" : "";
          console.log(`  ${String(idx + 1).padStart(2, " ")}. [${item.path}]${tag} ${item.fieldName}: ${item.err}`);
        });
      }
    }

    return formatted.length > 0 ? 1 : 0;
  } catch (err) {
    const msg = values.redact ? redact(err.message) : err.message;
    console.error(`ERROR: ${msg}`);
    if (values.debug) console.error(err.stack);
    return 2;
  }
}

process.exitCode = main();
