import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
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
} from "../src/checks/index.mjs";
import { validateDraft04 } from "../src/checks/schema.mjs";
import { redact } from "../src/shims.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "itr-validate.mjs");

function makeSyntheticITR3(overrides = {}) {
  return {
    ITR: {
      ITR3: {
        Form_ITR3: { FormName: "ITR-3", AssessmentYear: "2026" },
        PartA_GEN1: {
          PersonalInfo: {
            AssesseeName: { FirstName: "Test", SurNameOrOrgName: "Person" },
            PAN: "ABCDE1234F",
            DOB: "1990-01-15",
            AadhaarCardNo: "123456789012",
          },
          FilingStatus: {
            ReturnFileSec: 11,
            OptOutNewTaxRegime: "N",
          },
        },
        PartA_GEN2: {
          AuditInfo: { LiableSec44ABflg: "N", LiableSec92Eflg: "N" },
        },
        PARTA_PL: {
          PersumptiveInc44AD: { GrsTotalTrnOver: 0 },
          PersumptiveInc44ADA: { GrsReceipt: 500000, TotPersumptiveInc44ADA: 250000 },
        },
        ScheduleOS: {
          IncOthThanOwnRaceHorse: {
            IntrstFrmSavingBank: 4200,
            IntrstFrmTermDeposit: 18500,
            IntrstFrmIncmTaxRefund: 350,
            DividendGross: 1200,
          },
          IncChargeable: 24250,
        },
        Schedule112A: {
          Schedule112ADtls: [{ ISINCode: "INE000000001" }],
          SaleValue112A: 100000,
          Balance112A: 25000,
        },
        ScheduleGST: {
          TurnoverGrsRcptForGSTIN: [{ GSTINNo: "29ABCDE1234F1Z5", AmtTurnGrossRcptGSTIN: 500000 }],
        },
        ScheduleTDS2: {
          TDSOthThanSalaryDtls: [
            {
              TANOfDeductor: "BLRA12345B",
              TDSSection: "94J-B",
              GrossAmount: 300000,
              BroughtFwdTDSAmt: 0,
              TaxDeductCreditDtls: { TaxDeductedOwnHands: 30000, TaxClaimedOwnHands: 30000 },
              AmtCarriedFwd: 0,
            },
            {
              TANOfDeductor: "BLRC98765D",
              TDSSection: "94A",
              GrossAmount: 0,
              BroughtFwdTDSAmt: 1500,
              TaxDeductCreditDtls: { TaxDeductedOwnHands: 0, TaxClaimedOwnHands: 1500 },
              AmtCarriedFwd: 0,
            },
          ],
          TotalTDSonOthThanSals: 31500,
        },
        ScheduleTCS: { TCS: [] },
        ScheduleIT: {
          TaxPayment: [{ BSRCode: "0001234", DateDep: "2026-03-15", SrlNoOfChaln: "54321", Amt: 10000 }],
        },
        PartB_TTI: {
          ComputationOfTaxLiability: {
            TaxRelief: { Section89: 0, Section90: 0, Section91: 0 },
          },
          Refund: {
            BankAccountDtls: {
              AddtnlBankDetails: [
                { IFSCCode: "SBIN0001234", BankAccountNo: "112233445566", UseForRefund: "true" },
              ],
            },
          },
        },
        ...overrides,
      },
    },
  };
}

test("redact masks GSTIN, PAN, TAN, IFSC, Aadhaar, email, dates, and numbers", () => {
  const raw =
    "GSTIN 29ABCDE1234F1Z5 PAN ABCDE1234F TAN BLRA12345B IFSC SBIN0001234 Aadhaar 123456789012 Email test.user@example.org Date 1990-01-15 Amt ₹1,20,600.50 Rs. 45000 Big 99887766";
  const masked = redact(raw);
  assert.doesNotMatch(masked, /ABCDE1234F/);
  assert.doesNotMatch(masked, /BLRA12345B/);
  assert.doesNotMatch(masked, /SBIN0001234/);
  assert.doesNotMatch(masked, /123456789012/);
  assert.doesNotMatch(masked, /test\.user@example\.org/);
  assert.doesNotMatch(masked, /1990-01-15/);
  assert.doesNotMatch(masked, /1,20,600/);
  assert.doesNotMatch(masked, /99887766/);
  assert.match(masked, /<GSTIN>/);
  assert.match(masked, /<PAN>/);
  assert.match(masked, /<TAN>/);
  assert.match(masked, /<IFSC>/);
  assert.match(masked, /<AADHAAR>/);
  assert.match(masked, /<EMAIL>/);
  assert.match(masked, /<DATE>/);
  assert.match(masked, /<AMT>/);
  assert.match(masked, /<NUM>/);
});

