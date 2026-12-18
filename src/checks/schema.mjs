import { finding } from "./normalize.mjs";

function jsonType(val) {
  if (val === null) return "null";
  if (Array.isArray(val)) return "array";
  if (typeof val === "number") return Number.isInteger(val) ? "integer" : "number";
  return typeof val; // string, boolean, object
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) return false;
  }
  return true;
}

function resolvePointer(root, ref, cache) {
  if (cache.has(ref)) return cache.get(ref);
  if (ref === "#") {
    cache.set(ref, root);
    return root;
  }
  if (!ref.startsWith("#/")) {
    throw new Error(`Unsupported external or relative JSON Schema $ref: ${ref}`);
  }
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur = root;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object" || !Object.hasOwn(cur, part)) {
      throw new Error(`Unresolvable JSON Schema $ref: ${ref}`);
    }
    cur = cur[part];
  }
  cache.set(ref, cur);
  return cur;
}

function compilePattern(pat, cache) {
  if (cache.has(pat)) return cache.get(pat);
  let re = null;
  try {
    re = new RegExp(pat, "u");
  } catch {
    try {
      re = new RegExp(pat);
    } catch {
      re = null;
    }
  }
  cache.set(pat, re);
  return re;
}

export function validateDraft04(doc, schema, { maxErrors = 200 } = {}) {
  const refCache = new Map();
  const reCache = new Map();
  const errors = [];
  let truncated = false;

  function addErr(dataPath, code, message) {
    if (errors.length >= maxErrors) {
      truncated = true;
      return;
    }
    errors.push({ path: dataPath || "/", code, message });
  }

  function validateNode(val, sch, dataPath, silent = false) {
    if (truncated && !silent) return false;
    if (typeof sch === "boolean") {
      if (!sch) {
        if (!silent) addErr(dataPath, "SCHEMA_FALSE", "Schema disallows value here.");
        return false;
      }
      return true;
    }
    if (!sch || typeof sch !== "object") return true;

    if (typeof sch.$ref === "string") {
      const target = resolvePointer(schema, sch.$ref, refCache);
      return validateNode(val, target, dataPath, silent);
    }

    let ok = true;
    const record = (code, msg) => {
      ok = false;
      if (!silent) addErr(dataPath, code, msg);
    };

    if (Array.isArray(sch.allOf)) {
      for (const sub of sch.allOf) {
        if (!validateNode(val, sub, dataPath, silent)) ok = false;
        if (truncated && !silent) return false;
      }
    }

    if (Array.isArray(sch.anyOf)) {
      let matched = false;
      for (const sub of sch.anyOf) {
        if (validateNode(val, sub, dataPath, true)) {
          matched = true;
          break;
        }
      }
      if (!matched) record("SCHEMA_ANYOF", "Value matches none of the allowed anyOf schemas.");
    }

    if (Array.isArray(sch.oneOf)) {
      let matches = 0;
      for (const sub of sch.oneOf) {
        if (validateNode(val, sub, dataPath, true)) matches += 1;
      }
      if (matches !== 1) {
        record("SCHEMA_ONEOF", `Value matched ${matches} oneOf schemas (expected exactly 1).`);
      }
    }

    if (sch.not !== undefined) {
      if (validateNode(val, sch.not, dataPath, true)) {
        record("SCHEMA_NOT", "Value must not match 'not' subschema.");
      }
    }

    if (sch.type !== undefined) {
      const allowed = Array.isArray(sch.type) ? sch.type : [sch.type];
      const actual = jsonType(val);
      const matchesType = allowed.some((t) => t === actual || (t === "number" && actual === "integer"));
      if (!matchesType) {
        record("SCHEMA_TYPE", `Expected type ${allowed.join("|")}, got ${actual}.`);
        return ok;
      }
    }

    if (Array.isArray(sch.enum)) {
      if (!sch.enum.some((e) => deepEqual(val, e))) {
        record(
          "SCHEMA_ENUM",
          `Value '${typeof val === "object" ? JSON.stringify(val) : String(val)}' is not in enum [${sch.enum.slice(0, 8).join(", ")}${sch.enum.length > 8 ? ", ..." : ""}].`
        );
      }
    }

    if (typeof val === "string") {
      const len = [...val].length;
      if (sch.minLength !== undefined && len < sch.minLength) {
        record("SCHEMA_MIN_LENGTH", `String length ${len} is less than minLength ${sch.minLength}.`);
      }
      if (sch.maxLength !== undefined && len > sch.maxLength) {
        record("SCHEMA_MAX_LENGTH", `String length ${len} exceeds maxLength ${sch.maxLength}.`);
      }
      if (sch.pattern !== undefined) {
        const re = compilePattern(sch.pattern, reCache);
        if (re && !re.test(val)) {
          record("SCHEMA_PATTERN", `Value '${val}' does not match pattern /${sch.pattern}/.`);
        }
      }
    }

    if (typeof val === "number") {
      if (sch.minimum !== undefined) {
        if (sch.exclusiveMinimum === true ? !(val > sch.minimum) : val < sch.minimum) {
          record(
            "SCHEMA_MINIMUM",
            `Value ${val} violates ${sch.exclusiveMinimum === true ? ">" : ">="} ${sch.minimum}.`
          );
        }
      }
      if (sch.maximum !== undefined) {
        if (sch.exclusiveMaximum === true ? !(val < sch.maximum) : val > sch.maximum) {
          record(
            "SCHEMA_MAXIMUM",
            `Value ${val} violates ${sch.exclusiveMaximum === true ? "<" : "<="} ${sch.maximum}.`
          );
        }
      }
      if (sch.multipleOf !== undefined && sch.multipleOf > 0) {
        const quotient = val / sch.multipleOf;
        if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
          record("SCHEMA_MULTIPLE_OF", `Value ${val} is not a multiple of ${sch.multipleOf}.`);
        }
      }
    }

    if (Array.isArray(val)) {
      if (sch.minItems !== undefined && val.length < sch.minItems) {
        record("SCHEMA_MIN_ITEMS", `Array has ${val.length} item(s), fewer than minItems ${sch.minItems}.`);
      }
      if (sch.maxItems !== undefined && val.length > sch.maxItems) {
        record("SCHEMA_MAX_ITEMS", `Array has ${val.length} item(s), more than maxItems ${sch.maxItems}.`);
      }
      if (sch.items !== undefined) {
        if (Array.isArray(sch.items)) {
          for (let i = 0; i < val.length; i++) {
            const itemSch = i < sch.items.length ? sch.items[i] : sch.additionalItems;
            if (itemSch !== undefined) {
              if (!validateNode(val[i], itemSch, `${dataPath}/${i}`, silent)) ok = false;
            }
            if (truncated && !silent) return false;
          }
        } else {
          for (let i = 0; i < val.length; i++) {
            if (!validateNode(val[i], sch.items, `${dataPath}/${i}`, silent)) ok = false;
            if (truncated && !silent) return false;
          }
        }
      }
    }

    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      if (Array.isArray(sch.required)) {
        for (const reqKey of sch.required) {
          if (!Object.hasOwn(val, reqKey)) {
            record("SCHEMA_REQUIRED", `Missing required property '${reqKey}'.`);
          }
        }
      }
      const props = sch.properties && typeof sch.properties === "object" ? sch.properties : {};
      for (const k of Object.keys(val)) {
        const childPath = dataPath ? `${dataPath}/${k}` : `/${k}`;
        if (Object.hasOwn(props, k)) {
          if (!validateNode(val[k], props[k], childPath, silent)) ok = false;
        } else if (sch.additionalProperties === false) {
          record("SCHEMA_ADDITIONAL_PROPERTY", `Unexpected property '${k}' (additionalProperties is false).`);
        } else if (sch.additionalProperties && typeof sch.additionalProperties === "object") {
          if (!validateNode(val[k], sch.additionalProperties, childPath, silent)) ok = false;
        }
        if (truncated && !silent) return false;
      }
    }

    return ok;
  }

  validateNode(doc, schema, "");
  return { errors, truncated };
}

export function checkSchema(doc, schema, { maxErrors = 200 } = {}) {
  const { errors, truncated } = validateDraft04(doc, schema, { maxErrors });
  const out = errors.map((e) =>
    finding({
      severity: "error",
      source: "schema",
      code: e.code,
      path: e.path,
      message: e.message,
    })
  );
  if (truncated) {
    out.push(
      finding({
        severity: "info",
        source: "schema",
        code: "SCHEMA_ERRORS_TRUNCATED",
        path: "/",
        message: `Schema error list truncated at ${maxErrors} errors.`,
      })
    );
  }
  return out;
}
