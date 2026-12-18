import { finding, normStr, normUpper, toInt } from "./normalize.mjs";

const CFL_FIELDS = [
  "TotalHPPTILossCF",
  "BusLossOthThanSpecLossCF",
  "LossFrmSpecBusCF",
  "LossFrmSpecifiedBusCF",
  "TotalSTCGPTILossCF",
  "TotalLTCGPTILossCF",
  "OthSrcLossRaceHorseCF",
];

function collectForeignAccounts(scheduleFA) {
  const accounts = new Set();
  if (!scheduleFA || typeof scheduleFA !== "object") return accounts;
  for (const row of Array.isArray(scheduleFA.DetailsForiegnBank) ? scheduleFA.DetailsForiegnBank : []) {
    const num = normStr(row?.ForeignAccountNumber);
    if (num) accounts.add(`Bank:${num}`);
  }
  for (const row of Array.isArray(scheduleFA.DtlsForeignCustodialAcc) ? scheduleFA.DtlsForeignCustodialAcc : []) {
    const num = normStr(row?.AccountNumber);
    if (num) accounts.add(`Custodial:${num}`);
  }
  return accounts;
}

export function checkOrigITR(norm, origNorm) {
  const out = [];
  const source = "orig-itr";

  if (norm.personalInfo.pan && origNorm.personalInfo.pan && norm.personalInfo.pan !== origNorm.personalInfo.pan) {
    out.push(
      finding({
        severity: "error",
        source,
        code: "ORIG_PAN_MISMATCH",
        path: "PersonalInfo/PAN",
        message: `Return PAN ${norm.personalInfo.pan} does not match original return PAN ${origNorm.personalInfo.pan}.`,
      })
    );
  }

  if (norm.ay !== origNorm.ay) {
    out.push(
      finding({
        severity: "error",
        source,
        code: "ORIG_AY_MISMATCH",
        path: `Form_${norm.form}/AssessmentYear`,
        message: `Assessment year ${norm.ay} does not match original return AY ${origNorm.ay}.`,
      })
    );
  }

  const sec = norm.filingStatus.returnFileSec;
  if (sec !== 17 && sec !== 21) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "ORIG_NOT_REVISED_SECTION",
        path: "FilingStatus/ReturnFileSec",
        message: `--orig-itr was supplied, but ReturnFileSec is ${sec || "missing"} (expected 17 for revised u/s 139(5) or 21 for updated u/s 139(8A)).`,
      })
    );
  }

  if (sec === 17) {
    const recNo = norm.filingStatus.receiptNo;
    const origDate = norm.filingStatus.origRetFiledDate;
    if (!recNo) {
      out.push(
        finding({
          severity: "error",
          source,
          code: "ORIG_RECEIPT_NO_MISSING",
          path: "FilingStatus/ReceiptNo",
          message: `Revised return (ReturnFileSec 17) requires FilingStatus.ReceiptNo from the original return.`,
        })
      );
    } else if (!/^\d{15}$/.test(recNo)) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "ORIG_RECEIPT_NO_FORMAT",
          path: "FilingStatus/ReceiptNo",
          message: `FilingStatus.ReceiptNo '${recNo}' is not a standard 15-digit acknowledgement number.`,
        })
      );
    } else if (origNorm.filingStatus.receiptNo && recNo !== origNorm.filingStatus.receiptNo) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "ORIG_RECEIPT_NO_DIFFERS",
          path: "FilingStatus/ReceiptNo",
          message: `FilingStatus.ReceiptNo (${recNo}) differs from ReceiptNo stored inside original JSON (${origNorm.filingStatus.receiptNo}).`,
        })
      );
    }

    if (!origDate) {
      out.push(
        finding({
          severity: "error",
          source,
          code: "ORIG_FILING_DATE_MISSING",
          path: "FilingStatus/OrigRetFiledDate",
          message: `Revised return (ReturnFileSec 17) requires FilingStatus.OrigRetFiledDate.`,
        })
      );
    }
  }

  if (norm.form !== origNorm.form) {
    out.push(
      finding({
        severity: "info",
        source,
        code: "ORIG_FORM_CHANGED",
        path: "FilingStatus",
        message: `Revised return switches form from ${origNorm.form} to ${norm.form} (allowed u/s 139(5)).`,
      })
    );
  }

  return out;
}

