#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  DOWNLOADS_URL,
  compareSemver,
  downloadFile,
  ensureSchemas,
  fetchPortalHtml,
  findLatestUtilityLink,
  suiteForms,
} from "../src/downloader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const ALL_FORMS = ["ITR1", "ITR2", "ITR3", "ITR4", "ITR5", "ITR6", "ITR7"];

function printHelp() {
  console.log(`Usage: node scripts/update.mjs [options]

Check for and extract newer ITDe-Filing validation bundles and CBDT JSON Schema Draft-04 files
from the Indian Income Tax e-Filing portal.

Options:
  --check                 Only check if updates are available (do not download/extract)
  --exit-code             With --check, exit 10 when any update is available (0 = up to date)
  --force                 Re-extract / re-download even if installed versions match
  --dry-run               Print resolved download URLs and versions without writing files
  --ay <YYYY>             Assessment Year to track (default: 2026)
  --suite <1-4|5|6|7>     ITR utility suite (default: 1-4)
  --output <dir>          Target extracted dir (default: ${path.join(REPO_ROOT, "extracted")})
  --html-file <path>      Read portal downloads HTML from a local file instead of fetching
  --local-zip <path>      Extract ITDe-Filing directly from a local .dmg_.zip file
  --schemas-only          Only check/download CBDT JSON Schema Draft-04 files (no python3/7z needed)
  --no-schemas            Skip downloading CBDT JSON Schema Draft-04 files
  --all-schemas           Check/download schemas for ITR1..ITR7 (default: active suite forms)
  -h, --help              Show this help message and exit

Examples:
  node scripts/update.mjs --check
  node scripts/update.mjs --schemas-only --ay 2026
  node scripts/update.mjs --check --exit-code --html-file ./itr_downloads.html
  node scripts/update.mjs --local-zip ./ITDe-Filing-2026-1.2.5.dmg_.zip --force
  node scripts/update.mjs --ay 2026 --suite 1-4 --all-schemas`);
}

function inferLocalVersion(zipPath) {
  const m = path.basename(zipPath).match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : "unknown";
}

function readCurrentVersion(outputDir, ay, suite) {
  const mp = path.join(outputDir, "manifest.json");
  if (!fs.existsSync(mp)) return null;
  try {
    const m = JSON.parse(fs.readFileSync(mp, "utf8"));
    if (String(m.ay) === String(ay) && String(m.suite || "1-4") === String(suite)) {
      return m.version || null;
    }
  } catch {
    return null;
  }
  return null;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        check: { type: "boolean", default: false },
        "exit-code": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        ay: { type: "string", default: "2026" },
        suite: { type: "string", default: "1-4" },
        output: { type: "string", default: path.join(REPO_ROOT, "extracted") },
        "html-file": { type: "string" },
        "local-zip": { type: "string" },
        "schemas-only": { type: "boolean", default: false },
        "no-schemas": { type: "boolean", default: false },
        "all-schemas": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    return 2;
  }

  const opts = parsed.values;
  if (opts.help) {
    printHelp();
    return 0;
  }

  const outputDir = path.resolve(opts.output);
  const forms = suiteForms(opts.suite);
  const formsCsv = forms.join(",");
  const wantSchemas = !opts["no-schemas"] && (!opts["local-zip"] || Boolean(opts["html-file"]) || opts["schemas-only"]);
  const schemaForms = opts["all-schemas"] ? ALL_FORMS : forms;

  let portalHtml = null;
  const needHtml = (!opts["schemas-only"] && !opts["local-zip"]) || wantSchemas;
  if (needHtml) {
    portalHtml = await fetchPortalHtml({
      htmlFile: opts["html-file"],
      url: DOWNLOADS_URL,
      timeoutMs: 30000,
    });
  }

  let utilityNeedsUpdate = false;
  if (!opts["schemas-only"]) {
    const currentVer = readCurrentVersion(outputDir, opts.ay, opts.suite);
    let latest;
    if (opts["local-zip"]) {
      const zp = path.resolve(opts["local-zip"]);
      if (!fs.existsSync(zp)) {
        console.error(`ERROR: --local-zip not found: ${zp}`);
        return 2;
      }
      latest = { version: inferLocalVersion(zp), url: zp, localZip: zp };
    } else {
      latest = findLatestUtilityLink(portalHtml, opts.ay, opts.suite, DOWNLOADS_URL);
      if (!latest) {
        console.error(`ERROR: Could not find ITDe-Filing link for AY ${opts.ay} suite ${opts.suite}`);
        return 1;
      }
    }

    utilityNeedsUpdate = !currentVer || compareSemver(latest.version, currentVer) > 0;
    console.log(
      `AY ${opts.ay} (suite ${opts.suite}): installed=${currentVer ?? "none"}, latest=${latest.version}`
    );
    console.log(`Source: ${latest.url}`);

    if (opts.check) {
      if (utilityNeedsUpdate) {
        console.log(`Update available: ${currentVer ?? "none"} -> ${latest.version}`);
      } else {
        console.log(`Up to date at v${currentVer}.`);
      }
    } else if (!utilityNeedsUpdate && !opts.force) {
      console.log(`Already up to date at v${currentVer}. Pass --force to re-extract.`);
    } else if (opts["dry-run"]) {
      console.log(`[dry-run] Would extract ${latest.url} (${formsCsv}) -> ${outputDir}`);
    } else {
      let tmpDir = null;
      try {
        let zipPath = latest.localZip;
        if (!zipPath) {
          tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "itd-update-"));
          zipPath = path.join(tmpDir, path.basename(new URL(latest.url).pathname));
          console.log(`Downloading ${latest.url} ...`);
          await downloadFile(latest.url, zipPath);
        }

        const extractPy = path.join(__dirname, "extract.py");
        execFileSync(
          "python3",
          [
            extractPy,
            "--input",
            zipPath,
            "--output",
            outputDir,
            "--ay",
            opts.ay,
            "--suite",
            opts.suite,
            "--forms",
            formsCsv,
            "--version",
            latest.version,
            "--source-url",
            latest.url,
          ],
          { stdio: "inherit" }
        );
        console.log(`Updated extracted bundle to v${latest.version}.`);
      } finally {
        if (tmpDir) {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }
  }

  let schemaNeedsUpdate = false;
  if (wantSchemas) {
    const schemaRes = await ensureSchemas({
      extractedDir: outputDir,
      ay: opts.ay,
      forms: schemaForms,
      html: portalHtml,
      baseUrl: DOWNLOADS_URL,
      force: Boolean(opts.force),
      dryRun: Boolean(opts["dry-run"]),
      checkOnly: Boolean(opts.check),
      log: console.log,
    });
    schemaNeedsUpdate = schemaRes.anyUpdateAvailable;
  }

  if (opts.check && opts["exit-code"] && (utilityNeedsUpdate || schemaNeedsUpdate)) {
    return 10;
  }
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = 1;
  });
