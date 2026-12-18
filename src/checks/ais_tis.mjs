import {
  approxDiff,
  extractTanFromText,
  finding,
  normDate,
  normStr,
  normUpper,
  toInt,
  toNum,
} from "./normalize.mjs";

function l2Index(labels, candidates) {
  if (!Array.isArray(labels)) return -1;
  const low = labels.map((l) => normStr(l).toLowerCase());
  for (const c of candidates) {
    const idx = low.indexOf(c.toLowerCase());
    if (idx >= 0) return idx;
  }
  for (const c of candidates) {
    const idx = low.findIndex((l) => l.includes(c.toLowerCase()));
    if (idx >= 0) return idx;
  }
  return -1;
}

function l1Index(labels, candidates) {
  if (!Array.isArray(labels)) return -1;
  const cLow = candidates.map((c) => c.toLowerCase());
  for (let i = 0; i < labels.length; i++) {
    const item = labels[i];
    if (typeof item === "string") {
      if (cLow.includes(item.trim().toLowerCase())) return i;
    } else if (item && typeof item === "object") {
      const f = normStr(item.field).toLowerCase();
      const n = normStr(item.name).toLowerCase();
      if (cLow.includes(f) || cLow.includes(n)) return item.seq ?? i;
    }
  }
  for (let i = 0; i < labels.length; i++) {
    const item = labels[i];
    const text =
      typeof item === "string"
        ? item.trim().toLowerCase()
        : `${normStr(item?.field)} ${normStr(item?.name)}`.toLowerCase();
    if (cLow.some((c) => text.includes(c))) {
      return typeof item === "object" && item?.seq != null ? item.seq : i;
    }
  }
  return -1;
}

function classifyBucket({ catCode = "", code = "", category = "" }) {
  const cc = normUpper(catCode);
  const c = normUpper(code);
  const cat = normStr(category).toLowerCase();

  if (cc === "INS" || c.includes("SFT-016(SB)") || cat.includes("interest from savings")) return "savings";
  if (cc === "IND" || c.includes("SFT-016(TD)") || cat.includes("interest from deposit") || cat.includes("term deposit")) {
    return "deposit";
  }
  if (cc === "DIV" || c.includes("SFT-006") || cat.includes("dividend")) return "dividend";
  if (cc === "ITR" || cat.includes("income tax refund")) return "refundInterest";
  if (cc === "SCG" || cc === "SMF" || cat.includes("sale of securities")) return "saleSecurities";
  if (cc === "BRC" || cat.includes("business receipt")) return "businessReceipts";
  if (cc === "GSP" || c.includes("EXC-GSTR1(P)") || cat.includes("gst purchase")) return "gstPurchases";
  if (cc === "GST" || c.includes("EXC-GSTR3B") || c.includes("EXC-GSTR1") || cat.includes("gst turnover")) {
    return "gstTurnover";
  }
  if (cc === "SAL" || cat === "salary" || cat.includes("salary")) return "salary";
  return null;
}

