import {
  approxDiff,
  finding,
  normDate,
  normSection,
  normStr,
  normUpper,
  toInt,
} from "./normalize.mjs";

function decodeBase64Aadhaar(rawVal) {
  const s = normStr(rawVal);
  if (!s) return "";
  if (/^\d{12}$/.test(s)) return s;
  try {
    const decoded = Buffer.from(s, "base64").toString("utf8").trim();
    if (/^\d{12}$/.test(decoded)) return decoded;
  } catch {
    // ignore invalid base64
  }
  return s;
}

function addTanAgg(map, tan, { name = "", gross = 0, deducted = 0, claimed = 0, section = "" }) {
  if (!tan) return;
  let entry = map.get(tan);
  if (!entry) {
    entry = { tan, name, gross: 0, deducted: 0, claimed: 0, sections: new Set() };
    map.set(tan, entry);
  }
  if (!entry.name && name) entry.name = name;
  entry.gross += toInt(gross);
  entry.deducted += toInt(deducted);
  entry.claimed += toInt(claimed);
  const ns = normSection(section);
  if (ns) entry.sections.add(ns);
}

function setsDisjoint(a, b) {
  if (!a.size || !b.size) return false;
  for (const v of a) {
    if (b.has(v)) return false;
  }
  return true;
}

function extractPrefillOtherIncome(prefill) {
  const buckets = { SAV: null, IFD: null, DIV: null, TAX: null };
  const rows = [
    ...(Array.isArray(prefill?.form26as?.incomeDeductionsOthersInc) ? prefill.form26as.incomeDeductionsOthersInc : []),
    ...(Array.isArray(prefill?.insights?.incomeDeductionsOthersInc) ? prefill.insights.incomeDeductionsOthersInc : []),
  ];
  for (const row of rows) {
    const code = normUpper(row?.othSrcNatureDesc);
    if (Object.hasOwn(buckets, code)) {
      const amt = toInt(row?.othSrcOthAmount);
      buckets[code] = Math.max(buckets[code] ?? 0, amt);
    }
  }
  if (prefill?.insights?.intrstFrmSavingBank != null) {
    buckets.SAV = Math.max(buckets.SAV ?? 0, toInt(prefill.insights.intrstFrmSavingBank));
  }
  if (prefill?.insights?.intrstFrmTermDeposit != null || prefill?.form26as?.intrstFrmTermDeposit != null) {
    const td = Math.max(
      toInt(prefill?.insights?.intrstFrmTermDeposit),
      toInt(prefill?.form26as?.intrstFrmTermDeposit)
    );
    buckets.IFD = Math.max(buckets.IFD ?? 0, td);
  }
  const os = prefill?.form26as?.scheduleOS?.incOthThanOwnRaceHorse;
  if (os?.dividendGross != null) {
    buckets.DIV = Math.max(buckets.DIV ?? 0, toInt(os.dividendGross));
  }
  return buckets;
}

