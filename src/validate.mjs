import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadFormRuntime, readManifest } from "./loader.mjs";
import { createServiceShims } from "./shims.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_EXTRACTED_DIR = path.resolve(__dirname, "..", "extracted");

const PATH_ALIASES = {
  parta_gen: new Set(["parta_gen1", "parta_gen2"]),
  itr3schedulebp: new Set(["itr3schedulebp"]),
  schedulebp: new Set(["schedulebp", "itr3schedulebp"]),
  taxpaid: new Set(["partb_tti", "scheduleit", "scheduletds1", "scheduletds2", "scheduletds3", "scheduletcs"]),
  scheduleit: new Set(["scheduleit", "taxpayments"]),
  partb_ti: new Set(["partbti", "partb_ti", "partb-ti"]),
  personal_information: new Set(["personalinfo"]),
  gross_total_income: new Set(["incomeanddeductions", "incomedeductions"]),
  total_deductions: new Set(["incomeanddeductions", "incomedeductions", "usrdeductundchapvia"]),
  total_tax_liability: new Set(["taxcomputation"]),
  tax_paid: new Set(["taxpaid", "tds1", "tds2", "tdsonoththansals", "tds3", "scheduletcs", "scheduleit"]),
};

export function detectFormAndAy(doc, { form: formArg = null, ay: ayArg = null } = {}) {
  const itrObj = doc?.ITR;
  if (!itrObj || typeof itrObj !== "object") {
    throw new Error("Input JSON missing top-level 'ITR' object");
  }

  let form;
  if (formArg) {
    form = String(formArg).toUpperCase();
    if (!Object.hasOwn(itrObj, form)) {
      throw new Error(`Requested form ${form} not present in input JSON keys [${Object.keys(itrObj).join(", ")}]`);
    }
  } else {
    const matched = ["ITR1", "ITR2", "ITR3", "ITR4", "ITR5", "ITR6", "ITR7"].filter((k) => Object.hasOwn(itrObj, k));
    if (matched.length !== 1) {
      throw new Error(`Cannot uniquely auto-detect ITR form from keys [${Object.keys(itrObj).join(", ")}]`);
    }
    form = matched[0];
  }

  const body = itrObj[form];
  const formMeta = body && typeof body === "object" ? body[`Form_${form}`] : null;
  const ay = String(ayArg || formMeta?.AssessmentYear || "2026");
  return { form, ay };
}

function isScheduleAbsent(errPath, presentKeysLower) {
  if (!errPath) return false;
  const seg = String(errPath).split("/", 1)[0].trim().toLowerCase();
  if (!seg) return false;
  const normKeys = new Set(Array.from(presentKeysLower, (k) => k.replace(/[_-]/g, "")));
  const segNorm = seg.replace(/[_-]/g, "");
  if (presentKeysLower.has(seg) || normKeys.has(segNorm)) return false;
  const aliasSet = PATH_ALIASES[seg];
  if (aliasSet) {
    for (const a of aliasSet) {
      if (presentKeysLower.has(a) || normKeys.has(a.replace(/[_-]/g, ""))) return false;
    }
  }
  return true;
}

function detectUiStrictness(errItem, doc, form) {
  const body = doc?.ITR?.[form];
  if (!body || typeof body !== "object") return false;
  const field = String(errItem?.fieldName ?? "").toLowerCase();
  const pathStr = String(errItem?.path ?? "").toLowerCase();
  const msg = String(errItem?.err ?? "").toLowerCase();

  // 1. ITR-4 44AD unrounded 0.06 * gross float comparison vs Excel VBA integer floor
  if (
    field.includes("44ad") ||
    pathStr.includes("schedulebp") ||
    msg.includes("6%") ||
    msg.includes("presumptive")
  ) {
    const p44 = body.ScheduleBP?.PersumptiveInc44AD;
    if (p44 && typeof p44 === "object") {
      const grossBank = Number(p44.GrsTrnOverBank ?? 0);
      const decl6 = Number(p44.PersumptiveInc44AD6Per ?? 0);
      if (grossBank > 0 && Math.floor(grossBank * 0.06) === decl6 && decl6 < grossBank * 0.06) {
        return true;
      }
    }
  }

  // 2. Optional Seventh Proviso sub-clause Y/N flags omitted when SeventhProvisio139 == "Y"
  const fsObj = body.FilingStatus || body.PartA_GEN1?.FilingStatus;
  if (
    String(fsObj?.SeventhProvisio139 || "").toUpperCase() === "Y" &&
    (pathStr.includes("filing") || pathStr.includes("parta_gen") || msg.includes("proviso") || msg.includes("139"))
  ) {
    const optFlags = [
      "DepAmtAggAmtExcd1CrPrYrFlg",
      "IncrExpAggAmt2LkTrvFrgnCntryFlg",
      "IncrExpAggAmt1LkElctrctyPrYrFlg",
    ];
    if (optFlags.some((k) => !(k in (fsObj || {})))) {
      return true;
    }
  }

  // 3. "OTH" other-income row missing OthSrcOthNatOfInc detail text in UI wizard
  const others =
    body.IncomeDeductions?.OthersInc?.OthersIncDtlsOthSrc ??
    body.ITR1_IncomeDeductions?.OthersInc?.OthersIncDtlsOthSrc ??
    [];
  if (Array.isArray(others) && (msg.includes("other") || pathStr.includes("income") || field.includes("nature"))) {
    if (others.some((r) => String(r?.OthSrcNatureDesc || "").toUpperCase() === "OTH" && !String(r?.OthSrcOthNatOfInc || "").trim())) {
      return true;
    }
  }

  return false;
}