test("normalizeITR extracts ITR-1, ITR-3, and ITR-4 uniformly", () => {
  const itr1 = normalizeITR(
    {
      ITR: {
        ITR1: {
          Form_ITR1: { AssessmentYear: "2026" },
          PersonalInfo: { PAN: "ABCDE1234F", DOB: "1985-05-05", AadhaarCardNo: "111122223333" },
          ITR1_IncomeDeductions: {
            GrossSalary: 800000,
            OthersInc: {
              OthersIncDtlsOthSrc: [
                { OthSrcNatureDesc: "SAV", OthSrcOthAmount: 2500 },
                { OthSrcNatureDesc: "IFD", OthSrcOthAmount: 5000 },
              ],
            },
          },
          TDSonOthThanSals: {
            TDSonOthThanSal: [
              {
                EmployerOrDeductorOrCollectDetl: { TAN: "MUMB12345C" },
                TDSSection: "94A",
                AmtForTaxDeduct: 5000,
                TotTDSOnAmtPaid: 500,
                ClaimOutOfTotTDSOnAmtPaid: 500,
              },
            ],
          },
          TaxPayments: { TaxPayment: [{ BSRCode: "1112223", DateDep: "2026-03-10", SrlNoOfChaln: "99", Amt: 2000 }] },
        },
      },
    },
    "ITR1",
    "2026"
  );
  assert.equal(itr1.salaryGross, 800000);
  assert.equal(itr1.otherIncome.savings, 2500);
  assert.equal(itr1.tdsOther[0].claimed, 500);
  assert.equal(itr1.challans[0].amount, 2000);

  const itr4 = normalizeITR(
    {
      ITR: {
        ITR4: {
          Form_ITR4: { AssessmentYear: "2026" },
          PersonalInfo: { PAN: "ABCDE1234F" },
          ScheduleBP: {
            PersumptiveInc44ADA: { GrsReceipt: 400000, TotPersumptiveInc44ADA: 200000 },
            TurnoverGrsRcptForGSTIN: [{ GSTINNo: "29ABCDE1234F1Z5", AmtTurnGrossRcptGSTIN: 400000 }],
          },
          TDSonOthThanSals: {
            TDSonOthThanSalDtls: [{ TANOfDeductor: "BLRA12345B", TDSSection: "94J-B", GrossAmount: 100000, TDSDeducted: 10000, TDSClaimed: 10000 }],
          },
        },
      },
    },
    "ITR4",
    "2026"
  );
  assert.equal(itr4.business.grossReceipts, 400000);
  assert.equal(itr4.business.gstTotal, 400000);
  assert.equal(itr4.tdsOther[0].claimed, 10000);
});

