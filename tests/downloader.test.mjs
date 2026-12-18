import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ensureSchemaForForm,
  ensureSchemas,
  ensureUtilityBundle,
  findLatestSchemaLinks,
  findLatestUtilityLink,
  getCachedSchemaPath,
  readSchemasManifest,
} from "../src/downloader.mjs";

function runChild(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "itr-validate.mjs");
const UPDATE_PATH = path.join(REPO_ROOT, "scripts", "update.mjs");

test("findLatestSchemaLinks and findLatestUtilityLink resolve URLs and pick highest version", () => {
  const html = `
    <a href="/iec/foportal/sites/default/files/2026-06/ITR-1_2026_Main_V1.0_0.json">ITR1 old</a>
    <a href="/iec/foportal/sites/default/files/2026-07/ITR-1_2026_Main_V1.1.json">ITR1 new</a>
    <a href="/iec/foportal/sites/default/files/2026-08/ITR-2_2026_Main_V1.2.json">ITR2</a>
    <a href="/iec/foportal/sites/default/files/2026-07/ITR-3_2026_Main_V1.1.json">ITR3</a>
    <a href="/iec/foportal/sites/default/files/2026-07/ITR-4_2026_Main_V1.1.json">ITR4</a>
    <a href="/iec/foportal/sites/default/files/2026-08/ITR-5_2026_Main_V1.1.json">ITR5</a>
    <a href="/iec/foportal/sites/default/files/2026-07/ITR-7_2026_Main_V0.1.json">ITR7</a>
    <a href="/iec/foportal/sites/default/files/2026-09/ITDe-Filing-2026-1.2.4.dmg_.zip">Util old</a>
    <a href="/iec/foportal/sites/default/files/2026-10/ITDe-Filing-2026-1.2.5.dmg_.zip">Util new</a>
    <a href="/iec/foportal/sites/default/files/2026-10/ITDe-Filing-2026_5-1.0.4.dmg_.zip">Util 5</a>
  `;

  const schemas = findLatestSchemaLinks(html, "2026");
  assert.equal(schemas.ITR1.version, "1.1");
  assert.equal(
    schemas.ITR1.url,
    "https://www.incometax.gov.in/iec/foportal/sites/default/files/2026-07/ITR-1_2026_Main_V1.1.json"
  );
  assert.equal(schemas.ITR2.version, "1.2");
  assert.equal(schemas.ITR5.version, "1.1");
  assert.equal(schemas.ITR7.version, "0.1");

  const util14 = findLatestUtilityLink(html, "2026", "1-4");
  assert.equal(util14.version, "1.2.5");
  const util5 = findLatestUtilityLink(html, "2026", "5");
  assert.equal(util5.version, "1.0.4");
});