export function checkPrefill(norm, prefill) {
  const out = [];
  const source = "prefill";
  const pPi = prefill?.personalInfo || {};
  const rPi = norm.personalInfo;

  const pPan = normUpper(pPi.pan);
  if (pPan && rPi.pan && pPan !== rPi.pan) {
    out.push(
      finding({
        severity: "error",
        source,
        code: "PREFILL_PAN_MISMATCH",
        path: "PersonalInfo/PAN",
        message: `Return PAN ${rPi.pan} does not match prefill PAN ${pPan}.`,
      })
    );
  }

  const pDob = normDate(pPi.dob);
  if (pDob && rPi.dob && pDob !== rPi.dob) {
    out.push(
      finding({
        severity: "error",
        source,
        code: "PREFILL_DOB_MISMATCH",
        path: "PersonalInfo/DOB",
        message: `Return DOB ${rPi.dob} does not match prefill DOB ${pDob}.`,
      })
    );
  }

  const pAadhaar = decodeBase64Aadhaar(pPi.aadhaarCardNo);
  if (pAadhaar && rPi.aadhaar && pAadhaar !== rPi.aadhaar) {
    out.push(
      finding({
        severity: "error",
        source,
        code: "PREFILL_AADHAAR_MISMATCH",
        path: "PersonalInfo/AadhaarCardNo",
        message: `Return Aadhaar (${rPi.aadhaar}) does not match prefill Aadhaar (${pAadhaar}).`,
      })
    );
  }

  const pFirst = normUpper(pPi.assesseeName?.firstName);
  const pLast = normUpper(pPi.assesseeName?.surNameOrOrgName);
  const rFirst = normUpper(rPi.firstName);
  const rLast = normUpper(rPi.lastName);
  if ((pFirst || pLast) && (rFirst || rLast) && (pFirst !== rFirst || pLast !== rLast)) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "PREFILL_NAME_MISMATCH",
        path: "PersonalInfo/AssesseeName",
        message: `Return assessee name '${rPi.firstName} ${rPi.lastName}' differs from prefill '${pPi.assesseeName?.firstName || ""} ${pPi.assesseeName?.surNameOrOrgName || ""}'.`,
      })
    );
  }

  // Bank accounts
  const pBanks = new Map();
  for (const blk of Array.isArray(prefill?.bankAccountDtls) ? prefill.bankAccountDtls : []) {
    for (const b of Array.isArray(blk?.addtnlBankDetails) ? blk.addtnlBankDetails : []) {
      const acct = normStr(b?.bankAccountNo);
      if (!acct) continue;
      pBanks.set(acct, {
        ifsc: normUpper(b?.ifsccode),
        useForRefund: normUpper(b?.useForRefund) === "TRUE",
      });
    }
  }
  const rBanks = new Map(norm.bankAccounts.map((b) => [b.accountNo, b]));

  if (pBanks.size > 0 || rBanks.size > 0) {
    for (const [acct, rb] of rBanks) {
      const pb = pBanks.get(acct);
      if (!pb) {
        out.push(
          finding({
            severity: "warning",
            source,
            code: "PREFILL_BANK_MISSING",
            path: "Refund/BankAccountDtls",
            message: `Bank account ${acct} in return is absent from portal prefill (verify it is pre-validated on e-Filing).`,
          })
        );
      } else if (pb.ifsc && rb.ifsc && pb.ifsc !== rb.ifsc) {
        out.push(
          finding({
            severity: "error",
            source,
            code: "PREFILL_BANK_IFSC_MISMATCH",
            path: "Refund/BankAccountDtls",
            message: `IFSC mismatch for bank account ${acct}: return has ${rb.ifsc}, prefill has ${pb.ifsc}.`,
          })
        );
      }
    }
    for (const acct of pBanks.keys()) {
      if (!rBanks.has(acct)) {
        out.push(
          finding({
            severity: "info",
            source,
            code: "PREFILL_BANK_OMITTED",
            path: "Refund/BankAccountDtls",
            message: `Bank account ${acct} present in prefill is omitted from return BankAccountDtls.`,
          })
        );
      }
    }
    const pRefundAccts = [...pBanks.entries()].filter(([, v]) => v.useForRefund).map(([k]) => k).sort();
    const rRefundAccts = [...rBanks.entries()].filter(([, v]) => v.useForRefund).map(([k]) => k).sort();
    if (pRefundAccts.length > 0 && rRefundAccts.length > 0 && pRefundAccts.join(",") !== rRefundAccts.join(",")) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "PREFILL_REFUND_BANK_MISMATCH",
          path: "Refund/BankAccountDtls/UseForRefund",
          message: `Refund-nominated account differs: return selects [${rRefundAccts.join(", ")}], prefill selects [${pRefundAccts.join(", ")}].`,
        })
      );
    }
  }

  // TDS other than salary (aggregated by TAN)
  const pTds = new Map();
  const pTdsRows = prefill?.form26as?.tdsOnOthThanSals?.tdSonOthThanSal;
  if (Array.isArray(pTdsRows)) {
    for (const r of pTdsRows) {
      const tan = normUpper(r?.employerOrDeductorOrCollectDetl?.tan);
      addTanAgg(pTds, tan, {
        name: normStr(r?.employerOrDeductorOrCollectDetl?.employerOrDeductorOrCollecterName),
        gross: r?.grossAmount,
        deducted: r?.taxDeductCreditDtls?.taxDeductedOwnHands,
        section: r?.sectionCode,
      });
    }
  }

  const rTds = new Map();
  for (const r of norm.tdsOther) {
    // Skip pure brought-forward rows when matching current-year prefill TDS
    if (r.broughtFwd > 0 && r.deducted === 0) continue;
    addTanAgg(rTds, r.tan, {
      gross: r.gross,
      deducted: r.deducted,
      claimed: r.claimed,
      section: r.section,
    });
  }

  for (const [tan, p] of pTds) {
    const r = rTds.get(tan);
    if (!r) {
      if (p.deducted > 0) {
        out.push(
          finding({
            severity: "warning",
            source,
            code: "PREFILL_TDS_MISSING_TAN",
            path: "ScheduleTDS2",
            message: `Deductor TAN ${tan} in prefill (TDS ₹${p.deducted.toLocaleString("en-IN")} on ₹${p.gross.toLocaleString("en-IN")}) is not in current-year return TDS.`,
          })
        );
      }
      continue;
    }
    if (r.claimed > p.deducted + 1) {
      out.push(
        finding({
          severity: "error",
          source,
          code: "PREFILL_TDS_OVERCLAIMED",
          path: "ScheduleTDS2",
          message: `TAN ${tan}: return claims TDS ₹${r.claimed.toLocaleString("en-IN")}, exceeding prefill TDS ₹${p.deducted.toLocaleString("en-IN")}.`,
        })
      );
    } else if (approxDiff(r.deducted, p.deducted, 1)) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "PREFILL_TDS_AMOUNT_MISMATCH",
          path: "ScheduleTDS2",
          message: `TAN ${tan}: return deducted ₹${r.deducted.toLocaleString("en-IN")} vs prefill ₹${p.deducted.toLocaleString("en-IN")}.`,
        })
      );
    }
    if (r.gross < p.gross - 1) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "PREFILL_TDS_GROSS_LOWER",
          path: "ScheduleTDS2",
          message: `TAN ${tan}: return gross ₹${r.gross.toLocaleString("en-IN")} is lower than prefill ₹${p.gross.toLocaleString("en-IN")} (check Rule 37BA timing if accrual-basis).`,
        })
      );
    }
    if (setsDisjoint(p.sections, r.sections)) {
      out.push(
        finding({
          severity: "info",
          source,
          code: "PREFILL_TDS_SECTION_DIFF",
          path: "ScheduleTDS2",
          message: `TAN ${tan}: TDS section differs cosmetically (prefill [${[...p.sections].join(",")}] vs return [${[...r.sections].join(",")}]).`,
        })
      );
    }
  }

  for (const [tan, r] of rTds) {
    if (!pTds.has(tan) && r.claimed > 0) {
      out.push(
        finding({
          severity: "error",
          source,
          code: "PREFILL_TDS_UNCORROBORATED",
          path: "ScheduleTDS2",
          message: `TAN ${tan} claiming TDS ₹${r.claimed.toLocaleString("en-IN")} in return is absent from prefill.`,
        })
      );
    }
  }

  const totalPTds = [...pTds.values()].reduce((s, v) => s + v.deducted, 0);
  const totalRClaimed = [...rTds.values()].reduce((s, v) => s + v.claimed, 0);
  if (totalRClaimed > totalPTds + 1) {
    out.push(
      finding({
        severity: "error",
        source,
        code: "PREFILL_TDS_TOTAL_OVERCLAIMED",
        path: "ScheduleTDS2",
        message: `Total current-year TDS claimed (₹${totalRClaimed.toLocaleString("en-IN")}) exceeds prefill TDS (₹${totalPTds.toLocaleString("en-IN")}).`,
      })
    );
  } else if (totalPTds > 0 && approxDiff(totalRClaimed, totalPTds, 1)) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "PREFILL_TDS_TOTAL_DIFF",
        path: "ScheduleTDS2",
        message: `Total current-year TDS claimed (₹${totalRClaimed.toLocaleString("en-IN")}) differs from prefill (₹${totalPTds.toLocaleString("en-IN")}).`,
      })
    );
  }

  // TDS on salary (if present in prefill)
  const pSalRows = prefill?.form26as?.tdsOnSalaries?.tdsOnSalary ?? prefill?.form26as?.tdsOnSalaries;
  if (Array.isArray(pSalRows) && pSalRows.length > 0) {
    const pSalTotal = pSalRows.reduce(
      (s, r) => s + toInt(r?.totalTDSSal ?? r?.taxDeducted ?? r?.tdsDeducted),
      0
    );
    const rSalTotal = norm.tdsSalary.reduce((s, r) => s + r.claimed, 0);
    if (rSalTotal > pSalTotal + 1) {
      out.push(
        finding({
          severity: "error",
          source,
          code: "PREFILL_SAL_TDS_OVERCLAIMED",
          path: "ScheduleTDS1",
          message: `Salary TDS claimed (₹${rSalTotal.toLocaleString("en-IN")}) exceeds prefill (₹${pSalTotal.toLocaleString("en-IN")}).`,
        })
      );
    } else if (pSalTotal > 0 && approxDiff(rSalTotal, pSalTotal, 1)) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "PREFILL_SAL_TDS_DIFF",
          path: "ScheduleTDS1",
          message: `Salary TDS claimed (₹${rSalTotal.toLocaleString("en-IN")}) differs from prefill (₹${pSalTotal.toLocaleString("en-IN")}).`,
        })
      );
    }
  }

  // Other income figures carried in prefill/insights
  const pInc = extractPrefillOtherIncome(prefill);
  const incChecks = [
    ["SAV", "savings bank interest", norm.otherIncome.savings],
    ["IFD", "term/fixed deposit interest", norm.otherIncome.deposit],
    ["DIV", "dividend income", norm.otherIncome.dividend],
    ["TAX", "income tax refund interest", norm.otherIncome.refundInterest],
  ];
  for (const [code, label, retVal] of incChecks) {
    const preVal = pInc[code];
    if (preVal === null || preVal === 0) continue;
    if (retVal < preVal - 1) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: `PREFILL_UNDERREPORTED_${code}`,
          path: "ScheduleOS",
          message: `Return ${label} (₹${retVal.toLocaleString("en-IN")}) is lower than prefill/insights (₹${preVal.toLocaleString("en-IN")}).`,
        })
      );
    } else if (retVal > preVal + 1) {
      out.push(
        finding({
          severity: "info",
          source,
          code: `PREFILL_HIGHER_${code}`,
          path: "ScheduleOS",
          message: `Return ${label} (₹${retVal.toLocaleString("en-IN")}) exceeds prefill (₹${preVal.toLocaleString("en-IN")}).`,
        })
      );
    }
  }

  return out;
}