export function parseAIS(json) {
  const root = json?.partB?.sections ? json : json?.jsonData?.partB?.sections ? json.jsonData : null;
  if (!root) {
    throw new Error("Unrecognized or encrypted AIS JSON (missing partB.sections). Decrypt the AIS file first.");
  }

  const sftBuckets = {
    savings: 0,
    deposit: 0,
    dividend: 0,
    refundInterest: 0,
    saleSecurities: 0,
    businessReceipts: 0,
    gstTurnover: 0,
    salary: 0,
  };
  const tdsBuckets = {
    savings: 0,
    deposit: 0,
    dividend: 0,
    refundInterest: 0,
    businessReceipts: 0,
    salary: 0,
  };
  const tdsEntries = [];
  const tcsEntries = [];
  const challans = [];
  let hasBothInterestSources = false;

  for (const sec of root.partB.sections) {
    const secKey = normStr(sec?.sectionKey);
    for (const elem of Array.isArray(sec?.elements) ? sec.elements : []) {
      const l2Labels = elem?.l2?.columnLabel;
      const l2Rows = elem?.l2?.columnData;
      const l1Labels = elem?.l1?.columnLabel;
      const l1Rows = elem?.l1?.columnData;

      if (Array.isArray(l2Rows) && l2Rows.length > 0 && Array.isArray(l2Labels)) {
        const idxCat = l2Index(l2Labels, ["Information Category"]);
        const idxCode = l2Index(l2Labels, ["Information Code"]);
        const idxSrc = l2Index(l2Labels, ["Information Source"]);
        const idxAmt = l2Index(l2Labels, ["Amount"]);
        const idxCatCode = l2Index(l2Labels, ["Information Category Code"]);
        const idxDerived = l2Index(l2Labels, ["Derived Amount"]);

        for (const row of l2Rows) {
          if (!Array.isArray(row)) continue;
          const category = idxCat >= 0 ? normStr(row[idxCat]) : normStr(elem?.title);
          const code = idxCode >= 0 ? normStr(row[idxCode]) : "";
          const source = idxSrc >= 0 ? normStr(row[idxSrc]) : "";
          const catCode = idxCatCode >= 0 ? normStr(row[idxCatCode]) : "";
          const rawAmt = idxAmt >= 0 ? toNum(row[idxAmt]) : 0;
          const rawDerived = idxDerived >= 0 && normStr(row[idxDerived]) !== "" ? toNum(row[idxDerived]) : null;
          const effective = Math.round(rawDerived !== null ? rawDerived : rawAmt);

          const bucket = classifyBucket({ catCode, code, category });
          if (bucket && bucket !== "gstPurchases") {
            if (secKey === "tdsTcs") {
              if (Object.hasOwn(tdsBuckets, bucket)) tdsBuckets[bucket] += effective;
            } else if (Object.hasOwn(sftBuckets, bucket)) {
              sftBuckets[bucket] += effective;
            }
          }

          if (secKey === "tdsTcs") {
            let depSum = 0;
            let grossSum = 0;
            if (Array.isArray(l1Rows) && l1Rows.length > 0) {
              const idxStatus = l1Index(l1Labels, ["status", "Status"]);
              const idxDep = l1Index(l1Labels, [
                "amountDeposited",
                "TDS DEPOSITED",
                "TCS COLLECTED",
                "TDS Deposited",
                "TCS Collected",
              ]);
              const idxGross = l1Index(l1Labels, ["amtPaid", "AMOUNT PAID/CREDITED", "Amount Paid/Credited"]);
              for (const r1 of l1Rows) {
                if (!Array.isArray(r1)) continue;
                const st = idxStatus >= 0 ? normStr(r1[idxStatus]).toLowerCase() : "";
                if (st && (st.includes("inactive") || st.includes("deleted") || st.includes("duplicate"))) {
                  continue;
                }
                if (idxDep >= 0) depSum += toNum(r1[idxDep]);
                if (idxGross >= 0) grossSum += toNum(r1[idxGross]);
              }
            }
            const entry = {
              code,
              source,
              tan: extractTanFromText(source),
              gross: Math.round(grossSum || effective),
              deposited: Math.round(depSum),
            };
            if (normUpper(code).startsWith("TCS")) tcsEntries.push(entry);
            else tdsEntries.push(entry);
          }
        }
      }

      if (secKey === "paymentOfTaxes" && Array.isArray(l1Rows) && l1Rows.length > 0 && Array.isArray(l1Labels)) {
        const idxBsr = l1Index(l1Labels, ["bsrCode", "BSR Code"]);
        const idxDate = l1Index(l1Labels, ["dateOfDeposit", "Date of Deposit", "Date"]);
        const idxSerial = l1Index(l1Labels, ["challanSerialNo", "Challan Serial", "SrlNo"]);
        const idxAmt = l1Index(l1Labels, ["taxAmount", "Total Amount", "Amount"]);
        if (idxBsr >= 0 && idxAmt >= 0) {
          for (const r1 of l1Rows) {
            if (!Array.isArray(r1)) continue;
            const bsr = normStr(r1[idxBsr]);
            const amount = toInt(r1[idxAmt]);
            if (bsr || amount > 0) {
              challans.push({
                bsr,
                date: idxDate >= 0 ? normDate(r1[idxDate]) : "",
                serial: idxSerial >= 0 ? normStr(r1[idxSerial]) : "",
                amount,
              });
            }
          }
        }
      }
    }
  }

  for (const k of ["savings", "deposit", "dividend", "businessReceipts"]) {
    if (sftBuckets[k] > 0 && tdsBuckets[k] > 0) hasBothInterestSources = true;
  }

  const buckets = {
    savings: Math.max(sftBuckets.savings, tdsBuckets.savings),
    deposit: Math.max(sftBuckets.deposit, tdsBuckets.deposit),
    dividend: Math.max(sftBuckets.dividend, tdsBuckets.dividend),
    refundInterest: Math.max(sftBuckets.refundInterest, tdsBuckets.refundInterest),
    saleSecurities: sftBuckets.saleSecurities,
    businessReceipts: Math.max(sftBuckets.businessReceipts, tdsBuckets.businessReceipts),
    gstTurnover: sftBuckets.gstTurnover,
    salary: Math.max(sftBuckets.salary, tdsBuckets.salary),
  };

  return { buckets, sftBuckets, tdsBuckets, tdsEntries, tcsEntries, challans, hasBothInterestSources };
}

