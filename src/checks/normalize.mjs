import fs from "node:fs";

const MONTHS = {
  JAN: "01",
  FEB: "02",
  MAR: "03",
  APR: "04",
  MAY: "05",
  JUN: "06",
  JUL: "07",
  AUG: "08",
  SEP: "09",
  OCT: "10",
  NOV: "11",
  DEC: "12",
};

export function toNum(val) {
  if (val === null || val === undefined || typeof val === "boolean") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const cleaned = String(val).replace(/[₹,\s]/g, "").trim();
  if (!cleaned || cleaned === "-" || cleaned === "NA" || cleaned === "N/A") return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

export function toInt(val) {
  return Math.round(toNum(val));
}

export function normStr(val) {
  return String(val ?? "").trim();
}

export function normUpper(val) {
  return normStr(val).toUpperCase();
}

export function normSection(code) {
  const alnum = normUpper(code).replace(/[^A-Z0-9]/g, "");
  if (!alnum) return "";
  const stripped = alnum.startsWith("TDS") ? alnum.slice(3) : alnum;
  if (stripped.length >= 3) return stripped.slice(-3);
  return stripped;
}

export function normDate(val) {
  const s = normStr(val);
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  let m = s.match(/^(\d{1,2})[-/]([A-Za-z]{3})[-/](\d{4})$/);
  if (m) {
    const mon = MONTHS[m[2].toUpperCase()];
    if (mon) return `${m[3]}-${mon}-${m[1].padStart(2, "0")}`;
  }
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (m) {
    return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  return s;
}

export function extractTanFromText(val) {
  const m = normUpper(val).match(/\b([A-Z]{4}\d{5}[A-Z])\b/);
  return m ? m[1] : "";
}

export function finding({ severity = "info", source = "check", code = "CHECK", path = "", message = "" }) {
  return {
    severity,
    source,
    code,
    path: String(path ?? ""),
    message: String(message ?? ""),
  };
}

export function readJsonFile(filePath, label = "JSON file") {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`Unable to read ${label} (${filePath}): ${err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} (${filePath}): ${err.message}`);
  }
}

export function approxDiff(a, b, tolerance = 1) {
  return Math.abs(toNum(a) - toNum(b)) > tolerance;
}

function asArr(val) {
  return Array.isArray(val) ? val : [];
}

function extractPersonalInfo(body, is14) {
  const pi = (is14 ? body.PersonalInfo : body.PartA_GEN1?.PersonalInfo) || {};
  const nameObj = pi.AssesseeName || {};
  return {
    pan: normUpper(pi.PAN),
    dob: normDate(pi.DOB),
    aadhaar: normStr(pi.AadhaarCardNo),
    firstName: normStr(nameObj.FirstName),
    middleName: normStr(nameObj.MiddleName),
    lastName: normStr(nameObj.SurNameOrOrgName),
    email: normStr(pi.Address?.EmailAddress),
    mobile: normStr(pi.Address?.MobileNo),
  };
}

function extractFilingStatus(body, is14) {
  const fsObj = (is14 ? body.FilingStatus : body.PartA_GEN1?.FilingStatus) || {};
  return {
    ...fsObj,
    returnFileSec: Number(fsObj.ReturnFileSec || 0),
    receiptNo: normStr(fsObj.ReceiptNo),
    origRetFiledDate: normDate(fsObj.OrigRetFiledDate),
    optOutNewRegime: normUpper(fsObj.OptOutNewTaxRegime),
  };
}

function extractBankAccounts(body, is14) {
  const refund = (is14 ? body.Refund : body.PartB_TTI?.Refund) || {};
  const list = asArr(refund.BankAccountDtls?.AddtnlBankDetails);
  return list.map((b) => ({
    ifsc: normUpper(b?.IFSCCode),
    accountNo: normStr(b?.BankAccountNo),
    bankName: normStr(b?.BankName),
    accountType: normStr(b?.AccountType),
    useForRefund: normUpper(b?.UseForRefund) === "TRUE",
  }));
}

function extractTdsSalary(body, is14) {
  const rows = is14
    ? asArr(body.TDSonSalaries?.TDSonSalary)
    : asArr(body.ScheduleTDS1?.TDSonSalary);
  return rows.map((r) => ({
    tan: normUpper(r?.EmployerOrDeductorOrCollectDetl?.TAN),
    name: normStr(r?.EmployerOrDeductorOrCollectDetl?.EmployerOrDeductorOrCollecterName),
    gross: toInt(r?.IncChrgSal),
    deducted: toInt(r?.TotalTDSSal),
    claimed: toInt(r?.TotalTDSSal),
    section: "192",
    deductedYr: "",
  }));
}

