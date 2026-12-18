#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DOWNLOADS_URL = "https://www.incometax.gov.in/iec/foportal/downloads/income-tax-returns";
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function printHelp() {
  console.log(`Usage: node scripts/update.mjs [options]

Check for and extract newer ITDe-Filing validation bundles from the Indian ITD portal.

Options:
  --check                 Only check if a newer version is available (do not download/extract)
  --exit-code             With --check, exit 10 when an update is available (0 = up to date)
  --force                 Re-extract even if version matches extracted/manifest.json
  --dry-run               Print resolved download URL and version without writing files
  --ay <YYYY>             Assessment Year to track (default: 2026)
  --suite <1-4|5|6|7>     ITR utility suite (default: 1-4)
  --output <dir>          Target extracted dir (default: ${path.join(REPO_ROOT, "extracted")})
  --html-file <path>      Read portal downloads HTML from a local file instead of fetching
  --local-zip <path>      Extract directly from a local .dmg_.zip file
  -h, --help              Show this help message and exit

Examples:
  node scripts/update.mjs --check
  node scripts/update.mjs --check --exit-code --html-file ./itr_downloads.html
  node scripts/update.mjs --local-zip ./ITDe-Filing-2026-1.2.5.dmg_.zip --force
  node scripts/update.mjs --ay 2026 --suite 1-4`);
}

function parseSemver(ver) {
  return String(ver || "0.0.0")
    .split(".")
    .map((p) => Number.parseInt(p, 10) || 0);
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

function findLatestLink(html, ay, suite) {
  const suitePart = suite === "1-4" ? "" : `_${suite}`;
  const re = new RegExp(
    `href=["']([^"']*\\/ITDe-Filing-${ay}${suitePart}-([\\d.]+)\\.dmg_\\.zip)["']`,
    "gi"
  );
  let best = null;
  for (const m of html.matchAll(re)) {
    const href = m[1];
    const ver = m[2];
    const url = href.startsWith("http") ? href : new URL(href, DOWNLOADS_URL).toString();
    if (!best || compareSemver(ver, best.version) > 0) {
      best = { version: ver, url };
    }
  }
  return best;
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

async function fetchTextWithTimeout(url, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml,*/*" },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function downloadFile(url, destPath, timeoutMs = 120000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} downloading ${url}`);
    }
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(destPath));
  } finally {
    clearTimeout(timer);
  }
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
  const forms = opts.suite === "1-4" ? "ITR1,ITR2,ITR3,ITR4" : `ITR${opts.suite}`;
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
    const html = opts["html-file"]
      ? fs.readFileSync(path.resolve(opts["html-file"]), "utf8")
      : await fetchTextWithTimeout(DOWNLOADS_URL, 30000);
    latest = findLatestLink(html, opts.ay, opts.suite);
    if (!latest) {
      console.error(`ERROR: Could not find ITDe-Filing link for AY ${opts.ay} suite ${opts.suite}`);
      return 1;
    }
  }

  const needsUpdate = !currentVer || compareSemver(latest.version, currentVer) > 0;
  console.log(
    `AY ${opts.ay} (suite ${opts.suite}): installed=${currentVer ?? "none"}, latest=${latest.version}`
  );
  console.log(`Source: ${latest.url}`);

  if (opts.check) {
    if (needsUpdate) {
      console.log(`Update available: ${currentVer ?? "none"} -> ${latest.version}`);
      return opts["exit-code"] ? 10 : 0;
    }
    console.log(`Up to date at v${currentVer}.`);
    return 0;
  }

  if (!needsUpdate && !opts.force) {
    console.log(`Already up to date at v${currentVer}. Pass --force to re-extract.`);
    return 0;
  }

  if (opts["dry-run"]) {
    console.log(`[dry-run] Would extract ${latest.url} (${forms}) -> ${outputDir}`);
    return 0;
  }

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
        forms,
        "--version",
        latest.version,
        "--source-url",
        latest.url,
      ],
      { stdio: "inherit" }
    );
    console.log(`Updated extracted bundle to v${latest.version}.`);
    return 0;
  } finally {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = 1;
  });