export function parseTIS(json) {
  const pb = json?.partB?.sections ? json.partB : json?.jsonData?.partB?.sections ? json.jsonData.partB : null;
  if (!pb) {
    throw new Error("Unrecognized or encrypted TIS JSON (missing partB.sections).");
  }

  const elements = [];
  for (const sec of pb.sections) {
    for (const el of Array.isArray(sec?.elements) ? sec.elements : []) {
      if (Array.isArray(el?.l3?.columnLabel) && Array.isArray(el?.l3?.columnData)) {
        elements.push(el);
      }
    }
  }

  const summaryElem =
    elements.find(
      (el) =>
        el.l3.columnLabel.some((c) => normStr(c).toUpperCase() === "INFORMATION CATEGORY") &&
        !/annexure/i.test(normStr(el.title))
    ) || elements[0];

  const buckets = {
    savings: 0,
    deposit: 0,
    dividend: 0,
    refundInterest: 0,
    saleSecurities: 0,
    businessReceipts: 0,
    gstTurnover: 0,
    salary: 0,
  };

  if (summaryElem) {
    const lbl = summaryElem.l3.columnLabel;
    const idxCat = l2Index(lbl, ["INFORMATION CATEGORY"]);
    const idxProc = l2Index(lbl, ["PROCESSED BY SYSTEM"]);
    const idxAcc = l2Index(lbl, ["ACCEPTED BY TAXPAYER", "CONFIRMED BY SOURCE", "DERIVED"]);

    for (const row of summaryElem.l3.columnData) {
      if (!Array.isArray(row)) continue;
      const category = idxCat >= 0 ? normStr(row[idxCat]) : "";
      const bucket = classifyBucket({ category });
      if (!bucket || !Object.hasOwn(buckets, bucket)) continue;
      const acceptedRaw = idxAcc >= 0 ? normStr(row[idxAcc]) : "";
      const processedRaw = idxProc >= 0 ? normStr(row[idxProc]) : "";
      const val = toInt(acceptedRaw !== "" ? acceptedRaw : processedRaw);
      buckets[bucket] += val;
    }
  }

  return { buckets };
}