function extractTdsOther(body, form) {
  if (form === "ITR1") {
    const rows = asArr(body.TDSonOthThanSals?.TDSonOthThanSal);
    return rows.map((r) => ({
      tan: normUpper(r?.EmployerOrDeductorOrCollectDetl?.TAN),
      name: normStr(r?.EmployerOrDeductorOrCollectDetl?.EmployerOrDeductorOrCollecterName),
      section: normStr(r?.TDSSection),
      gross: toInt(r?.AmtForTaxDeduct),
      deducted: toInt(r?.TotTDSOnAmtPaid),
      claimed: toInt(r?.ClaimOutOfTotTDSOnAmtPaid),
      broughtFwd: 0,
      carriedFwd: 0,
      deductedYr: normStr(r?.DeductedYr),
    }));
  }
  if (form === "ITR4") {
    const rows = asArr(body.TDSonOthThanSals?.TDSonOthThanSalDtls);
    return rows.map((r) => ({
      tan: normUpper(r?.TANOfDeductor),
      name: "",
      section: normStr(r?.TDSSection),
      gross: toInt(r?.GrossAmount),
      deducted: toInt(r?.TDSDeducted),
      claimed: toInt(r?.TDSClaimed),
      broughtFwd: toInt(r?.BroughtFwdTDSAmt),
      carriedFwd: toInt(r?.TDSCreditCarriedFwd),
      deductedYr: normStr(r?.DeductedYr),
    }));
  }
  const rows = asArr(body.ScheduleTDS2?.TDSOthThanSalaryDtls);
  return rows.map((r) => ({
    tan: normUpper(r?.TANOfDeductor),
    name: "",
    section: normStr(r?.TDSSection),
    gross: toInt(r?.GrossAmount),
    deducted: toInt(r?.TaxDeductCreditDtls?.TaxDeductedOwnHands),
    claimed: toInt(r?.TaxDeductCreditDtls?.TaxClaimedOwnHands),
    broughtFwd: toInt(r?.BroughtFwdTDSAmt),
    carriedFwd: toInt(r?.AmtCarriedFwd),
    deductedYr: normStr(r?.DeductedYr),
  }));
}

function extractTcs(body, form) {
  const rows = asArr(body.ScheduleTCS?.TCS);
  if (form === "ITR1" || form === "ITR4") {
    return rows.map((r) => ({
      tan: normUpper(r?.EmployerOrDeductorOrCollectDetl?.TAN),
      name: normStr(r?.EmployerOrDeductorOrCollectDetl?.EmployerOrDeductorOrCollecterName),
      collected: toInt(r?.AmtTaxCollected ?? r?.Amtfrom26AS ?? r?.TotalTCS),
      claimed: toInt(r?.AmtTCSClaimedThisYear),
      broughtFwd: 0,
      carriedFwd: 0,
    }));
  }
  return rows.map((r) => ({
    tan: normUpper(r?.EmployerOrDeductorOrCollectTAN),
    name: "",
    collected: toInt(r?.TCSCurrFYDtls?.TCSAmtCollOwnHand),
    claimed: toInt(r?.TCSClaimedThisYearDtls?.TCSAmtCollOwnHand),
    broughtFwd: toInt(r?.BroughtFwdTDSAmt),
    carriedFwd: toInt(r?.AmtCarriedFwd),
  }));
}

function extractChallans(body) {
  const rows = asArr(body.ScheduleIT?.TaxPayment ?? body.TaxPayments?.TaxPayment);
  return rows.map((r) => ({
    bsr: normStr(r?.BSRCode),
    date: normDate(r?.DateDep),
    serial: normStr(r?.SrlNoOfChaln),
    amount: toInt(r?.Amt),
  }));
}

function extractOtherIncome(body, is14) {
  if (is14) {
    const incDed = body.ITR1_IncomeDeductions || body.IncomeDeductions || {};
    const rows = asArr(incDed.OthersInc?.OthersIncDtlsOthSrc);
    let savings = 0;
    let deposit = 0;
    let refundInterest = 0;
    let dividend = 0;
    let familyPension = 0;
    let other = 0;
    for (const row of rows) {
      const desc = normUpper(row?.OthSrcNatureDesc);
      const amt = toInt(row?.OthSrcOthAmount);
      if (desc === "SAV") savings += amt;
      else if (desc === "IFD") deposit += amt;
      else if (desc === "TAX") refundInterest += amt;
      else if (desc === "DIV") dividend += amt;
      else if (desc === "FAP") familyPension += amt;
      else other += amt;
    }
    return {
      savings,
      deposit,
      refundInterest,
      dividend,
      familyPension,
      other,
      total: toInt(incDed.IncomeOthSrc ?? savings + deposit + refundInterest + dividend + familyPension + other),
      othersIncRows: rows,
    };
  }
  const os = body.ScheduleOS?.IncOthThanOwnRaceHorse || {};
  const savings = toInt(os.IntrstFrmSavingBank);
  const deposit = toInt(os.IntrstFrmTermDeposit);
  const refundInterest = toInt(os.IntrstFrmIncmTaxRefund);
  const dividend = toInt(os.DividendGross ?? os.DividendOthThan22e);
  return {
    savings,
    deposit,
    refundInterest,
    dividend,
    familyPension: toInt(os.FamilyPension),
    other: toInt(os.IntrstFrmOthers) + toInt(os.AnyOtherIncome),
    total: toInt(body.ScheduleOS?.IncChargeable ?? os.GrossIncChrgblTaxAtAppRate),
    othersIncRows: asArr(os.OthersInc),
  };
}