test("checkPrefill handles base64 Aadhaar, compressed section codes, TAN aggregation, and mismatches", () => {
  const doc = makeSyntheticITR3();
  const norm = normalizeITR(doc, "ITR3", "2026");

  const goodPrefill = {
    personalInfo: {
      pan: "ABCDE1234F",
      dob: "1990-01-15",
      aadhaarCardNo: Buffer.from("123456789012").toString("base64"),
      assesseeName: { firstName: "Test", surNameOrOrgName: "Person" },
    },
    bankAccountDtls: [
      { addtnlBankDetails: [{ bankAccountNo: "112233445566", ifsccode: "SBIN0001234", useForRefund: "true" }] },
    ],
    form26as: {
      tdsOnOthThanSals: {
        tdSonOthThanSal: [
          {
            employerOrDeductorOrCollectDetl: { tan: "BLRA12345B", employerOrDeductorOrCollecterName: "Deductor 1" },
            sectionCode: "4JB",
            grossAmount: 100000,
            taxDeductCreditDtls: { taxDeductedOwnHands: 10000 },
          },
          {
            employerOrDeductorOrCollectDetl: { tan: "BLRA12345B", employerOrDeductorOrCollecterName: "Deductor 1" },
            sectionCode: "4JB",
            grossAmount: 200000,
            taxDeductCreditDtls: { taxDeductedOwnHands: 20000 },
          },
        ],
      },
      incomeDeductionsOthersInc: [
        { othSrcNatureDesc: "SAV", othSrcOthAmount: 4200 },
        { othSrcNatureDesc: "IFD", othSrcOthAmount: 18500 },
      ],
    },
  };
  // BroughtFwd-only BLRC98765D must NOT cause an error, and split BLRA12345B rows aggregate to 30000
  const okFindings = checkPrefill(norm, goodPrefill);
  assert.equal(okFindings.filter((f) => f.severity === "error" || f.severity === "warning").length, 0);

  const badPrefill = structuredClone(goodPrefill);
  badPrefill.personalInfo.pan = "ZYXWV9876A";
  badPrefill.personalInfo.aadhaarCardNo = Buffer.from("999988887777").toString("base64");
  badPrefill.bankAccountDtls[0].addtnlBankDetails[0].ifsccode = "HDFC0009999";
  badPrefill.form26as.tdsOnOthThanSals.tdSonOthThanSal[1].taxDeductCreditDtls.taxDeductedOwnHands = 5000;
  badPrefill.form26as.incomeDeductionsOthersInc[0].othSrcOthAmount = 6000;
  const badFindings = checkPrefill(norm, badPrefill);
  const codes = new Set(badFindings.map((f) => f.code));
  assert.ok(codes.has("PREFILL_PAN_MISMATCH"));
  assert.ok(codes.has("PREFILL_AADHAAR_MISMATCH"));
  assert.ok(codes.has("PREFILL_BANK_IFSC_MISMATCH"));
  assert.ok(codes.has("PREFILL_TDS_OVERCLAIMED"));
  assert.ok(codes.has("PREFILL_UNDERREPORTED_SAV"));
});

test("parse26AS and check26AS match TDS, TCS, refund interest, and Part-C challans", () => {
  const txt = [
    "^PART-I - Details of Tax Deducted at Source^",
    "Sr. No.^Name of Deductor^TAN of Deductor^^^^^Total Amount Paid / Credited(Rs.)^Total Tax Deducted(Rs.)^Total TDS Deposited(Rs.)",
    "1^Test Deductor^BLRA12345B^^^^^300,000.00^30,000.00^30,000.00^",
    "^Sr. No.^Section^Transaction Date^Status of Booking^Date of Booking^Remarks^Amount Paid / Credited(Rs.)^Tax Deducted(Rs.)^TDS Deposited(Rs.)",
    "^1^194J^15-Jun-2025^F^20-Jul-2025^-^300000.00^30000.00^30000.00^",
    "^PART-VII - Details of Paid Refund^",
    "Sr. No.^Assessment Year^Mode^Refund Issued^Nature of Refund^Amount of Refund(Rs.)^Interest(Rs.)^Date of Payment^Remarks",
    "1^2025-26^ECS^Y^IT Refund^5000.00^350.00^01-Sep-2025^-",
    "^PART-C - Details of Tax Paid (other than TDS or TCS)^",
    "Sr. No.^BSR Code^Date of Deposit^Challan Serial Number^Total Tax(Rs.)",
    "1^0001234^15-Mar-2026^54321^10,000.00",
  ].join("\n");
  const norm = normalizeITR(makeSyntheticITR3(), "ITR3", "2026");
  const ok = check26AS(norm, parse26AS(txt));
  assert.equal(ok.filter((f) => f.severity === "error" || f.severity === "warning").length, 0);

  const txtBad = txt
    .replace("30,000.00^30,000.00", "20,000.00^20,000.00")
    .replace("^F^", "^U^")
    .replace("350.00", "900.00")
    .replace("10,000.00", "8,000.00");
  const bad = check26AS(norm, parse26AS(txtBad));
  const codes = new Set(bad.map((f) => f.code));
  assert.ok(codes.has("26AS_TDS_OVERCLAIMED"));
  assert.ok(codes.has("26AS_UNMATCHED_BOOKING"));
  assert.ok(codes.has("26AS_REFUND_INTEREST_LOWER"));
  assert.ok(codes.has("26AS_CHALLAN_AMOUNT_MISMATCH"));
});