function compareCommonBuckets(norm, buckets, source) {
  const out = [];

  const incChecks = [
    ["savings", "savings bank interest", norm.otherIncome.savings, "ScheduleOS"],
    ["deposit", "deposit/FD interest", norm.otherIncome.deposit, "ScheduleOS"],
    ["dividend", "dividend income", norm.otherIncome.dividend, "ScheduleOS"],
    ["refundInterest", "income tax refund interest", norm.otherIncome.refundInterest, "ScheduleOS"],
  ];
  for (const [key, label, retVal, path] of incChecks) {
    const extVal = buckets[key] || 0;
    if (extVal <= 0) continue;
    if (retVal < extVal - 1) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: `${source.toUpperCase()}_UNDERREPORTED_${key.toUpperCase()}`,
          path,
          message: `Return ${label} (₹${retVal.toLocaleString("en-IN")}) is lower than ${source.toUpperCase()} (₹${extVal.toLocaleString("en-IN")}).`,
        })
      );
    } else if (retVal > extVal + 1) {
      out.push(
        finding({
          severity: "info",
          source,
          code: `${source.toUpperCase()}_HIGHER_${key.toUpperCase()}`,
          path,
          message: `Return ${label} (₹${retVal.toLocaleString("en-IN")}) exceeds ${source.toUpperCase()} (₹${extVal.toLocaleString("en-IN")}).`,
        })
      );
    }
  }

  if (buckets.salary > 0 && norm.salaryGross < buckets.salary - 1) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: `${source.toUpperCase()}_SALARY_LOWER`,
        path: "ScheduleS",
        message: `Return gross salary (₹${norm.salaryGross.toLocaleString("en-IN")}) is lower than ${source.toUpperCase()} salary (₹${buckets.salary.toLocaleString("en-IN")}).`,
      })
    );
  }

  if (buckets.saleSecurities > 0 && !norm.capitalGains.hasAnyCG) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: `${source.toUpperCase()}_SECURITIES_SALE_NO_CG`,
        path: "ScheduleCG",
        message: `${source.toUpperCase()} reports ₹${buckets.saleSecurities.toLocaleString("en-IN")} in sale of securities/MF units, but no capital gains schedule is populated.`,
      })
    );
  }

  if (buckets.businessReceipts > 0 && norm.business.grossReceipts < buckets.businessReceipts - 1) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: `${source.toUpperCase()}_BUSINESS_RECEIPTS_LOWER`,
        path: "ScheduleBP",
        message: `Return business gross receipts (₹${norm.business.grossReceipts.toLocaleString("en-IN")}) are lower than ${source.toUpperCase()} reported receipts (₹${buckets.businessReceipts.toLocaleString("en-IN")}).`,
      })
    );
  }

  if (buckets.gstTurnover > 0 && approxDiff(norm.business.gstTotal, buckets.gstTurnover, 10)) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: `${source.toUpperCase()}_GST_TURNOVER_MISMATCH`,
        path: "ScheduleGST",
        message: `Return ScheduleGST turnover (₹${norm.business.gstTotal.toLocaleString("en-IN")}) differs from ${source.toUpperCase()} GST turnover (₹${buckets.gstTurnover.toLocaleString("en-IN")}).`,
      })
    );
  }

  return out;
}

