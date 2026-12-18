import { finding } from "./normalize.mjs";

const SUMMARY_ROOTS = [
  "PartB-TI",
  "PartB_TTI",
  "ITR1_IncomeDeductions",
  "ITR1_TaxComputation",
  "IncomeDeductions",
  "TaxComputation",
  "TaxPaid",
  "Refund",
  "ScheduleBP",
  "ScheduleOS",
  "Schedule112A",
  "LTCG112A",
];

const HEADLINE_TOTALS = new Set([
  "TotalIncome",
  "GrossTotalIncome",
  "GrossTotIncome",
  "TotalTaxPayable",
  "TotalTaxLiability",
  "NetTaxLiability",
  "Rebate87A",
  "EducationCess",
  "TotalSurcharge",
  "TotalIntrstPay",
  "IntrstPayUs234A",
  "IntrstPayUs234B",
  "IntrstPayUs234C",
  "LateFilingFee234F",
  "TotTaxPlusIntrstPay",
  "AggregateTaxInterestLiability",
  "TotalTaxesPaid",
  "BalTaxPayable",
  "RefundDue",
]);

function walkDiff(inp, comp, curPath, keyName, out) {
  if (comp === null || comp === undefined) return;

  if (typeof comp === "number" && Number.isFinite(comp)) {
    if (typeof inp === "number" && Number.isFinite(inp)) {
      const diff = Math.round(comp) - Math.round(inp);
      if (Math.abs(diff) >= 1) {
        const sign = diff > 0 ? `+${diff.toLocaleString("en-IN")}` : diff.toLocaleString("en-IN");
        const interestNote = /IntrstPay|234[ABC]/i.test(curPath)
          ? " (note: §234A/B/C interest depends on current system date)"
          : "";
        out.push(
          finding({
            severity: "warning",
            source: "computed-diff",
            code: "COMPUTED_DIFF",
            path: curPath,
            message: `Declared ₹${Math.round(inp).toLocaleString("en-IN")} vs utility-computed ₹${Math.round(comp).toLocaleString("en-IN")} (diff ${sign})${interestNote}.`,
          })
        );
      }
    } else if ((inp === undefined || inp === null) && HEADLINE_TOTALS.has(keyName) && Math.abs(comp) >= 1) {
      out.push(
        finding({
          severity: "info",
          source: "computed-diff",
          code: "COMPUTED_OMITTED_TOTAL",
          path: curPath,
          message: `Key absent from input JSON; utility computed ₹${Math.round(comp).toLocaleString("en-IN")}.`,
        })
      );
    }
    return;
  }

  if (Array.isArray(comp)) {
    if (!Array.isArray(inp)) return;
    const len = Math.min(inp.length, comp.length);
    for (let i = 0; i < len; i++) {
      walkDiff(inp[i], comp[i], `${curPath}/${i}`, keyName, out);
    }
    return;
  }

  if (typeof comp === "object") {
    const inpObj = inp && typeof inp === "object" && !Array.isArray(inp) ? inp : undefined;
    for (const k of Object.keys(comp)) {
      const childPath = `${curPath}/${k}`;
      if (inpObj && Object.hasOwn(inpObj, k)) {
        walkDiff(inpObj[k], comp[k], childPath, k, out);
      } else if (HEADLINE_TOTALS.has(k) || (typeof comp[k] === "object" && comp[k] !== null)) {
        walkDiff(undefined, comp[k], childPath, k, out);
      }
    }
  }
}

export function diffComputed(inputDoc, computedDoc, form) {
  const out = [];
  const source = "computed-diff";
  const compForm = computedDoc?.ITR?.[form];
  const inpForm = inputDoc?.ITR?.[form];

  if (!compForm || typeof compForm !== "object") {
    out.push(
      finding({
        severity: "info",
        source,
        code: "COMPUTED_DIFF_UNAVAILABLE",
        path: "",
        message: "Utility-computed JSON is unavailable (re-run without --skip-engine to compare computed totals).",
      })
    );
    return out;
  }

  for (const rootKey of SUMMARY_ROOTS) {
    if (!Object.hasOwn(compForm, rootKey) && !Object.hasOwn(inpForm || {}, rootKey)) continue;
    walkDiff(inpForm?.[rootKey], compForm[rootKey], rootKey, rootKey, out);
  }

  return out;
}