test("parseAIS/checkAIS and parseTIS/checkTIS handle AY 2026-27 formats and encrypted error", () => {
  assert.throws(() => parseAIS({ encryptedData: "..." }), /Decrypt the AIS file/);

  const aisJson = {
    partB: {
      sections: [
        {
          sectionKey: "tdsTcs",
          elements: [
            {
              title: "Business receipts",
              l2: {
                columnLabel: [
                  "Information Category",
                  "Information Code",
                  "Information Description",
                  "Information Source",
                  "Count",
                  "Amount",
                  "Information Category Code",
                  "Derived Amount",
                  "Qualifies For",
                ],
                columnData: [
                  ["Business receipts", "TDS-194J", "Desc", "Deductor (BLRA12345B)", "1", "300000", "BRC", "300000", ""],
                ],
              },
              l1: {
                columnLabel: [
                  { field: "tsnId", name: "TSN", seq: 0 },
                  { field: "amtPaid", name: "Amount Paid/Credited", seq: 1 },
                  { field: "amountDeposited", name: "TDS Deposited", seq: 2 },
                  { field: "status", name: "Status", seq: 3 },
                ],
                columnData: [
                  ["1", "300000", "30000", "Active"],
                  ["2", "50000", "5000", "Inactive/Deleted"],
                ],
              },
            },
          ],
        },
        {
          sectionKey: "sft",
          elements: [
            {
              title: "Interest",
              l2: {
                columnLabel: [
                  "Information Category",
                  "Information Code",
                  "Information Description",
                  "Information Source",
                  "Count",
                  "Amount",
                  "Information Category Code",
                  "Derived Amount",
                  "Qualifies For",
                ],
                columnData: [
                  ["Interest from savings bank", "SFT-016(SB)", "", "Bank A", "1", "5000", "INS", "4200", ""],
                  ["Interest from deposit", "SFT-016(TD)", "", "Bank A", "1", "18500", "IND", "", ""],
                ],
              },
            },
          ],
        },
      ],
    },
  };

  const tisJson = {
    jsonData: {
      partB: {
        sections: [
          {
            elements: [
              {
                title: "Taxpayer Information Summary (TIS)",
                l3: {
                  columnLabel: ["INFORMATION CATEGORY", "PROCESSED BY SYSTEM", "ACCEPTED BY TAXPAYER/ CONFIRMED BY SOURCE"],
                  columnData: [
                    ["Interest from savings bank", "4200", ""],
                    ["Interest from deposit", "18500", "22000"],
                    ["GST turnover", "500000", "500000"],
                  ],
                },
              },
            ],
          },
        ],
      },
    },
  };

  const norm = normalizeITR(makeSyntheticITR3(), "ITR3", "2026");
  const aisRes = checkAIS(norm, parseAIS(aisJson));
  // Derived 4200 equals return 4200; active TDS 30000 matches; inactive row ignored
  assert.equal(aisRes.filter((f) => f.severity === "error" || f.severity === "warning").length, 0);

  const tisRes = checkTIS(norm, parseTIS(tisJson));
  // Confirmed deposit 22000 > return 18500 -> warning
  assert.ok(tisRes.some((f) => f.code === "TIS_UNDERREPORTED_DEPOSIT"));
});

