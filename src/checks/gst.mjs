import fs from "node:fs";
import path from "node:path";

import {
  approxDiff,
  finding,
  normUpper,
  readJsonFile,
  toNum,
} from "./normalize.mjs";

function sumItmsTxval(items) {
  let sum = 0;
  for (const it of Array.isArray(items) ? items : []) {
    sum += toNum(it?.itm_det?.txval ?? it?.txval);
  }
  return sum;
}

function sumGstr1Turnover(data) {
  let total = 0;
  let hasInvoiceTables = false;

  if (Array.isArray(data?.b2b)) {
    hasInvoiceTables = true;
    for (const party of data.b2b) {
      for (const inv of Array.isArray(party?.inv) ? party.inv : []) {
        total += sumItmsTxval(inv?.itms);
      }
    }
  }
  if (Array.isArray(data?.b2cl)) {
    hasInvoiceTables = true;
    for (const grp of data.b2cl) {
      for (const inv of Array.isArray(grp?.inv) ? grp.inv : []) {
        total += sumItmsTxval(inv?.itms);
      }
    }
  }
  if (Array.isArray(data?.b2cs)) {
    hasInvoiceTables = true;
    for (const row of data.b2cs) {
      total += toNum(row?.txval);
    }
  }
  if (Array.isArray(data?.exp)) {
    hasInvoiceTables = true;
    for (const expGrp of data.exp) {
      for (const inv of Array.isArray(expGrp?.inv) ? expGrp.inv : []) {
        total += sumItmsTxval(inv?.itms);
      }
    }
  }
  if (Array.isArray(data?.cdnr)) {
    hasInvoiceTables = true;
    for (const party of data.cdnr) {
      for (const nt of Array.isArray(party?.nt) ? party.nt : []) {
        const sign = normUpper(nt?.ntty) === "C" ? -1 : 1;
        total += sign * sumItmsTxval(nt?.itms);
      }
    }
  }
  if (Array.isArray(data?.cdnur)) {
    hasInvoiceTables = true;
    for (const nt of data.cdnur) {
      const sign = normUpper(nt?.ntty) === "C" ? -1 : 1;
      total += sign * sumItmsTxval(nt?.itms);
    }
  }
  if (data?.nil && Array.isArray(data.nil.inv)) {
    hasInvoiceTables = true;
    for (const row of data.nil.inv) {
      total += toNum(row?.nil_amt) + toNum(row?.expt_amt) + toNum(row?.ngsup_amt);
    }
  }

  if (!hasInvoiceTables && data?.hsn && typeof data.hsn === "object") {
    for (const arr of [data.hsn.hsn_b2b, data.hsn.hsn_b2c, data.hsn.data]) {
      for (const row of Array.isArray(arr) ? arr : []) {
        total += toNum(row?.txval);
      }
    }
  }

  return Math.round(total);
}

function sumGstr3bTurnover(data) {
  const sup = data?.sup_details;
  if (!sup || typeof sup !== "object") return null;
  const total =
    toNum(sup.osup_det?.txval) +
    toNum(sup.osup_zero?.txval) +
    toNum(sup.osup_nil_exmp?.txval) +
    toNum(sup.osup_nongst?.txval);
  return Math.round(total);
}

function detectGstKind(data, forcedKind) {
  if (data?.sup_details && typeof data.sup_details === "object") return "gstr3b";
  if (forcedKind === "gstr3b" && !data?.b2b && !data?.exp && !data?.b2cs && !data?.hsn) return "gstr3b";
  const hasGstr1Key = ["b2b", "b2cl", "b2cs", "exp", "cdnr", "cdnur", "nil", "hsn"].some((k) =>
    Object.hasOwn(data || {}, k)
  );
  if (hasGstr1Key) return "gstr1";
  return forcedKind || null;
}

export function loadGstFiles(paths, forcedKind = null) {
  const fileEntries = [];
  for (const p of Array.isArray(paths) ? paths : [paths]) {
    if (!p) continue;
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      const files = fs
        .readdirSync(p)
        .filter((f) => f.toLowerCase().endsWith(".json"))
        .filter((f) => !/errorreport|_r2b/i.test(f))
        .sort();
      for (const f of files) {
        fileEntries.push(path.join(p, f));
      }
    } else {
      fileEntries.push(p);
    }
  }

  const byKey = new Map();
  let duplicates = 0;

  for (const fpPath of fileEntries) {
    const data = readJsonFile(fpPath, "GST JSON");
    const kind = detectGstKind(data, forcedKind);
    if (!kind) continue;

    const gstin = normUpper(data?.gstin || "UNKNOWN");
    const fp = normUpper(data?.fp || path.basename(fpPath));
    let turnover = 0;
    if (kind === "gstr3b") {
      const t = sumGstr3bTurnover(data);
      if (t === null) continue;
      turnover = t;
    } else {
      turnover = sumGstr1Turnover(data);
    }

    const dedupKey = `${kind}:${gstin}:${fp}`;
    if (byKey.has(dedupKey)) duplicates += 1;
    byKey.set(dedupKey, { kind, gstin, fp, turnover });
  }

  const gstr1 = [...byKey.values()].filter((r) => r.kind === "gstr1");
  const gstr3b = [...byKey.values()].filter((r) => r.kind === "gstr3b");
  return { gstr1, gstr3b, duplicates };
}

