import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const DOWNLOADS_URL = "https://www.incometax.gov.in/iec/foportal/downloads/income-tax-returns";
export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function parseSemver(ver) {
  return String(ver || "0.0.0")
    .replace(/_/g, ".")
    .split(".")
    .map((p) => Number.parseInt(p, 10) || 0);
}

export function compareSemver(a, b) {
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

export function suiteForms(suite) {
  return String(suite) === "1-4" ? ["ITR1", "ITR2", "ITR3", "ITR4"] : [`ITR${suite}`];
}

export function formToSuite(form) {
  const n = Number.parseInt(String(form || "").replace(/\D+/g, ""), 10);
  if (n >= 5 && n <= 7) return String(n);
  return "1-4";
}

export function findLatestUtilityLink(html, ay, suite, baseUrl = DOWNLOADS_URL) {
  const suitePart = String(suite) === "1-4" ? "" : `_${suite}`;
  const re = new RegExp(
    `href=["']([^"']*\\/ITDe-Filing-${ay}${suitePart}-([\\d.]+)\\.dmg_\\.zip)["']`,
    "gi"
  );
  let best = null;
  for (const m of String(html || "").matchAll(re)) {
    const href = m[1];
    const ver = m[2];
    const url = href.startsWith("http") ? href : new URL(href, baseUrl).toString();
    if (!best || compareSemver(ver, best.version) > 0) {
      best = { version: ver, url };
    }
  }
  return best;
}

export function findLatestSchemaLinks(html, ay, baseUrl = DOWNLOADS_URL) {
  const re = new RegExp(
    `href=["']([^"']*\\/ITR-?([1-7])_${ay}_Main_V([\\d._]+)\\.json)["']`,
    "gi"
  );
  const bestByForm = {};
  for (const m of String(html || "").matchAll(re)) {
    const href = m[1];
    const formNum = m[2];
    const ver = m[3];
    const form = `ITR${formNum}`;
    const url = href.startsWith("http") ? href : new URL(href, baseUrl).toString();
    const filename = path.posix.basename(new URL(url).pathname);
    if (!bestByForm[form] || compareSemver(ver, bestByForm[form].version) > 0) {
      bestByForm[form] = {
        form,
        ay: String(ay),
        version: ver,
        filename,
        url,
      };
    }
  }
  return bestByForm;
}

export async function fetchPortalHtml({ htmlFile = null, url = DOWNLOADS_URL, timeoutMs = 30000 } = {}) {
  if (htmlFile) {
    return fs.readFileSync(path.resolve(htmlFile), "utf8");
  }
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

export async function downloadFile(url, destPath, { timeoutMs = 120000, expectJson = false } = {}) {
  const resolved = path.resolve(destPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}`;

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
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));
    const buf = fs.readFileSync(tmpPath);
    if (expectJson) {
      JSON.parse(buf.toString("utf8"));
    }
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    fs.renameSync(tmpPath, resolved);
    return { bytes: buf.length, sha256 };
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function getSchemasDir(extractedDir) {
  return path.join(path.resolve(extractedDir), "schemas");
}

export function getCachedSchemaPath(extractedDir, form, ay) {
  return path.join(getSchemasDir(extractedDir), `${String(form).toUpperCase()}_${ay}.json`);
}

export function readSchemasManifest(extractedDir) {
  const mp = path.join(getSchemasDir(extractedDir), "manifest.json");
  if (!fs.existsSync(mp)) return { schemas: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(mp, "utf8"));
    if (parsed && typeof parsed.schemas === "object" && parsed.schemas !== null) {
      return parsed;
    }
  } catch {
    // ignore corrupt manifest
  }
  return { schemas: {} };
}

export function writeSchemasManifest(extractedDir, manifest) {
  const dir = getSchemasDir(extractedDir);
  fs.mkdirSync(dir, { recursive: true });
  const mp = path.join(dir, "manifest.json");
  fs.writeFileSync(mp, JSON.stringify(manifest, null, 2) + "\n", "utf8");
}

export async function ensureSchemas({
  extractedDir,
  ay = "2026",
  forms = ["ITR1", "ITR2", "ITR3", "ITR4"],
  html = null,
  htmlFile = null,
  baseUrl = DOWNLOADS_URL,
  force = false,
  dryRun = false,
  checkOnly = false,
  log = console.log,
} = {}) {
  const portalHtml = html ?? (await fetchPortalHtml({ htmlFile, url: baseUrl }));
  const links = findLatestSchemaLinks(portalHtml, ay, baseUrl);
  const manifest = readSchemasManifest(extractedDir);
  let anyUpdateAvailable = false;
  const updated = [];
  const results = [];

  for (const rawForm of forms) {
    const form = String(rawForm).toUpperCase();
    const key = `${form}_${ay}`;
    const remote = links[form];
    const destPath = getCachedSchemaPath(extractedDir, form, ay);

    if (!remote) {
      log(`Schema ${form} (AY ${ay}): not found on portal downloads page`);
      results.push({ form, ay: String(ay), status: "not-found" });
      continue;
    }

    const installed = manifest.schemas[key];
    const existsOnDisk = fs.existsSync(destPath);
    const needsUpdate =
      Boolean(force) ||
      !existsOnDisk ||
      !installed ||
      compareSemver(remote.version, installed.version) > 0;

    const installedLabel = existsOnDisk && installed?.version ? `V${installed.version}` : existsOnDisk ? "cached" : "none";
    log(`Schema ${form} (AY ${ay}): installed=${installedLabel}, latest=V${remote.version}`);

    if (needsUpdate) anyUpdateAvailable = true;

    if (checkOnly) {
      results.push({
        form,
        ay: String(ay),
        status: needsUpdate ? "update-available" : "up-to-date",
        version: remote.version,
        url: remote.url,
      });
      continue;
    }

    if (!needsUpdate) {
      results.push({ form, ay: String(ay), status: "up-to-date", version: installed.version, path: destPath });
      continue;
    }

    if (dryRun) {
      log(`[dry-run] Would download ${remote.url} -> ${destPath}`);
      results.push({ form, ay: String(ay), status: "dry-run", version: remote.version, url: remote.url });
      continue;
    }

    log(`Downloading schema ${remote.filename} -> ${destPath}`);
    const { bytes, sha256 } = await downloadFile(remote.url, destPath, { expectJson: true });
    manifest.schemas[key] = {
      form,
      ay: String(ay),
      version: remote.version,
      filename: remote.filename,
      file: path.basename(destPath),
      url: remote.url,
      bytes,
      sha256,
      downloaded_at: new Date().toISOString(),
    };
    writeSchemasManifest(extractedDir, manifest);
    updated.push(form);
    results.push({ form, ay: String(ay), status: "updated", version: remote.version, path: destPath });
  }

  return { anyUpdateAvailable, updated, results };
}

export async function ensureSchemaForForm({
  extractedDir,
  ay = "2026",
  form,
  offline = false,
  html = null,
  htmlFile = null,
  baseUrl = DOWNLOADS_URL,
  log = console.error,
} = {}) {
  const normForm = String(form).toUpperCase();
  const destPath = getCachedSchemaPath(extractedDir, normForm, ay);
  if (fs.existsSync(destPath)) {
    return destPath;
  }
  if (offline) {
    throw new Error(
      `Cached CBDT schema not found at ${destPath} (running in --offline mode). Run 'npm run update:schemas' or pass --schema <file>.`
    );
  }
  log(`Auto-downloading CBDT JSON Schema for ${normForm} (AY ${ay})...`);
  await ensureSchemas({
    extractedDir,
    ay,
    forms: [normForm],
    html,
    htmlFile,
    baseUrl,
    log,
  });
  if (!fs.existsSync(destPath)) {
    throw new Error(`Could not obtain CBDT JSON Schema for ${normForm} (AY ${ay}) from ${baseUrl}. Pass --schema <file>.`);
  }
  return destPath;
}

export function hasExtractedEngine(extractedDir, form) {
  const dir = path.resolve(extractedDir);
  return (
    fs.existsSync(path.join(dir, "core.js")) &&
    fs.existsSync(path.join(dir, "lookups.js")) &&
    fs.existsSync(path.join(dir, `${String(form).toLowerCase()}.js`))
  );
}

export function ensureUtilityBundle({
  extractedDir,
  ay = "2026",
  form,
  offline = false,
  updateScriptPath,
  log = console.error,
} = {}) {
  if (hasExtractedEngine(extractedDir, form)) return;
  if (offline) {
    throw new Error(
      `Extracted ITDe-Filing bundle missing for ${form} in ${path.resolve(extractedDir)} (running in --offline mode). Run 'npm run update' or pass --skip-engine.`
    );
  }
  const suite = formToSuite(form);
  log(`Extracted ITDe-Filing bundle missing for ${form}; auto-downloading suite ${suite} (AY ${ay})...`);
  const res = execFileSync(
    process.execPath,
    [updateScriptPath, "--ay", String(ay), "--suite", suite, "--output", path.resolve(extractedDir), "--no-schemas"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  if (res && res.trim()) {
    for (const line of res.trim().split(/\r?\n/)) {
      log(line);
    }
  }
}
