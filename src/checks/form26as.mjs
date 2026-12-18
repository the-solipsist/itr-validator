import {
  approxDiff,
  finding,
  normDate,
  normStr,
  normUpper,
  toInt,
  toNum,
} from "./normalize.mjs";

const DELIM = "^";

const KNOWN_COLS = new Set([
  "tan of deductor",
  "tan of collector",
  "section",
  "bsr code",
  "amount paid / credited(rs.)",
  "total amount paid / credited(rs.)",
  "amount paid / debited(rs.)",
  "total amount paid / debited(rs.)",
  "amount of refund(rs.)",
  "total default",
  "total tds deposited(rs.)",
  "total tcs deposited(rs.)",
  "acknowledgement number",
  "major head",
]);

function isHeaderRow(fields) {
  const low = fields.map((f) => f.trim().toLowerCase());
  const hasSr = low.includes("sr. no.") || low.includes("sl. no.");
  if (!hasSr && !low.includes("bsr code")) return false;
  return low.some((f) => KNOWN_COLS.has(f));
}

function rowObject(header, fields) {
  const obj = {};
  for (let i = 0; i < header.length; i++) {
    const k = header[i];
    if (k) obj[k] = normStr(fields[i]);
  }
  return obj;
}

export function parse26AS(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const tds = new Map();
  const tcs = new Map();
  const tds194 = [];
  const refunds = [];
  const challans = [];
  const defaults = [];
  const unmatchedBookings = [];
  let hasPartC = false;
  let skippedRows = 0;

  let part = "";
  let headers = {};
  let activeTan = "";

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const partMatch = trimmed.match(/PART-([IVX]+|C)\b/i);
    if (partMatch && line.includes(DELIM) && line.split(DELIM).length < 5) {
      part = `PART-${partMatch[1].toUpperCase()}`;
      if (part === "PART-C") hasPartC = true;
      headers = {};
      activeTan = "";
      continue;
    }

    if (!line.includes(DELIM)) continue;
    let fields = line.split(DELIM);

    if (isHeaderRow(fields)) {
      const low = fields.map((f) => f.trim().toLowerCase());
      const kind = low.includes("section") ? "detail" : "summary";
      headers[kind] = low;
      continue;
    }

    const kind = /^\d+$/.test(normStr(fields[0])) ? "summary" : "detail";
    const header = headers[kind];
    if (!header || fields.length < 3) continue;
    // TRACES exports often append a trailing '^' to data rows but not header rows
    if (fields.length === header.length + 1 && normStr(fields[fields.length - 1]) === "") {
      fields = fields.slice(0, -1);
    }
    if (fields.length !== header.length) {
      skippedRows += 1;
      continue;
    }

    const serial = kind === "summary" ? normStr(fields[0]) : normStr(fields[1]);
    if (!/^\d+$/.test(serial)) continue;

    const rec = rowObject(header, fields);

    if (part === "PART-I" || part === "PART-II" || part === "PART-A") {
      if (kind === "summary") {
        const tan = normUpper(rec["tan of deductor"]);
        activeTan = tan;
        if (!tan) continue;
        const entry = tds.get(tan) || {
          tan,
          name: normStr(rec["name of deductor"]),
          gross: 0,
          deducted: 0,
          deposited: 0,
          sections: new Set(),
        };
        entry.gross += toNum(rec["total amount paid / credited(rs.)"]);
        entry.deducted += toNum(rec["total tax deducted(rs.)"]);
        entry.deposited += toNum(rec["total tds deposited(rs.)"]);
        tds.set(tan, entry);
      } else {
        const sec = normUpper(rec["section"]);
        if (activeTan && tds.has(activeTan) && sec) {
          tds.get(activeTan).sections.add(sec);
        }
        const status = normUpper(rec["status of booking"]);
        if (status && status !== "F" && status !== "O") {
          unmatchedBookings.push({
            part,
            tan: activeTan,
            section: sec,
            status,
            deposited: toInt(rec["tds deposited(rs.)"]),
          });
        }
      }
    } else if (part === "PART-IV" || part === "PART-A2") {
      const amt = toInt(rec["total tds deposited(rs.)"]);
      if (amt > 0) {
        tds194.push({
          ack: normStr(rec["acknowledgement number"]),
          pan: normUpper(rec["pan of deductor"]),
          amount: amt,
        });
      }
    } else if (part === "PART-VI" || part === "PART-B") {
      if (kind === "summary") {
        const tan = normUpper(rec["tan of collector"]);
        activeTan = tan;
        if (!tan) continue;
        const entry = tcs.get(tan) || {
          tan,
          name: normStr(rec["name of collector"]),
          gross: 0,
          collected: 0,
          deposited: 0,
        };
        entry.gross += toNum(rec["total amount paid / debited(rs.)"]);
        entry.collected += toNum(rec["total tax collected(rs.)"]);
        entry.deposited += toNum(rec["total tcs deposited(rs.)"]);
        tcs.set(tan, entry);
      }
    } else if (part === "PART-VII" || part === "PART-D") {
      refunds.push({
        ay: normStr(rec["assessment year"]),
        amount: toInt(rec["amount of refund(rs.)"]),
        interest: toInt(rec["interest(rs.)"]),
      });
    } else if (part === "PART-C") {
      const bsr = normStr(rec["bsr code"]);
      const serialNo = normStr(rec["challan serial number"] ?? rec["challan serial no."] ?? rec["srl no. of challan"]);
      const date = normDate(rec["date of deposit"] ?? rec["date of deposit(dd-mmm-yyyy)"]);
      const amt = toInt(rec["total tax(rs.)"] ?? rec["total amount(rs.)"] ?? rec["amount(rs.)"]);
      if (bsr || serialNo || amt > 0) {
        challans.push({ bsr, date, serial: serialNo, amount: amt });
      }
    } else if (part === "PART-X") {
      const tot = toInt(rec["total default"]);
      if (tot > 0) {
        defaults.push({ fy: normStr(rec["financial year"]), total: tot });
      }
    }
  }

  return {
    tds,
    tcs,
    tds194,
    refunds,
    challans,
    defaults,
    unmatchedBookings,
    hasPartC,
    skippedRows,
  };
}

