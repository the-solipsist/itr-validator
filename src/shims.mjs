import fs from "node:fs";
import path from "node:path";

export class Subject {
  constructor() {
    this._observers = [];
  }
  next(val) {
    for (const fn of this._observers) {
      try {
        fn(val);
      } catch {
        // ignore listener errors in headless shims
      }
    }
  }
  complete() {}
  subscribe(fn) {
    if (typeof fn === "function") this._observers.push(fn);
    return { unsubscribe() {} };
  }
  asObservable() {
    return this;
  }
}

export class AsyncSubject extends Subject {
  constructor() {
    super();
    this._hasValue = false;
    this._value = undefined;
    this._completed = false;
  }
  next(val) {
    this._hasValue = true;
    this._value = val;
    if (this._completed) super.next(val);
  }
  complete() {
    this._completed = true;
    if (this._hasValue) super.next(this._value);
  }
  subscribe(fn) {
    if (this._completed && this._hasValue && typeof fn === "function") {
      fn(this._value);
      return { unsubscribe() {} };
    }
    return super.subscribe(fn);
  }
}

export class BehaviorSubject extends Subject {
  constructor(initial) {
    super();
    this._value = initial;
  }
  get value() {
    return this._value;
  }
  getValue() {
    return this._value;
  }
  next(val) {
    this._value = val;
    super.next(val);
  }
  subscribe(fn) {
    if (typeof fn === "function") fn(this._value);
    return super.subscribe(fn);
  }
}

function loadJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return {};
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function resolveDottedKey(dict, key) {
  if (!key || typeof key !== "string") return undefined;
  if (Object.hasOwn(dict, key)) return dict[key];
  let cur = dict;
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return typeof cur === "string" ? cur : undefined;
}

function interpolate(text, params) {
  if (!params || typeof params !== "object" || typeof text !== "string") return text;
  return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (m, k) =>
    Object.hasOwn(params, k) ? String(params[k]) : m
  );
}

export function createTranslateService(extractedDir, form) {
  const i18nDir = path.join(extractedDir, "i18n");
  const globalEn = loadJsonIfExists(path.join(i18nDir, "en.json"));
  const itrOnlineEn = loadJsonIfExists(path.join(i18nDir, "itr-online.en.json"));
  const formEn = loadJsonIfExists(path.join(i18nDir, `${form.toLowerCase()}.en.json`));

  function lookup(key, params) {
    for (const dict of [formEn, itrOnlineEn, globalEn]) {
      const val = resolveDottedKey(dict, key);
      if (val !== undefined) return interpolate(val, params);
    }
    return key;
  }

  return {
    currentLang: "en",
    instant(key, params) {
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) out[k] = lookup(k, params);
        return out;
      }
      return lookup(key, params);
    },
    get(key, params) {
      const val = this.instant(key, params);
      return {
        subscribe(fn) {
          if (typeof fn === "function") fn(val);
          return { unsubscribe() {} };
        },
      };
    },
    use() {
      return this.get("");
    },
    setDefaultLang() {},
    reloadLang() {
      return this.get("");
    },
  };
}

function makeDummyElement() {
  const noop = () => {};
  const classList = {
    add: noop,
    remove: noop,
    toggle: noop,
    contains: () => false,
  };
  const style = new Proxy({}, { get: () => "", set: () => true });
  const target = {
    value: "",
    innerText: "",
    innerHTML: "",
    textContent: "",
    disabled: false,
    checked: false,
    style,
    classList,
    focus: noop,
    blur: noop,
    click: noop,
    scrollIntoView: noop,
    addEventListener: noop,
    removeEventListener: noop,
    setAttribute: noop,
    getAttribute: () => null,
    removeAttribute: noop,
    appendChild: () => target,
    remove: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }),
  };
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      return noop;
    },
  });
}

