import fs from "node:fs";

import { finding, normStr, normUpper, toInt } from "./normalize.mjs";

function listFiles(dirPath) {
  if (!dirPath) return [];
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Unable to read --forms-dir (${dirPath}): ${err.message}`);
  }
  return entries.filter((e) => e.isFile()).map((e) => e.name);
}

export function checkCompanionForms(norm, { formsDir = null, prefill = null } = {}) {
  const out = [];
  const source = "companion-forms";
  const files = listFiles(formsDir);
  const raw = norm.raw;
  const fsObj = norm.filingStatus;
  const audit = norm.auditInfo || {};

  const triggers = [
    {
      name: "Form 67",
      needed:
        toInt(raw?.ScheduleTR1?.TotalTaxReliefOutsideIndia) > 0 ||
        norm.taxRelief.sec90 > 0 ||
        norm.taxRelief.sec91 > 0,
      path: "ScheduleTR1",
      reason: "foreign tax credit claimed u/s 90/90A/91",
      pattern: /form[-_\s]?67/i,
      prefillKey: "form67",
      ack: "",
    },
    {
      name: "Form 10E",
      needed: norm.taxRelief.sec89 > 0,
      path: "PartB_TTI/TaxRelief/Section89",
      reason: "arrears/salary relief claimed u/s 89",
      pattern: /form[-_\s]?10[-_\s]?e(?![a-z])/i,
      prefillKey: "form10E",
      ack: "",
    },
    {
      name: "Form 10-IEA",
      needed:
        normUpper(fsObj?.F10IEACurrAYOldRegime) === "Y" ||
        normUpper(fsObj?.F10IEACurrAYNewRegime) === "Y",
      path: "FilingStatus/Form10IEA",
      reason: "current-year 115BAC(6) regime opt-out/re-entry declared",
      pattern: /form[-_\s]?10[-_\s]?iea/i,
      prefillKey: "Form10IEA",
      ack: normStr(fsObj?.F10IEAAckNoCurrAYOldTax || fsObj?.F10IEAAckNoCurrAYNewTax),
    },
    {
      name: "Form 3CA-3CD / 3CB-3CD",
      needed:
        normUpper(audit?.LiableSec44ABflg) === "Y" ||
        normUpper(audit?.AccountAuditFlag) === "Y",
      path: "PartA_GEN2/AuditInfo",
      reason: "tax audit u/s 44AB flagged 'Y'",
      pattern: /3c[ab].*3cd|3cd/i,
      prefillKey: "form3CD",
      ack: normStr(audit?.AckNum44AB),
    },
    {
      name: "Form 3CEB",
      needed: normUpper(audit?.LiableSec92Eflg) === "Y",
      path: "PartA_GEN2/AuditInfo/LiableSec92Eflg",
      reason: "transfer pricing report u/s 92E flagged 'Y'",
      pattern: /3ceb/i,
      prefillKey: "form3CE",
      ack: "",
    },
    {
      name: "Form 29C",
      needed: toInt(raw?.ScheduleAMT?.TaxSection115JC) > 0,
      path: "ScheduleAMT",
      reason: "AMT tax u/s 115JC computed",
      pattern: /29c/i,
      prefillKey: "form29b",
      ack: "",
    },
    {
      name: "Form 56F",
      needed: toInt(raw?.Schedule10AA?.TotalDeductUs10AA ?? raw?.Schedule10AA?.DeductUs10AA) > 0,
      path: "Schedule10AA",
      reason: "SEZ deduction u/s 10AA claimed",
      pattern: /56f/i,
      prefillKey: "form56F",
      ack: "",
    },
    {
      name: "Form 10CCB",
      needed: Boolean(raw?.Schedule80_IA || raw?.Schedule80_IB || raw?.Schedule80_IC),
      path: "Schedule80_IA/IB/IC",
      reason: "profit-linked deduction u/s 80-IA/IB/IC schedule present",
      pattern: /10ccb/i,
      prefillKey: "form10CCB",
      ack: "",
    },
    {
      name: "Form 10DA",
      needed: Boolean(raw?.Schedule80JJAA),
      path: "Schedule80JJAA",
      reason: "deduction u/s 80JJAA schedule present",
      pattern: /10da/i,
      prefillKey: "form10DA",
      ack: "",
    },
  ];

  for (const t of triggers) {
    if (!t.needed) continue;
    const evidence = [];
    if (t.ack) evidence.push(`ack #${t.ack} in ITR`);
    if (prefill && prefill[t.prefillKey] != null) evidence.push(`present in prefill (${t.prefillKey})`);
    const matchedFiles = files.filter((f) => t.pattern.test(f));
    if (matchedFiles.length > 0) evidence.push(`matched file(s) in --forms-dir`);

    if (evidence.length > 0) {
      out.push(
        finding({
          severity: "info",
          source,
          code: "COMPANION_FORM_CONFIRMED",
          path: t.path,
          message: `${t.name} required (${t.reason}) — confirmed via ${evidence.join("; ")}.`,
        })
      );
    } else {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "COMPANION_FORM_REQUIRED",
          path: t.path,
          message: `${t.name} is required (${t.reason}); ensure it is filed and e-verified before or with the return.`,
        })
      );
    }
  }

  return out;
}