function aggregateByGstin(records) {
  const byGstin = new Map();
  for (const r of records) {
    byGstin.set(r.gstin, (byGstin.get(r.gstin) || 0) + r.turnover);
  }
  return byGstin;
}

export function checkGst(norm, gstData) {
  const out = [];
  const source = "gst";

  if (gstData.duplicates > 0) {
    out.push(
      finding({
        severity: "info",
        source,
        code: "GST_DUPLICATE_PERIODS",
        path: "ScheduleGST",
        message: `${gstData.duplicates} duplicate GST return period(s) were deduplicated by (form, GSTIN, period).`,
      })
    );
  }

  const retByGstin = new Map();
  for (const row of norm.business.gstRows) {
    if (!row.gstin) continue;
    retByGstin.set(row.gstin, (retByGstin.get(row.gstin) || 0) + row.amount);
  }

  for (const [kind, records] of [
    ["gstr1", gstData.gstr1],
    ["gstr3b", gstData.gstr3b],
  ]) {
    if (records.length === 0) continue;
    const label = kind.toUpperCase();
    const byGstin = aggregateByGstin(records);

    if (records.length < 4) {
      out.push(
        finding({
          severity: "info",
          source,
          code: `${label}_PARTIAL_PERIODS`,
          path: "ScheduleGST",
          message: `Only ${records.length} ${label} period(s) loaded; pass all FY monthly/quarterly JSONs for a full-year tie-out.`,
        })
      );
    }

    for (const [gstin, gstTotal] of byGstin) {
      if (gstin === "UNKNOWN") continue;
      if (!retByGstin.has(gstin)) {
        out.push(
          finding({
            severity: "warning",
            source,
            code: `${label}_GSTIN_MISSING_IN_ITR`,
            path: "ScheduleGST",
            message: `GSTIN ${gstin} has ₹${gstTotal.toLocaleString("en-IN")} ${label} outward turnover, but is absent from return ScheduleGST.`,
          })
        );
        continue;
      }
      const retAmt = retByGstin.get(gstin);
      if (approxDiff(retAmt, gstTotal, 10)) {
        out.push(
          finding({
            severity: "warning",
            source,
            code: `${label}_TURNOVER_MISMATCH`,
            path: "ScheduleGST",
            message: `GSTIN ${gstin}: return ScheduleGST ₹${retAmt.toLocaleString("en-IN")} vs ${label} outward turnover ₹${gstTotal.toLocaleString("en-IN")}.`,
          })
        );
      }
    }

    const totalGst = [...byGstin.values()].reduce((s, v) => s + v, 0);
    if (norm.business.grossReceipts > 0 && totalGst > norm.business.grossReceipts + 10) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: `${label}_EXCEEDS_GROSS_RECEIPTS`,
          path: "ScheduleBP",
          message: `${label} outward taxable turnover (₹${totalGst.toLocaleString("en-IN")}) exceeds ITR business gross receipts (₹${norm.business.grossReceipts.toLocaleString("en-IN")}).`,
        })
      );
    }
  }

  // Compare GSTR-1 vs GSTR-3B if both provided
  if (gstData.gstr1.length > 0 && gstData.gstr3b.length > 0) {
    const g1 = aggregateByGstin(gstData.gstr1);
    const g3 = aggregateByGstin(gstData.gstr3b);
    for (const gstin of new Set([...g1.keys(), ...g3.keys()])) {
      const a = g1.get(gstin) || 0;
      const b = g3.get(gstin) || 0;
      if (approxDiff(a, b, 10)) {
        out.push(
          finding({
            severity: "warning",
            source,
            code: "GSTR1_VS_GSTR3B_MISMATCH",
            path: "ScheduleGST",
            message: `GSTIN ${gstin}: GSTR-1 turnover (₹${a.toLocaleString("en-IN")}) differs from GSTR-3B turnover (₹${b.toLocaleString("en-IN")}).`,
          })
        );
      }
    }
  }

  return out;
}