test("loadGstFiles and checkGst handle GSTR-1 credit notes, GSTR-3B, and errorreport skipping", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "itr-val-gst-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "gstr1_q1.json"),
      JSON.stringify({
        gstin: "29ABCDE1234F1Z5",
        fp: "062025",
        b2b: [{ ctin: "29ZZZZZ0000Z1Z1", inv: [{ itms: [{ itm_det: { txval: 350000 } }] }] }],
        exp: [{ exp_typ: "WOPAY", inv: [{ itms: [{ txval: 200000 }] }] }],
        cdnr: [{ ctin: "29ZZZZZ0000Z1Z1", nt: [{ ntty: "C", itms: [{ itm_det: { txval: 50000 } }] }] }],
      })
    );
    fs.writeFileSync(
      path.join(tmpDir, "gstr3b_q1.json"),
      JSON.stringify({
        gstin: "29ABCDE1234F1Z5",
        fp: "062025",
        sup_details: { osup_det: { txval: 300000 }, osup_zero: { txval: 250000 } },
      })
    );
    fs.writeFileSync(path.join(tmpDir, "returns_errorreport.json"), JSON.stringify({ error: "skip" }));
    fs.writeFileSync(path.join(tmpDir, "returns_r2b_062025.json"), JSON.stringify({ data: {} }));

    const loaded = loadGstFiles([tmpDir]);
    assert.equal(loaded.gstr1.length, 1);
    assert.equal(loaded.gstr1[0].turnover, 500000);
    assert.equal(loaded.gstr3b.length, 1);
    assert.equal(loaded.gstr3b[0].turnover, 550000);

    const norm = normalizeITR(makeSyntheticITR3(), "ITR3", "2026");
    const findings = checkGst(norm, loaded);
    const codes = new Set(findings.map((f) => f.code));
    assert.ok(codes.has("GSTR3B_TURNOVER_MISMATCH"));
    assert.ok(codes.has("GSTR3B_EXCEEDS_GROSS_RECEIPTS"));
    assert.ok(codes.has("GSTR1_VS_GSTR3B_MISMATCH"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("checkOrigITR and checkPrevITR validate revised return fields and continuity", () => {
  const prevDoc = makeSyntheticITR3({
    Form_ITR3: { FormName: "ITR-3", AssessmentYear: "2025" },
    ScheduleCFL: {
      TotalLossCFSummary: { LossSummaryDetail: { BusLossOthThanSpecLossCF: 10000, TotalLTCGPTILossCF: 5000 } },
    },
    ScheduleAMTC: { TotBalAMTCreditCF: 4000 },
    ScheduleFA: { DetailsForiegnBank: [{ ForeignAccountNumber: "FA-999" }] },
  });
  prevDoc.ITR.ITR3.ScheduleTDS2.TDSOthThanSalaryDtls[0].AmtCarriedFwd = 2000;
  prevDoc.ITR.ITR3.PartA_GEN1.FilingStatus = { ReturnFileSec: 11, ReceiptNo: "123456789012345" };

  const currDoc = makeSyntheticITR3({
    ScheduleCFL: {
      TotalOfBFLossesEarlierYrs: { LossSummaryDetail: { BusLossOthThanSpecLossCF: 15000, TotalLTCGPTILossCF: 5000 } },
    },
    ScheduleAMTC: { TotBalBF: 6000 },
    ScheduleFA: { DetailsForiegnBank: [] },
  });
  currDoc.ITR.ITR3.PartA_GEN1.FilingStatus = { ReturnFileSec: 17, ReceiptNo: "", OrigRetFiledDate: "" };

  const prevNorm = normalizeITR(prevDoc, "ITR3", "2025");
  const currNorm = normalizeITR(currDoc, "ITR3", "2026");

  const prevCodes = new Set(checkPrevITR(currNorm, prevNorm).map((f) => f.code));
  assert.ok(prevCodes.has("PREV_CFL_OVERCLAIMED"));
  assert.ok(prevCodes.has("PREV_AMTC_OVERCLAIMED"));
  assert.ok(prevCodes.has("PREV_FA_ACCOUNT_DROPPED"));

  const origDocSameAy = makeSyntheticITR3();
  const origNorm = normalizeITR(origDocSameAy, "ITR3", "2026");
  const origCodes = new Set(checkOrigITR(currNorm, origNorm).map((f) => f.code));
  assert.ok(origCodes.has("ORIG_RECEIPT_NO_MISSING"));
  assert.ok(origCodes.has("ORIG_FILING_DATE_MISSING"));
});

test("checkCompanionForms detects missing and confirmed companion forms", () => {
  const doc = makeSyntheticITR3({
    ScheduleTR1: { TotalTaxReliefOutsideIndia: 12000 },
    PartB_TTI: {
      ComputationOfTaxLiability: { TaxRelief: { Section89: 500, Section90: 12000, Section91: 0 } },
      Refund: { BankAccountDtls: { AddtnlBankDetails: [] } },
    },
    PartA_GEN2: { AuditInfo: { LiableSec44ABflg: "Y", AckNum44AB: "ACK123" } },
  });
  const norm = normalizeITR(doc, "ITR3", "2026");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "itr-val-forms-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "Form_67_Ack.pdf"), "stub");
    const findings = checkCompanionForms(norm, { formsDir: tmpDir });
    const byMsg = new Map(findings.map((f) => [f.path, f]));
    assert.equal(byMsg.get("ScheduleTR1").severity, "info");
    assert.equal(byMsg.get("PartA_GEN2/AuditInfo").severity, "info");
    assert.equal(byMsg.get("PartB_TTI/TaxRelief/Section89").severity, "warning");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("validateDraft04 handles Draft-04 keywords, boolean exclusiveMinimum, and maxErrors", () => {
  const schema = {
    $schema: "http://json-schema.org/draft-04/schema#",
    type: "object",
    required: ["pan", "amt", "items"],
    additionalProperties: false,
    definitions: {
      posInt: { type: "integer", minimum: 0, exclusiveMinimum: true, multipleOf: 10 },
    },
    properties: {
      pan: { type: "string", pattern: "^[A-Z]{5}[0-9]{4}[A-Z]$", minLength: 10, maxLength: 10 },
      amt: { allOf: [{ $ref: "#/definitions/posInt" }, { maximum: 100 }] },
      items: { type: "array", minItems: 1, items: { enum: ["A", "B"] } },
    },
  };

  assert.equal(
    validateDraft04({ pan: "ABCDE1234F", amt: 50, items: ["A"] }, schema).errors.length,
    0
  );

  const bad = validateDraft04({ pan: "BAD", amt: 0, items: [], extra: 1 }, schema);
  const codes = new Set(bad.errors.map((e) => e.code));
  assert.ok(codes.has("SCHEMA_MIN_LENGTH"));
  assert.ok(codes.has("SCHEMA_PATTERN"));
  assert.ok(codes.has("SCHEMA_MINIMUM"));
  assert.ok(codes.has("SCHEMA_MIN_ITEMS"));
  assert.ok(codes.has("SCHEMA_ADDITIONAL_PROPERTY"));

  const capped = checkSchema({ pan: "BAD", amt: 15, items: ["C", "D"], x: 1, y: 2 }, schema, { maxErrors: 2 });
  assert.equal(capped.filter((f) => f.severity === "error").length, 2);
  assert.equal(capped.at(-1).code, "SCHEMA_ERRORS_TRUNCATED");
});

test("diffComputed reports numeric discrepancies and handles null computedDoc", () => {
  const inputDoc = makeSyntheticITR3({
    "PartB-TI": { TotalIncome: 500000, GrossTotalIncome: 500000 },
    PartB_TTI: {
      ComputationOfTaxLiability: {
        IntrstPay: { IntrstPayUs234C: 1200 },
        AggregateTaxInterestLiability: 25000,
      },
    },
  });
  const computedDoc = structuredClone(inputDoc);
  computedDoc.ITR.ITR3["PartB-TI"].TotalIncome = 510000;
  computedDoc.ITR.ITR3.PartB_TTI.ComputationOfTaxLiability.NetTaxLiability = 20000;

  const diffs = diffComputed(inputDoc, computedDoc, "ITR3");
  assert.ok(diffs.some((f) => f.code === "COMPUTED_DIFF" && f.path === "PartB-TI/TotalIncome"));
  assert.ok(diffs.some((f) => f.code === "COMPUTED_OMITTED_TOTAL" && /NetTaxLiability/.test(f.path)));

  const unavail = diffComputed(inputDoc, null, "ITR3");
  assert.equal(unavail[0].code, "COMPUTED_DIFF_UNAVAILABLE");
});

test("CLI supports --help, --skip-engine, --redact, --json, and --fail-on-warnings", () => {
  const helpOut = execFileSync(process.execPath, [CLI_PATH, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /--prefill/);
  assert.match(helpOut, /--26as/);
  assert.match(helpOut, /--schema/);
  assert.match(helpOut, /--diff-computed/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "itr-val-cli-"));
  try {
    const doc = makeSyntheticITR3({
      ScheduleTR1: { TotalTaxReliefOutsideIndia: 5000 },
    });
    const docPath = path.join(tmpDir, "ret.json");
    const schPath = path.join(tmpDir, "schema.json");
    fs.writeFileSync(docPath, JSON.stringify(doc));
    fs.writeFileSync(
      schPath,
      JSON.stringify({
        $schema: "http://json-schema.org/draft-04/schema#",
        type: "object",
        required: ["ITR"],
        properties: { ITR: { type: "object", required: ["ITR3"] } },
      })
    );

    const okRun = spawnSync(
      process.execPath,
      [CLI_PATH, docPath, "--skip-engine", "--schema", schPath, "--companion-forms", "--redact", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(okRun.status, 0);
    const parsed = JSON.parse(okRun.stdout);
    assert.equal(parsed.form, "ITR3");
    assert.equal(parsed.utility_version, "skipped");
    assert.equal(parsed.check_counts.error, 0);
    assert.equal(parsed.check_counts.warning, 1);

    const warnFail = spawnSync(
      process.execPath,
      [CLI_PATH, docPath, "--skip-engine", "--companion-forms", "--fail-on-warnings", "--quiet"],
      { encoding: "utf8" }
    );
    assert.equal(warnFail.status, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