export function validateITR(doc, options = {}) {
  const startMs = performance.now();
  const extractedDir = path.resolve(options.extractedDir || DEFAULT_EXTRACTED_DIR);
  const { form, ay } = detectFormAndAy(doc, { form: options.form, ay: options.ay });
  const routingAy = ay.length >= 4 ? ay.slice(2) : ay;

  const services = createServiceShims(extractedDir, form, { doc });
  const { core, formBundle } = loadFormRuntime(extractedDir, form, {
    translateService: services.translateService,
    debug: Boolean(options.debug),
  });
  const { RootService, JSONService, MapService } = core;

  const rootService = new RootService(services.itrSharedService, services.router);
  rootService.selectedITR = form;
  rootService.assessmentYear = ay;
  rootService.routingAy = routingAy;
  rootService.modeOfDataImport = "import_json";
  rootService.importModeFlag = true;
  rootService.importedPrefillStr = "";
  rootService.importedFormJsonStr = JSON.stringify(doc);

  const schedKey = `selectedSchedulesData${form}`;
  rootService[schedKey] = formBundle.schedulesData ? JSON.parse(formBundle.schedulesData) : [];

  const jsonService = new JSONService(
    rootService,
    services.translateService,
    services.foUtilService,
    services.http,
    services.dialog,
    services.route,
    services.router,
    services.itrSharedService,
    services.zone
  );

  const mapService = new MapService(
    services.commonService,
    jsonService,
    services.router,
    rootService,
    services.dialog,
    services.foUtilService,
    services.http,
    services.itrOnlineService,
    services.itrSharedService
  );
  // Ensure MapService has translateService if any rule calls this.translateService
  if (!mapService.translateService) {
    mapService.translateService = services.translateService;
  }

  JSONService.setServiceMap(formBundle.staticMap, formBundle.jTree);
  mapService.setServiceMap(formBundle.buildChangeMap(jsonService));

  jsonService.importDataFromFormJSON(form);
  mapService.InitiateBreadCrumbs(form);
  mapService.triggerAllFormulae();
  mapService.modifyInternalJSON(form);
  const rawErrors = mapService.validateJSON(form) || [];

  let computedDoc = null;
  if (options.includeComputed) {
    try {
      if (jsonService.internalJson && typeof jsonService.internalJson === "object") {
        computedDoc = JSON.parse(JSON.stringify(jsonService.internalJson));
      }
    } catch {
      computedDoc = null;
    }
  }

  const presentKeysLower = new Set(Object.keys(doc.ITR[form]).map((k) => k.toLowerCase()));
  const errors = rawErrors.map((e) => {
    const fieldName = String(e?.fieldName ?? "");
    const errPath = String(e?.path ?? "");
    const errMsg = String(e?.err ?? "");
    const item = {
      fieldName,
      path: errPath,
      err: errMsg,
      schedule_absent: isScheduleAbsent(errPath, presentKeysLower),
    };
    item.ui_strictness = detectUiStrictness(item, doc, form);
    return item;
  });

  const manifest = readManifest(extractedDir);
  return {
    form,
    ay,
    utilityVersion: manifest?.version || "unknown",
    durationMs: Math.round(performance.now() - startMs),
    errors,
    ...(options.includeComputed ? { computedDoc } : {}),
  };
}