function extractCapitalGains(body, is14) {
  if (is14) {
    const ltcg = body.LTCG112A || {};
    const sale112A = toInt(ltcg.TotSaleCnsdrn);
    const gain112A = toInt(ltcg.LongCap112A);
    return {
      has112A: sale112A > 0 || gain112A !== 0,
      sale112A,
      gain112A,
      hasAnyCG: Boolean(body.LTCG112A && (sale112A > 0 || gain112A !== 0 || toInt(ltcg.TotCstAcqisn) > 0)),
    };
  }
  const s112 = body.Schedule112A || {};
  const dtls112 = asArr(s112.Schedule112ADtls);
  const sale112A = toInt(s112.SaleValue112A);
  const gain112A = toInt(s112.Balance112A);
  const cgCapGain = toInt(body["PartB-TI"]?.CapGain);
  const hasCGSchedule = Boolean(body.ScheduleCGFor23 || body.ScheduleCG);
  return {
    has112A: dtls112.length > 0 || sale112A > 0 || gain112A !== 0,
    sale112A,
    gain112A,
    hasAnyCG: dtls112.length > 0 || sale112A > 0 || cgCapGain !== 0 || (hasCGSchedule && cgCapGain !== 0),
  };
}

function extractBusiness(body) {
  const gstRowsRaw = asArr(body.ScheduleGST?.TurnoverGrsRcptForGSTIN ?? body.ScheduleBP?.TurnoverGrsRcptForGSTIN);
  const gstRows = gstRowsRaw
    .map((r) => ({
      gstin: normUpper(r?.GSTINNo),
      amount: toInt(r?.AmtTurnGrossRcptGSTIN),
    }))
    .filter((r) => r.gstin || r.amount);
  const gstRowSum = gstRows.reduce((acc, r) => acc + r.amount, 0);
  const gstTotal = gstRows.length > 0 ? gstRowSum : toInt(body.ScheduleBP?.TotalTurnoverGrsRcptGSTIN);

  const p44AD = body.ScheduleBP?.PersumptiveInc44AD || body.PARTA_PL?.PersumptiveInc44AD || null;
  const p44ADA = body.ScheduleBP?.PersumptiveInc44ADA || body.PARTA_PL?.PersumptiveInc44ADA || null;

  const gross44AD = p44AD
    ? toInt(
        p44AD.GrsTotalTrnOver ??
          toNum(p44AD.GrsTrnOverBank) + toNum(p44AD.GrsTotalTrnOverInCash) + toNum(p44AD.GrsTrnOverAnyOthMode)
      )
    : 0;
  const gross44ADA = p44ADA ? toInt(p44ADA.GrsReceipt) : 0;
  const tradingRev = toInt(body.TradingAccount?.TotRevenueFrmOperations);
  const plCredits = toInt(body.PARTA_PL?.CreditsToPL?.TotCreditsToPL);
  const grossReceipts = Math.max(gross44AD + gross44ADA, tradingRev, plCredits);

  return {
    gstRows,
    gstTotal,
    presumptive44AD: p44AD,
    presumptive44ADA: p44ADA,
    grossReceipts,
  };
}

export function normalizeITR(doc, form, ay) {
  const body = doc?.ITR?.[form];
  if (!body || typeof body !== "object") {
    throw new Error(`Missing ITR.${form} object in document`);
  }
  const is14 = form === "ITR1" || form === "ITR4";
  const incDed = body.ITR1_IncomeDeductions || body.IncomeDeductions || {};
  const salaryGross = is14
    ? toInt(incDed.GrossSalary ?? incDed.Salary ?? incDed.IncomeFromSal)
    : toInt(body.ScheduleS?.TotGrossSalary ?? body.ScheduleS?.TotalGrossSalary ?? body["PartB-TI"]?.Salaries);
  const relief = is14
    ? (body.ITR1_TaxComputation || body.TaxComputation || {})
    : (body.PartB_TTI?.ComputationOfTaxLiability?.TaxRelief || {});

  return {
    form,
    ay: String(ay || body[`Form_${form}`]?.AssessmentYear || "2026"),
    is14,
    personalInfo: extractPersonalInfo(body, is14),
    filingStatus: extractFilingStatus(body, is14),
    bankAccounts: extractBankAccounts(body, is14),
    tdsSalary: extractTdsSalary(body, is14),
    tdsOther: extractTdsOther(body, form),
    tcs: extractTcs(body, form),
    challans: extractChallans(body),
    otherIncome: extractOtherIncome(body, is14),
    salaryGross,
    capitalGains: extractCapitalGains(body, is14),
    business: extractBusiness(body),
    cfl: body.ScheduleCFL || null,
    amtc: body.ScheduleAMTC || null,
    scheduleFA: body.ScheduleFA || null,
    taxRelief: {
      sec89: toInt(relief.Section89),
      sec90: toInt(relief.Section90),
      sec91: toInt(relief.Section91),
    },
    auditInfo: body.PartA_GEN2?.AuditInfo || null,
    raw: body,
  };
}
