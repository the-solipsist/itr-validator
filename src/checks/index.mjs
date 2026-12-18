import fs from "node:fs";

import { checkAIS, checkTIS, parseAIS, parseTIS } from "./ais_tis.mjs";
import { diffComputed } from "./computed_diff.mjs";
import { checkOrigITR, checkPrevITR } from "./continuity.mjs";
import { check26AS, parse26AS } from "./form26as.mjs";
import { checkCompanionForms } from "./forms.mjs";
import { checkGst, loadGstFiles } from "./gst.mjs";
import { normalizeITR, readJsonFile } from "./normalize.mjs";
import { checkPrefill } from "./prefill.mjs";
import { checkSchema } from "./schema.mjs";

export {
  checkAIS,
  checkCompanionForms,
  checkGst,
  checkOrigITR,
  checkPrefill,
  checkPrevITR,
  checkSchema,
  checkTIS,
  check26AS,
  diffComputed,
  loadGstFiles,
  normalizeITR,
  parseAIS,
  parseTIS,
  parse26AS,
};

function detectOtherFormAndAy(doc) {
  const itr = doc?.ITR;
  if (!itr || typeof itr !== "object") {
    throw new Error("Reference ITR JSON missing top-level 'ITR' object.");
  }
  const matched = ["ITR1", "ITR2", "ITR3", "ITR4", "ITR5", "ITR6", "ITR7"].filter((k) =>
    Object.hasOwn(itr, k)
  );
  if (matched.length !== 1) {
    throw new Error(`Cannot uniquely auto-detect reference ITR form from keys [${Object.keys(itr).join(", ")}].`);
  }
  const form = matched[0];
  const ay = String(itr[form]?.[`Form_${form}`]?.AssessmentYear || "");
  return { form, ay };
}

export function runOptionalChecks(doc, { form, ay, computedDoc = null, options = {} } = {}) {
  const findings = [];
  const norm = normalizeITR(doc, form, ay);

  let prefillData = null;
  if (options.prefillPath) {
    prefillData = readJsonFile(options.prefillPath, "prefill JSON");
    findings.push(...checkPrefill(norm, prefillData));
  }

  if (options.form26asPath) {
    let raw26as;
    try {
      raw26as = fs.readFileSync(options.form26asPath, "utf8");
    } catch (err) {
      throw new Error(`Unable to read Form 26AS file (${options.form26asPath}): ${err.message}`);
    }
    findings.push(...check26AS(norm, parse26AS(raw26as)));
  }

  if (options.aisPath) {
    const aisJson = readJsonFile(options.aisPath, "AIS JSON");
    findings.push(...checkAIS(norm, parseAIS(aisJson)));
  }

  if (options.tisPath) {
    const tisJson = readJsonFile(options.tisPath, "TIS JSON");
    findings.push(...checkTIS(norm, parseTIS(tisJson)));
  }

  const gstPaths = options.gstPaths || [];
  const gstr1Paths = options.gstr1Paths || [];
  const gstr3bPaths = options.gstr3bPaths || [];
  if (gstPaths.length > 0 || gstr1Paths.length > 0 || gstr3bPaths.length > 0) {
    const combined = { gstr1: [], gstr3b: [], duplicates: 0 };
    const merge = (loaded) => {
      combined.gstr1.push(...loaded.gstr1);
      combined.gstr3b.push(...loaded.gstr3b);
      combined.duplicates += loaded.duplicates;
    };
    if (gstPaths.length > 0) merge(loadGstFiles(gstPaths, null));
    if (gstr1Paths.length > 0) merge(loadGstFiles(gstr1Paths, "gstr1"));
    if (gstr3bPaths.length > 0) merge(loadGstFiles(gstr3bPaths, "gstr3b"));
    findings.push(...checkGst(norm, combined));
  }

  if (options.prevItrPath) {
    const prevDoc = readJsonFile(options.prevItrPath, "previous-year ITR JSON");
    const prevMeta = detectOtherFormAndAy(prevDoc);
    const prevNorm = normalizeITR(prevDoc, prevMeta.form, prevMeta.ay);
    findings.push(...checkPrevITR(norm, prevNorm));
  }

  if (options.origItrPath) {
    const origDoc = readJsonFile(options.origItrPath, "original ITR JSON");
    const origMeta = detectOtherFormAndAy(origDoc);
    const origNorm = normalizeITR(origDoc, origMeta.form, origMeta.ay);
    findings.push(...checkOrigITR(norm, origNorm));
  }

  if (options.schemaPath) {
    const schemaJson = readJsonFile(options.schemaPath, "ITR JSON schema");
    findings.push(...checkSchema(doc, schemaJson, { maxErrors: options.maxSchemaErrors || 200 }));
  }

  if (options.companionForms || options.formsDir) {
    findings.push(
      ...checkCompanionForms(norm, {
        formsDir: options.formsDir || null,
        prefill: prefillData,
      })
    );
  }

  if (options.diffComputed) {
    findings.push(...diffComputed(doc, computedDoc, form));
  }

  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) {
    if (Object.hasOwn(counts, f.severity)) counts[f.severity] += 1;
  }

  return { findings, counts };
}
