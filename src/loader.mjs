import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { createDomShims, createModuleGlobals } from "./shims.mjs";

const _scriptCache = new Map();

function getCachedScript(filePath) {
  const resolved = path.resolve(filePath);
  const mtimeMs = fs.statSync(resolved).mtimeMs;
  const cached = _scriptCache.get(resolved);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.script;
  }
  const code = fs.readFileSync(resolved, "utf8");
  const script = new vm.Script(code, { filename: resolved });
  _scriptCache.set(resolved, { mtimeMs, script });
  return script;
}

export function loadFormRuntime(extractedDir, form, { translateService, debug = false } = {}) {
  const dir = path.resolve(extractedDir);
  const corePath = path.join(dir, "core.js");
  const lookupsPath = path.join(dir, "lookups.js");
  const formPath = path.join(dir, `${form.toLowerCase()}.js`);
  if (!fs.existsSync(corePath)) {
    throw new Error(`Missing extracted core.js at ${corePath}`);
  }
  if (!fs.existsSync(lookupsPath)) {
    throw new Error(`Missing extracted lookups.js at ${lookupsPath}`);
  }
  if (!fs.existsSync(formPath)) {
    throw new Error(`Form ${form} not extracted at ${formPath}`);
  }

  const dom = createDomShims();
  const mods = createModuleGlobals(translateService);
  const vmConsole = debug
    ? console
    : { log() {}, info() {}, warn() {}, error() {}, debug() {} };

  const sandbox = {
    console: vmConsole,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    structuredClone,
    ...dom,
    ...mods,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const ctx = vm.createContext(sandbox);
  getCachedScript(lookupsPath).runInContext(ctx);
  getCachedScript(corePath).runInContext(ctx);
  if (!ctx.__itrCore?.JSONService) {
    throw new Error("core.js failed to export __itrCore services");
  }
  ctx.__itrShared.JSONService = ctx.__itrCore.JSONService;
  ctx.__itrShared.RootService = ctx.__itrCore.RootService;
  ctx.__itrShared.MapService = ctx.__itrCore.MapService;

  getCachedScript(formPath).runInContext(ctx);
  if (!ctx.__itrForm?.staticMap || !ctx.__itrForm?.buildChangeMap) {
    throw new Error(`${path.basename(formPath)} failed to export __itrForm`);
  }

  return {
    ctx,
    core: ctx.__itrCore,
    formBundle: ctx.__itrForm,
  };
}

export function readManifest(extractedDir) {
  const p = path.join(path.resolve(extractedDir), "manifest.json");
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8"));
}