export function createDomShims() {
  const dummyElem = makeDummyElement();
  const storage = () => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
      setItem: (k, v) => m.set(String(k), String(v)),
      removeItem: (k) => m.delete(String(k)),
      clear: () => m.clear(),
      key: (i) => Array.from(m.keys())[i] ?? null,
      get length() {
        return m.size;
      },
    };
  };
  const documentShim = new Proxy(
    {
      body: dummyElem,
      documentElement: dummyElem,
      createElement: () => makeDummyElement(),
      getElementById: (id) => (id === "skipToMainContent" ? dummyElem : null),
      getElementsByName: () => [],
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    {
      get(obj, prop) {
        if (prop in obj) return obj[prop];
        return () => {};
      },
    }
  );
  const windowShim = {
    location: { href: "http://localhost/", hash: "" },
    getComputedStyle: () => ({}),
    scroll: () => {},
    scrollTo: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return {
    document: documentShim,
    window: windowShim,
    navigator: { userAgent: "Mozilla/5.0 (Node.js) itr-validator" },
    localStorage: storage(),
    sessionStorage: storage(),
  };
}

export function createServiceShims(extractedDir, form, { doc = null } = {}) {
  const translateService = createTranslateService(extractedDir, form);

  const dialog = {
    open() {
      return {
        afterClosed() {
          return {
            subscribe() {
              return { unsubscribe() {} };
            },
          };
        },
        close() {},
      };
    },
  };

  const router = {
    url: `/foreturns-ay26/fo-${form.toLowerCase()}-ay2026/fo-internal-validation`,
    navigate: async () => true,
    navigateByUrl: async () => true,
  };

  const foUtilService = {
    detectLanguage: new Subject(),
  };

  const itrSharedService = {
    getEnvironment: () => ({ online: false, pt: false }),
    getLangbyItr: () => "en",
  };

  const itrOnlineService = {
    isOnlineApp: false,
    environment: { online: false, pt: false },
    checkForDarkTheme: () => false,
  };

  const commonService = {
    getReturnFileSec(itr) {
      const formObj = doc?.ITR?.[itr];
      return Number(formObj?.PartA_GEN1?.FilingStatus?.ReturnFileSec ?? 11);
    },
    insertSlaWithStatus() {},
    saveJsonDraft() {},
    showToastMsg() {},
  };

  const zone = {
    runOutsideAngular: (fn) => (typeof fn === "function" ? fn() : undefined),
    run: (fn) => (typeof fn === "function" ? fn() : undefined),
  };

  return {
    translateService,
    dialog,
    router,
    foUtilService,
    itrSharedService,
    itrOnlineService,
    commonService,
    zone,
    http: {},
    route: { parent: null },
  };
}

export class CustomPopupDialogComponent {}

export const WailsService = {
  drafts: {},
  async callWails() {
    return "{}";
  },
};

export class DynamicTranslateLoader {
  constructor(http) {
    this.http = http;
  }
  getTranslation() {
    return { subscribe: () => ({ unsubscribe() {} }) };
  }
}

export function createModuleGlobals(translateService) {
  function ShimmedTranslateService() {
    return translateService;
  }
  return {
    __rxjs: { AsyncSubject, Subject, BehaviorSubject },
    __ngxTranslate: {
      TranslateService: ShimmedTranslateService,
      TranslateStore: class {},
      TranslateDefaultParser: class {},
      TranslateFakeCompiler: class {},
      FakeMissingTranslationHandler: class {},
    },
    __itrShared: {},
    DynamicTranslateLoader,
    CustomPopupDialogComponent,
    WailsService,
  };
}

export function redact(text) {
  return String(text)
    .replace(/\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/g, "<GSTIN>")
    .replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "<EMAIL>")
    .replace(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/g, "<PAN>")
    .replace(/\b[A-Z]{4}[0-9]{5}[A-Z]\b/g, "<TAN>")
    .replace(/\b[A-Z]{4}0[A-Z0-9]{6}\b/g, "<IFSC>")
    .replace(/\b\d{12}\b/g, "<AADHAAR>")
    .replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, "<DATE>")
    .replace(/(?:₹|Rs\.?\s*)-?[\d,]+(?:\.\d+)?/g, "<AMT>")
    .replace(/-?\b\d{1,3}(?:,\d{2,3})+(?:\.\d+)?\b/g, "<AMT>")
    .replace(/\b\d{5,}\b/g, "<NUM>");
}