test("ensureSchemas downloads, caches, checks updates, and cleans up invalid JSON", async () => {
  const schemaV11 = {
    $schema: "http://json-schema.org/draft-04/schema#",
    type: "object",
    required: ["ITR"],
    properties: { ITR: { type: "object", required: ["ITR4"] } },
  };
  const schemaV12 = {
    ...schemaV11,
    properties: { ITR: { type: "object", required: ["ITR4"] } },
  };

  const server = http.createServer((req, res) => {
    if (req.url === "/schemas/ITR-4_2026_Main_V1.1.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(schemaV11));
      return;
    }
    if (req.url === "/schemas/ITR-4_2026_Main_V1.2.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(schemaV12));
      return;
    }
    if (req.url === "/schemas/ITR-3_2026_Main_V1.0.json") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html>Not JSON</html>");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "itr-val-dl-"));

  try {
    const htmlV11 = `<a href="${base}/schemas/ITR-4_2026_Main_V1.1.json">ITR4</a>`;
    const htmlV12 = `<a href="${base}/schemas/ITR-4_2026_Main_V1.2.json">ITR4</a>`;
    const htmlBad = `<a href="${base}/schemas/ITR-3_2026_Main_V1.0.json">ITR3</a>`;

    const logs = [];
    const r1 = await ensureSchemas({
      extractedDir: tmpDir,
      ay: "2026",
      forms: ["ITR4"],
      html: htmlV11,
      log: (m) => logs.push(m),
    });
    assert.deepEqual(r1.updated, ["ITR4"]);
    assert.equal(r1.anyUpdateAvailable, true);

    const cachedPath = getCachedSchemaPath(tmpDir, "ITR4", "2026");
    assert.ok(fs.existsSync(cachedPath));
    const manifest = readSchemasManifest(tmpDir);
    assert.equal(manifest.schemas.ITR4_2026.version, "1.1");
    assert.ok(manifest.schemas.ITR4_2026.sha256);

    // Second run with same HTML -> up to date, nothing re-downloaded
    const r2 = await ensureSchemas({
      extractedDir: tmpDir,
      ay: "2026",
      forms: ["ITR4"],
      html: htmlV11,
      log: () => {},
    });
    assert.equal(r2.anyUpdateAvailable, false);
    assert.deepEqual(r2.updated, []);

    // checkOnly with V1.2 -> reports update available without overwriting V1.1
    const rCheck = await ensureSchemas({
      extractedDir: tmpDir,
      ay: "2026",
      forms: ["ITR4"],
      html: htmlV12,
      checkOnly: true,
      log: () => {},
    });
    assert.equal(rCheck.anyUpdateAvailable, true);
    assert.equal(readSchemasManifest(tmpDir).schemas.ITR4_2026.version, "1.1");

    // Actual upgrade to V1.2
    const rUp = await ensureSchemas({
      extractedDir: tmpDir,
      ay: "2026",
      forms: ["ITR4"],
      html: htmlV12,
      log: () => {},
    });
    assert.deepEqual(rUp.updated, ["ITR4"]);
    assert.equal(readSchemasManifest(tmpDir).schemas.ITR4_2026.version, "1.2");

    // Invalid JSON rejected and no leftover .tmp files
    await assert.rejects(
      () => ensureSchemas({ extractedDir: tmpDir, ay: "2026", forms: ["ITR3"], html: htmlBad, log: () => {} }),
      /JSON/i
    );
    const schemaFiles = fs.readdirSync(path.join(tmpDir, "schemas"));
    assert.equal(schemaFiles.some((f) => f.includes(".tmp-")), false);

    // ensureSchemaForForm works in offline mode once cached, fails clearly when missing
    const offlineOk = await ensureSchemaForForm({
      extractedDir: tmpDir,
      ay: "2026",
      form: "ITR4",
      offline: true,
      log: () => {},
    });
    assert.equal(offlineOk, cachedPath);

    await assert.rejects(
      () => ensureSchemaForForm({ extractedDir: tmpDir, ay: "2026", form: "ITR1", offline: true, log: () => {} }),
      /--offline/
    );

    // scripts/update.mjs --schemas-only CLI test using --html-file (async so in-process HTTP server can respond)
    const outDir2 = path.join(tmpDir, "u2");
    const htmlFile = path.join(tmpDir, "portal.html");
    fs.writeFileSync(htmlFile, htmlV11);
    const uCheck1 = await runChild(process.execPath, [
      UPDATE_PATH,
      "--schemas-only",
      "--suite",
      "1-4",
      "--html-file",
      htmlFile,
      "--output",
      outDir2,
      "--check",
      "--exit-code",
    ]);
    assert.equal(uCheck1.status, 10);

    const uRun = await runChild(process.execPath, [
      UPDATE_PATH,
      "--schemas-only",
      "--suite",
      "1-4",
      "--html-file",
      htmlFile,
      "--output",
      outDir2,
    ]);
    assert.equal(uRun.status, 0);

    const uCheck2 = await runChild(process.execPath, [
      UPDATE_PATH,
      "--schemas-only",
      "--suite",
      "1-4",
      "--html-file",
      htmlFile,
      "--output",
      outDir2,
      "--check",
      "--exit-code",
    ]);
    assert.equal(uCheck2.status, 0);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI --check-schema, --schema auto, and --offline work cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "itr-val-auto-"));
  try {
    assert.throws(
      () => ensureUtilityBundle({ extractedDir: tmpDir, ay: "2026", form: "ITR3", offline: true, updateScriptPath: UPDATE_PATH }),
      /--offline/
    );

    const docPath = path.join(tmpDir, "ret.json");
    fs.writeFileSync(
      docPath,
      JSON.stringify({
        ITR: { ITR4: { Form_ITR4: { AssessmentYear: "2026" } } },
      })
    );

    // Offline with missing cached schema fails cleanly with exit 2
    const missRun = spawnSync(
      process.execPath,
      [CLI_PATH, docPath, "--skip-engine", "--check-schema", "--extracted-dir", tmpDir, "--offline"],
      { encoding: "utf8" }
    );
    assert.equal(missRun.status, 2);
    assert.match(missRun.stderr, /--offline/);

    // Place cached schema under extractedDir/schemas/ITR4_2026.json
    const schemasDir = path.join(tmpDir, "schemas");
    fs.mkdirSync(schemasDir, { recursive: true });
    fs.writeFileSync(
      path.join(schemasDir, "ITR4_2026.json"),
      JSON.stringify({
        $schema: "http://json-schema.org/draft-04/schema#",
        type: "object",
        required: ["ITR"],
        properties: { ITR: { type: "object", required: ["ITR4"] } },
      })
    );

    for (const flagArgs of [["--check-schema"], ["--schema", "auto"]]) {
      const okRun = spawnSync(
        process.execPath,
        [CLI_PATH, docPath, "--skip-engine", ...flagArgs, "--extracted-dir", tmpDir, "--offline", "--json"],
        { encoding: "utf8" }
      );
      assert.equal(okRun.status, 0);
      const parsed = JSON.parse(okRun.stdout);
      assert.equal(parsed.check_counts.error, 0);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