export function checkPrevITR(norm, prevNorm) {
  const out = [];
  const source = "prev-itr";

  if (norm.personalInfo.pan && prevNorm.personalInfo.pan && norm.personalInfo.pan !== prevNorm.personalInfo.pan) {
    out.push(
      finding({
        severity: "error",
        source,
        code: "PREV_PAN_MISMATCH",
        path: "PersonalInfo/PAN",
        message: `Return PAN ${norm.personalInfo.pan} does not match prior-year PAN ${prevNorm.personalInfo.pan}.`,
      })
    );
  }

  const ayDiff = Number(norm.ay) - Number(prevNorm.ay);
  if (Number.isFinite(ayDiff) && ayDiff !== 1) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "PREV_AY_NOT_CONSECUTIVE",
        path: `Form_${norm.form}/AssessmentYear`,
        message: `Prior return AY (${prevNorm.ay}) is not immediately preceding current AY (${norm.ay}).`,
      })
    );
  }

  // ScheduleCFL brought-forward losses vs prior-year carried-forward losses
  const prevCfl = prevNorm.cfl?.TotalLossCFSummary?.LossSummaryDetail;
  const currBf = norm.cfl?.TotalOfBFLossesEarlierYrs?.LossSummaryDetail;
  if (prevCfl && typeof prevCfl === "object") {
    for (const key of CFL_FIELDS) {
      const prevAmt = toInt(prevCfl[key]);
      const currAmt = toInt(currBf?.[key]);
      if (currAmt > prevAmt + 1) {
        out.push(
          finding({
            severity: "error",
            source,
            code: "PREV_CFL_OVERCLAIMED",
            path: `ScheduleCFL/TotalOfBFLossesEarlierYrs/${key}`,
            message: `Brought-forward ${key} (₹${currAmt.toLocaleString("en-IN")}) exceeds prior-year carried-forward loss (₹${prevAmt.toLocaleString("en-IN")}).`,
          })
        );
      } else if (prevAmt > 0 && currAmt < prevAmt - 1) {
        out.push(
          finding({
            severity: "info",
            source,
            code: "PREV_CFL_LOWER",
            path: `ScheduleCFL/TotalOfBFLossesEarlierYrs/${key}`,
            message: `Brought-forward ${key} (₹${currAmt.toLocaleString("en-IN")}) is lower than prior-year carried-forward ₹${prevAmt.toLocaleString("en-IN")} (check 8-year/4-year expiry or omitted loss).`,
          })
        );
      }
    }
  }

  // ScheduleAMTC credit continuity
  const prevAmtcCf = toInt(prevNorm.amtc?.TotBalAMTCreditCF);
  const currAmtcBf = toInt(norm.amtc?.TotBalBF);
  if (currAmtcBf > prevAmtcCf + 1) {
    out.push(
      finding({
        severity: "error",
        source,
        code: "PREV_AMTC_OVERCLAIMED",
        path: "ScheduleAMTC/TotBalBF",
        message: `ScheduleAMTC TotBalBF (₹${currAmtcBf.toLocaleString("en-IN")}) exceeds prior-year TotBalAMTCreditCF (₹${prevAmtcCf.toLocaleString("en-IN")}).`,
      })
    );
  } else if (prevAmtcCf > 0 && currAmtcBf < prevAmtcCf - 1) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "PREV_AMTC_OMITTED",
        path: "ScheduleAMTC/TotBalBF",
        message: `Prior return had AMT credit carried forward ₹${prevAmtcCf.toLocaleString("en-IN")}, vs current TotBalBF ₹${currAmtcBf.toLocaleString("en-IN")}.`,
      })
    );
  }

  // Brought-forward TDS/TCS credit by TAN
  const prevCfByTan = new Map();
  for (const r of [...prevNorm.tdsOther, ...prevNorm.tcs]) {
    if (r.tan && r.carriedFwd > 0) {
      prevCfByTan.set(r.tan, (prevCfByTan.get(r.tan) || 0) + r.carriedFwd);
    }
  }
  const currBfByTan = new Map();
  for (const r of [...norm.tdsOther, ...norm.tcs]) {
    if (r.tan && r.broughtFwd > 0) {
      currBfByTan.set(r.tan, (currBfByTan.get(r.tan) || 0) + r.broughtFwd);
    }
  }
  for (const tan of new Set([...prevCfByTan.keys(), ...currBfByTan.keys()])) {
    const pCf = prevCfByTan.get(tan) || 0;
    const cBf = currBfByTan.get(tan) || 0;
    if (cBf > pCf + 1) {
      out.push(
        finding({
          severity: "error",
          source,
          code: "PREV_TDS_BF_OVERCLAIMED",
          path: "ScheduleTDS2/BroughtFwdTDSAmt",
          message: `TAN ${tan}: brought-forward TDS/TCS (₹${cBf.toLocaleString("en-IN")}) exceeds prior-year carried-forward (₹${pCf.toLocaleString("en-IN")}).`,
        })
      );
    } else if (pCf > 0 && cBf < pCf - 1) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "PREV_TDS_BF_UNDERCLAIMED",
          path: "ScheduleTDS2/BroughtFwdTDSAmt",
          message: `TAN ${tan}: prior return carried forward ₹${pCf.toLocaleString("en-IN")} TDS/TCS, vs current brought-forward ₹${cBf.toLocaleString("en-IN")}.`,
        })
      );
    }
  }

  // ScheduleFA continuity
  const prevFa = collectForeignAccounts(prevNorm.scheduleFA);
  const currFa = collectForeignAccounts(norm.scheduleFA);
  if (prevFa.size > 0) {
    for (const acc of prevFa) {
      if (!currFa.has(acc)) {
        out.push(
          finding({
            severity: "warning",
            source,
            code: "PREV_FA_ACCOUNT_DROPPED",
            path: "ScheduleFA",
            message: `Foreign account ${acc} declared in prior ScheduleFA is absent from current ScheduleFA (confirm it was closed before the calendar year).`,
          })
        );
      }
    }
    for (const acc of currFa) {
      if (!prevFa.has(acc)) {
        out.push(
          finding({
            severity: "info",
            source,
            code: "PREV_FA_NEW_ACCOUNT",
            path: "ScheduleFA",
            message: `New foreign account ${acc} added in current ScheduleFA.`,
          })
        );
      }
    }
  }

  // Form 10-IEA prior old-regime election continuity (ITR-3 / ITR-4)
  const prevFs = prevNorm.filingStatus;
  const currFs = norm.filingStatus;
  if (
    normUpper(prevFs.F10IEACurrAYOldRegime) === "Y" ||
    Boolean(normStr(prevFs.F10IEAAckNoCurrAYOldTax))
  ) {
    if (currFs && "Form10IEAEarlierAYOldRegime" in currFs && normUpper(currFs.Form10IEAEarlierAYOldRegime) !== "Y") {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "PREV_10IEA_HISTORY_MISMATCH",
          path: "FilingStatus/Form10IEAEarlierAYOldRegime",
          message: `Prior return opted out of new regime via Form 10-IEA, but current Form10IEAEarlierAYOldRegime is '${currFs.Form10IEAEarlierAYOldRegime || "unset"}'.`,
        })
      );
    } else if (
      currFs &&
      normUpper(currFs.Form10IEAEarlierAYOldRegime) === "Y" &&
      !normStr(currFs.Form10IEAEarlierAYAckOldRegime)
    ) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "PREV_10IEA_ACK_MISSING",
          path: "FilingStatus/Form10IEAEarlierAYAckOldRegime",
          message: `Form10IEAEarlierAYOldRegime is 'Y', but Form10IEAEarlierAYAckOldRegime is empty.`,
        })
      );
    }
  }

  return out;
}