export function checkAIS(norm, parsed) {
  const source = "ais";
  const out = compareCommonBuckets(norm, parsed.buckets, source);

  if (parsed.hasBothInterestSources) {
    out.push(
      finding({
        severity: "info",
        source,
        code: "AIS_SFT_AND_TDS_DEDUP_NOTE",
        path: "ScheduleOS",
        message: `AIS contains both SFT and TDS rows for the same category; used max(SFT, TDS) here (pass --tis for ITD's deduplicated derived values).`,
      })
    );
  }

  // Compare AIS TDS totals against return TDS (salary + current-year other TDS)
  const totalAisTds = parsed.tdsEntries.reduce((s, e) => s + e.deposited, 0);
  const totalRetTds =
    norm.tdsSalary.reduce((s, r) => s + r.claimed, 0) +
    norm.tdsOther
      .filter((r) => !(r.broughtFwd > 0 && r.deducted === 0))
      .reduce((s, r) => s + r.claimed, 0);

  if (totalRetTds > totalAisTds + 1 && totalAisTds >= 0) {
    out.push(
      finding({
        severity: "error",
        source,
        code: "AIS_TDS_OVERCLAIMED",
        path: "ScheduleTDS2",
        message: `Return current-year TDS claimed (₹${totalRetTds.toLocaleString("en-IN")}) exceeds AIS deposited TDS (₹${totalAisTds.toLocaleString("en-IN")}).`,
      })
    );
  } else if (totalAisTds > 0 && totalRetTds < totalAisTds - 1) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "AIS_TDS_UNDERCLAIMED",
        path: "ScheduleTDS2",
        message: `Return current-year TDS claimed (₹${totalRetTds.toLocaleString("en-IN")}) is lower than AIS deposited TDS (₹${totalAisTds.toLocaleString("en-IN")}) — check Rule 37BA timing if accrual-basis.`,
      })
    );
  }

  // Per-TAN check when AIS entries carry TANs
  const aisByTan = new Map();
  for (const e of parsed.tdsEntries) {
    if (!e.tan) continue;
    aisByTan.set(e.tan, (aisByTan.get(e.tan) || 0) + e.deposited);
  }
  if (aisByTan.size > 0) {
    const retByTan = new Map();
    for (const r of norm.tdsSalary) {
      if (r.tan) retByTan.set(r.tan, (retByTan.get(r.tan) || 0) + r.claimed);
    }
    for (const r of norm.tdsOther) {
      if (r.broughtFwd > 0 && r.deducted === 0) continue;
      if (r.tan) retByTan.set(r.tan, (retByTan.get(r.tan) || 0) + r.claimed);
    }
    for (const [tan, aisDep] of aisByTan) {
      const retClaimed = retByTan.get(tan) || 0;
      if (retClaimed > aisDep + 1) {
        out.push(
          finding({
            severity: "error",
            source,
            code: "AIS_TAN_TDS_OVERCLAIMED",
            path: "ScheduleTDS2",
            message: `TAN ${tan}: return TDS claimed (₹${retClaimed.toLocaleString("en-IN")}) exceeds AIS deposited (₹${aisDep.toLocaleString("en-IN")}).`,
          })
        );
      }
    }
  }

  // AIS TCS
  const totalAisTcs = parsed.tcsEntries.reduce((s, e) => s + e.deposited, 0);
  const totalRetTcs = norm.tcs
    .filter((r) => !(r.broughtFwd > 0 && r.collected === 0))
    .reduce((s, r) => s + r.claimed, 0);
  if (totalRetTcs > totalAisTcs + 1) {
    out.push(
      finding({
        severity: "error",
        source,
        code: "AIS_TCS_OVERCLAIMED",
        path: "ScheduleTCS",
        message: `Return TCS claimed (₹${totalRetTcs.toLocaleString("en-IN")}) exceeds AIS TCS collected (₹${totalAisTcs.toLocaleString("en-IN")}).`,
      })
    );
  } else if (totalAisTcs > 0 && totalRetTcs < totalAisTcs - 1) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "AIS_TCS_UNDERCLAIMED",
        path: "ScheduleTCS",
        message: `AIS shows ₹${totalAisTcs.toLocaleString("en-IN")} TCS collected, vs return ₹${totalRetTcs.toLocaleString("en-IN")}.`,
      })
    );
  }

  // AIS paymentOfTaxes challans
  if (parsed.challans.length > 0) {
    const key = (c) => `${c.bsr}|${c.date}|${c.serial}`;
    const pMap = new Map(parsed.challans.map((c) => [key(c), c]));
    const rMap = new Map(norm.challans.map((c) => [key(c), c]));
    for (const [k, rc] of rMap) {
      const pc = pMap.get(k);
      if (!pc) {
        out.push(
          finding({
            severity: "warning",
            source,
            code: "AIS_CHALLAN_MISSING",
            path: "ScheduleIT",
            message: `Challan (BSR ${rc.bsr}, date ${rc.date}, serial ${rc.serial}) is not in AIS paymentOfTaxes.`,
          })
        );
      } else if (approxDiff(rc.amount, pc.amount, 1)) {
        out.push(
          finding({
            severity: "error",
            source,
            code: "AIS_CHALLAN_AMOUNT_MISMATCH",
            path: "ScheduleIT",
            message: `Challan ${rc.bsr}/${rc.serial}: return ₹${rc.amount.toLocaleString("en-IN")} vs AIS ₹${pc.amount.toLocaleString("en-IN")}.`,
          })
        );
      }
    }
  }

  return out;
}

export function checkTIS(norm, parsed) {
  return compareCommonBuckets(norm, parsed.buckets, "tis");
}