export function check26AS(norm, parsed) {
  const out = [];
  const source = "26as";

  if (parsed.skippedRows > 0) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "26AS_MALFORMED_ROWS",
        path: "",
        message: `${parsed.skippedRows} Form 26AS row(s) had unexpected column counts and were skipped.`,
      })
    );
  }

  for (const ub of parsed.unmatchedBookings) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "26AS_UNMATCHED_BOOKING",
        path: "ScheduleTDS2",
        message: `26AS ${ub.part} booking status '${ub.status}' (TAN ${ub.tan || "unknown"}, section ${ub.section || "?"}, ₹${ub.deposited.toLocaleString("en-IN")}) is not Final ('F').`,
      })
    );
  }

  for (const def of parsed.defaults) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "26AS_TDS_DEFAULT",
        path: "",
        message: `26AS Part-X shows outstanding TDS/TCS default of ₹${def.total.toLocaleString("en-IN")} for FY ${def.fy || "unknown"}.`,
      })
    );
  }

  // Combine salary + current-year other TDS by TAN
  const rTds = new Map();
  const addRetTan = (tan, gross, claimed) => {
    if (!tan) return;
    const e = rTds.get(tan) || { gross: 0, claimed: 0 };
    e.gross += gross;
    e.claimed += claimed;
    rTds.set(tan, e);
  };
  for (const r of norm.tdsSalary) addRetTan(r.tan, r.gross, r.claimed);
  for (const r of norm.tdsOther) {
    if (r.broughtFwd > 0 && r.deducted === 0) continue;
    addRetTan(r.tan, r.gross, r.claimed);
  }

  for (const [tan, f] of parsed.tds) {
    const dep = Math.round(f.deposited);
    const gross = Math.round(f.gross);
    const r = rTds.get(tan);
    if (!r) {
      if (dep > 0) {
        out.push(
          finding({
            severity: "warning",
            source,
            code: "26AS_TDS_MISSING_TAN",
            path: "ScheduleTDS2",
            message: `26AS deductor TAN ${tan} (deposited ₹${dep.toLocaleString("en-IN")} on ₹${gross.toLocaleString("en-IN")}) is absent from return TDS.`,
          })
        );
      }
      continue;
    }
    if (r.claimed > dep + 1) {
      out.push(
        finding({
          severity: "error",
          source,
          code: "26AS_TDS_OVERCLAIMED",
          path: "ScheduleTDS2",
          message: `TAN ${tan}: return claims TDS ₹${r.claimed.toLocaleString("en-IN")}, exceeding 26AS deposited ₹${dep.toLocaleString("en-IN")}.`,
        })
      );
    } else if (r.claimed < dep - 1) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "26AS_TDS_UNDERCLAIMED",
          path: "ScheduleTDS2",
          message: `TAN ${tan}: return claims TDS ₹${r.claimed.toLocaleString("en-IN")} vs 26AS deposited ₹${dep.toLocaleString("en-IN")}.`,
        })
      );
    }
    if (r.gross < gross - 1) {
      out.push(
        finding({
          severity: "warning",
          source,
          code: "26AS_TDS_GROSS_LOWER",
          path: "ScheduleTDS2",
          message: `TAN ${tan}: return gross ₹${r.gross.toLocaleString("en-IN")} is lower than 26AS ₹${gross.toLocaleString("en-IN")} (check Rule 37BA timing).`,
        })
      );
    }
  }

  for (const [tan, r] of rTds) {
    if (!parsed.tds.has(tan) && r.claimed > 0) {
      out.push(
        finding({
          severity: "error",
          source,
          code: "26AS_TDS_UNCORROBORATED",
          path: "ScheduleTDS2",
          message: `TAN ${tan} claiming TDS ₹${r.claimed.toLocaleString("en-IN")} in return is absent from 26AS.`,
        })
      );
    }
  }

  // PART-IV (194IA/IB/M/S)
  if (parsed.tds194.length > 0) {
    const tds3 = norm.raw.ScheduleTDS3?.TDSonOthThanSal26QB ?? norm.raw.ScheduleTDS3Dtls?.TDS3Details ?? [];
    if (!Array.isArray(tds3) || tds3.length === 0) {
      const total194 = parsed.tds194.reduce((s, r) => s + r.amount, 0);
      out.push(
        finding({
          severity: "warning",
          source,
          code: "26AS_PART_IV_UNCLAIMED",
          path: "ScheduleTDS3",
          message: `26AS Part-IV shows ${parsed.tds194.length} 194IA/IB/M/S credit(s) totaling ₹${total194.toLocaleString("en-IN")}, but ScheduleTDS3 is empty.`,
        })
      );
    }
  }

  // PART-VI TCS
  const rTcs = new Map();
  for (const r of norm.tcs) {
    if (!r.tan) continue;
    rTcs.set(r.tan, (rTcs.get(r.tan) || 0) + r.claimed);
  }
  for (const [tan, f] of parsed.tcs) {
    const dep = Math.round(f.deposited);
    const claimed = rTcs.get(tan);
    if (claimed === undefined) {
      if (dep > 0) {
        out.push(
          finding({
            severity: "warning",
            source,
            code: "26AS_TCS_MISSING_TAN",
            path: "ScheduleTCS",
            message: `26AS collector TAN ${tan} (TCS ₹${dep.toLocaleString("en-IN")}) is absent from ScheduleTCS.`,
          })
        );
      }
      continue;
    }
    if (claimed > dep + 1) {
      out.push(
        finding({
          severity: "error",
          source,
          code: "26AS_TCS_OVERCLAIMED",
          path: "ScheduleTCS",
          message: `Collector TAN ${tan}: TCS claimed ₹${claimed.toLocaleString("en-IN")} exceeds 26AS ₹${dep.toLocaleString("en-IN")}.`,
        })
      );
    }
  }
  for (const [tan, claimed] of rTcs) {
    if (!parsed.tcs.has(tan) && claimed > 0) {
      out.push(
        finding({
          severity: "error",
          source,
          code: "26AS_TCS_UNCORROBORATED",
          path: "ScheduleTCS",
          message: `Collector TAN ${tan} claiming TCS ₹${claimed.toLocaleString("en-IN")} is absent from 26AS.`,
        })
      );
    }
  }

  // Challans (legacy PART-C)
  if (parsed.hasPartC || parsed.challans.length > 0) {
    const cKey = (c) => `${c.bsr}|${c.date}|${c.serial}`;
    const pMap = new Map(parsed.challans.map((c) => [cKey(c), c]));
    const rMap = new Map(norm.challans.map((c) => [cKey(c), c]));
    for (const [k, rc] of rMap) {
      const pc = pMap.get(k);
      if (!pc) {
        out.push(
          finding({
            severity: "error",
            source,
            code: "26AS_CHALLAN_MISSING",
            path: "ScheduleIT",
            message: `Challan (BSR ${rc.bsr}, date ${rc.date}, serial ${rc.serial}, ₹${rc.amount.toLocaleString("en-IN")}) is absent from 26AS Part-C.`,
          })
        );
      } else if (approxDiff(rc.amount, pc.amount, 1)) {
        out.push(
          finding({
            severity: "error",
            source,
            code: "26AS_CHALLAN_AMOUNT_MISMATCH",
            path: "ScheduleIT",
            message: `Challan ${rc.bsr}/${rc.serial}: return ₹${rc.amount.toLocaleString("en-IN")} vs 26AS ₹${pc.amount.toLocaleString("en-IN")}.`,
          })
        );
      }
    }
    for (const [k, pc] of pMap) {
      if (!rMap.has(k) && pc.amount > 0) {
        out.push(
          finding({
            severity: "warning",
            source,
            code: "26AS_CHALLAN_UNCLAIMED",
            path: "ScheduleIT",
            message: `26AS Part-C challan (BSR ${pc.bsr}, serial ${pc.serial}, ₹${pc.amount.toLocaleString("en-IN")}) is omitted from ScheduleIT.`,
          })
        );
      }
    }
  } else if (norm.challans.length > 0) {
    out.push(
      finding({
        severity: "info",
        source,
        code: "26AS_NO_PART_C",
        path: "ScheduleIT",
        message: `This 26AS export has no Part-C challan section; pass decrypted AIS JSON (--ais) to verify ${norm.challans.length} ScheduleIT challan(s).`,
      })
    );
  }

  // Refund interest from PART-VII
  const refundInt = parsed.refunds.reduce((s, r) => s + r.interest, 0);
  if (refundInt > 0 && norm.otherIncome.refundInterest < refundInt - 1) {
    out.push(
      finding({
        severity: "warning",
        source,
        code: "26AS_REFUND_INTEREST_LOWER",
        path: "ScheduleOS",
        message: `26AS Part-VII shows refund interest of ₹${refundInt.toLocaleString("en-IN")}, vs return ₹${norm.otherIncome.refundInterest.toLocaleString("en-IN")}.`,
      })
    );
  }

  return out;
}
