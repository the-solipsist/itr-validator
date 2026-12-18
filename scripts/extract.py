#!/usr/bin/env python3
"""Extract standalone Node-compatible CBDT validation JS bundles from ITDe-Filing.

Reads either an already-extracted ``itr-offline`` directory (``--dist-dir``) or
a macOS ``ITDe-Filing-*.dmg_.zip`` / ``.dmg`` / Mach-O binary (``--input``),
extracts ``core.js`` (``RootService``, ``JSONService``, ``MapService`` — without
``CommonFunctionService`` or digest/signing code) plus ``itr{N}.js`` for each
requested form and English i18n JSONs, verifies syntax via ``node --check``, and
writes ``extracted/manifest.json``.

Usage:
    python3 scripts/extract.py --dist-dir ./dist/itr-offline --version 1.2.5
    python3 scripts/extract.py --input ./ITDe-Filing-2026-1.2.5.dmg_.zip
    python3 scripts/extract.py --dist-dir ./dist/itr-offline --forms ITR3,ITR4 --output ./extracted
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUTPUT = str(REPO_ROOT / "extracted")

MH_MAGIC_64 = 0xFEEDFACF
LC_SEGMENT_64 = 0x19
EMBED_PREFIX = b"frontend/dist/"


def find_balanced_end(src: str, open_pos: int) -> int:
    """Return index right after the delimiter matching ``src[open_pos]``.

    Handles single/double/template strings (with ``${...}``), ``//`` line
    comments, ``/* ... */`` block comments, and simple regex literals after
    delimiter/operator tokens so nested braces/parens inside literals don't
    skew depth tracking.
    """
    opener = src[open_pos]
    pairs = {"{": "}", "(": ")", "[": "]"}
    if opener not in pairs:
        raise ValueError(f"Expected opener at {open_pos}, got {opener!r}")
    closer = pairs[opener]

    n = len(src)
    i = open_pos + 1
    depth = 1
    tpl_brace_stack: list[int] = []
    # Track rough JS token context for '/' regex literal disambiguation
    last_sig = opener

    def is_regex_prefix(ch: str) -> bool:
        return ch in "({[=,:;!&|?~+-*%^<>/" or ch == "\n"

    while i < n:
        ch = src[i]

        # Line comment
        if ch == "/" and i + 1 < n and src[i + 1] == "/":
            nl = src.find("\n", i + 2)
            if nl == -1:
                return n
            i = nl + 1
            continue

        # Block comment
        if ch == "/" and i + 1 < n and src[i + 1] == "*":
            end = src.find("*/", i + 2)
            if end == -1:
                raise ValueError(f"Unterminated block comment at {i}")
            i = end + 2
            continue

        # Single or double quoted string
        if ch in ("'", '"'):
            quote = ch
            i += 1
            while i < n:
                c = src[i]
                if c == "\\":
                    i += 2
                elif c == quote:
                    i += 1
                    break
                else:
                    i += 1
            last_sig = "str"
            continue

        # Template literal
        if ch == "`":
            i += 1
            while i < n:
                c = src[i]
                if c == "\\":
                    i += 2
                elif c == "`":
                    i += 1
                    break
                elif c == "$" and i + 1 < n and src[i + 1] == "{":
                    tpl_brace_stack.append(depth)
                    depth += 1
                    i += 2
                    break
                else:
                    i += 1
            last_sig = "`"
            continue

        # Regex literal heuristic (good enough for Angular/webpack bundle JS)
        if ch == "/" and is_regex_prefix(last_sig):
            i += 1
            in_class = False
            while i < n:
                c = src[i]
                if c == "\\":
                    i += 2
                elif c == "[":
                    in_class = True
                    i += 1
                elif c == "]":
                    in_class = False
                    i += 1
                elif c == "/" and not in_class:
                    i += 1
                    while i < n and src[i].isalpha():
                        i += 1
                    break
                elif c == "\n":
                    break
                else:
                    i += 1
            last_sig = "re"
            continue

        # If closing a template expression `${...}`
        if ch == "}" and tpl_brace_stack and depth == tpl_brace_stack[-1] + 1:
            tpl_brace_stack.pop()
            depth -= 1
            i += 1
            # Continue inside the enclosing template literal
            while i < n:
                c = src[i]
                if c == "\\":
                    i += 2
                elif c == "`":
                    i += 1
                    break
                elif c == "$" and i + 1 < n and src[i + 1] == "{":
                    tpl_brace_stack.append(depth)
                    depth += 1
                    i += 2
                    break
                else:
                    i += 1
            last_sig = "`"
            continue

        if ch == opener:
            depth += 1
        elif ch == closer:
            depth -= 1
            if depth == 0:
                return i + 1

        if not ch.isspace():
            last_sig = ch
        i += 1

    raise ValueError(f"Unbalanced {opener} starting at {open_pos}")


def _normalize_webpack_refs(code: str) -> str:
    """Rewrite webpack-mangled external module names to global shim names."""
    code = re.sub(r"_ngx_translate_core__WEBPACK_IMPORTED_MODULE_\d+__", "__ngxTranslate", code)
    code = re.sub(r"rxjs__WEBPACK_IMPORTED_MODULE_\d+__", "__rxjs", code)
    code = re.sub(r"itr_shared__WEBPACK_IMPORTED_MODULE_\d+__", "__itrShared", code)
    return code


def _find_dmg_setup_entry(dmg_path: Path) -> str:
    proc = subprocess.run(["7z", "l", "-slt", str(dmg_path)], capture_output=True, text=True, check=True)
    candidates: list[tuple[int, str]] = []
    cur_path: str | None = None
    cur_size = 0
    for line in proc.stdout.splitlines():
        if line.startswith("Path = "):
            cur_path = line[7:].strip()
            cur_size = 0
        elif line.startswith("Size = "):
            try:
                cur_size = int(line[7:].strip())
            except ValueError:
                cur_size = 0
        elif not line.strip() and cur_path:
            low = cur_path.lower()
            if "/contents/macos/" in low and "setup" in low and not cur_path.endswith("/"):
                candidates.append((cur_size, cur_path))
            cur_path = None
    if cur_path and "/contents/macos/" in cur_path.lower() and "setup" in cur_path.lower():
        candidates.append((cur_size, cur_path))
    if not candidates:
        raise RuntimeError(f"Could not find Wails Setup binary inside {dmg_path}")
    candidates.sort(key=lambda x: -x[0])
    return candidates[0][1]


def _unpack_wails_dist_to(input_path: Path, target_dir: Path) -> Path:
    """Extract frontend/dist/itr-offline from .dmg_.zip, .dmg, or Mach-O binary."""
    if not input_path.exists():
        raise FileNotFoundError(f"Input archive not found: {input_path}")

    with tempfile.TemporaryDirectory(prefix="itr_dmg_") as td:
        td_path = Path(td)
        cand = input_path
        if zipfile.is_zipfile(cand):
            with zipfile.ZipFile(cand) as zf:
                dmgs = [n for n in zf.namelist() if n.lower().endswith(".dmg") and not n.startswith("__MACOSX/")]
                if not dmgs:
                    raise RuntimeError(f"No .dmg inside {cand}")
                cand = Path(zf.extract(dmgs[0], td_path))

        with open(cand, "rb") as fh:
            magic_bytes = fh.read(4)
        if len(magic_bytes) == 4 and struct.unpack("<I", magic_bytes)[0] == MH_MAGIC_64:
            macho_path = cand
        else:
            entry = _find_dmg_setup_entry(cand)
            bin_dir = td_path / "bin"
            bin_dir.mkdir(parents=True, exist_ok=True)
            subprocess.run(["7z", "e", "-y", f"-o{bin_dir}", str(cand), entry], capture_output=True, text=True, check=True)
            macho_path = bin_dir / Path(entry).name

        data = macho_path.read_bytes()

    magic, _cpu, _sub, _ft, ncmds, _scmds, _flg, _res = struct.unpack_from("<IIIIIIII", data, 0)
    if magic != MH_MAGIC_64:
        raise RuntimeError(f"Unsupported Mach-O magic: 0x{magic:x}")

    segs: list[tuple[str, int, int, int, int]] = []
    off = 32
    for _ in range(ncmds):
        cmd, cmdsize = struct.unpack_from("<II", data, off)
        if cmd == LC_SEGMENT_64:
            name_raw, vmaddr, vmsize, fileoff, filesize = struct.unpack_from("<16sQQQQ", data, off + 8)
            segs.append((name_raw.rstrip(b"\x00").decode("ascii", errors="replace"), vmaddr, vmsize, fileoff, filesize))
        off += cmdsize

    def va_to_off(va: int) -> int | None:
        for _name, vm, _vs, fo, fs in segs:
            if vm <= va < vm + fs:
                return fo + (va - vm)
        return None

    for name, _vm, _vs, fo, fs in segs:
        if name not in ("__DATA_CONST", "__DATA"):
            continue
        limit = min(len(data), fo + fs) - 48
        for pos in range(fo, limit + 1, 8):
            nptr, nlen, dptr, dlen = struct.unpack_from("<QQQQ", data, pos)
            if not (14 < nlen <= 260) or dlen > 150_000_000:
                continue
            noff = va_to_off(nptr)
            if noff is None or noff + nlen > len(data):
                continue
            if data[noff:noff + len(EMBED_PREFIX)] != EMBED_PREFIX:
                continue
            try:
                fstr = data[noff:noff + nlen].decode("ascii")
            except UnicodeDecodeError:
                continue
            if fstr.endswith("/") or not fstr.startswith("frontend/dist/itr-offline/"):
                continue
            low = fstr.lower()
            if low.endswith(".js.map") or low.endswith(".css.map"):
                continue
            if "assets/itr-shared/documents/" in low and low.endswith(".pdf"):
                continue
            doff = va_to_off(dptr) if dlen > 0 else 0
            if doff is None or doff + dlen > len(data):
                continue
            rel = fstr[len("frontend/dist/itr-offline/"):]
            out_file = (target_dir / rel).resolve()
            if not str(out_file).startswith(str(target_dir.resolve())):
                raise RuntimeError(f"Unsafe path in embed.FS: {fstr}")
            out_file.parent.mkdir(parents=True, exist_ok=True)
            out_file.write_bytes(data[doff:doff + dlen])

    return target_dir


def extract_class_and_statics(src: str, class_name: str, *, include_statics: bool = True) -> str:
    """Extract ``class <class_name> { ... }`` plus non-Angular static field assignments."""
    m = re.search(rf"\bclass\s+{re.escape(class_name)}\b", src)
    if not m:
        raise RuntimeError(f"Class {class_name} not found")
    brace_pos = src.find("{", m.start())
    if brace_pos == -1:
        raise RuntimeError(f"Opening brace not found for {class_name}")
    class_end = find_balanced_end(src, brace_pos)
    chunk = src[m.start():class_end]

    if not include_statics:
        return chunk

    # Capture non-Angular static lines between `_Name = Name;` and `_Name.ɵfac`
    tail_slice = src[class_end:class_end + 3000]
    alias_re = re.compile(rf"^\s*_{re.escape(class_name)}\s*=\s*{re.escape(class_name)};", re.M)
    ma = alias_re.search(tail_slice)
    if not ma:
        return chunk

    after_alias = tail_slice[ma.end():]
    lines: list[str] = [f"let _{class_name} = {class_name};"]
    for line in after_alias.splitlines():
        s = line.strip()
        if not s:
            continue
        if f"_{class_name}.ɵ" in s or f"{class_name}.ɵ" in s or "ɵɵ" in s:
            break
        if s.startswith(f"_{class_name}.") or s.startswith(f"{class_name}."):
            lines.append(s)
        else:
            break
    if len(lines) > 1:
        chunk += "\n" + "\n".join(lines)
    return chunk


def extract_lookups_js(main_js_path: Path) -> str:
    """Extract pinToState, countries, ifsc, trDTAA, and compacted isin from main.js."""
    src = main_js_path.read_text(encoding="utf-8")
    parts = [
        "// Extracted from ITDe-Filing main.js (pinToState, countries, ifsc, trDTAA, isin)",
        "'use strict';",
    ]
    for var in ("pinToState", "countries", "ifsc", "trDTAA"):
        m = re.search(rf"\b(?:const|let|var)\s+{var}\s*=\s*new Map\(", src)
        if not m:
            raise RuntimeError(f"Lookup map {var} not found in main.js")
        open_p = m.end() - 1
        end_p = find_balanced_end(src, open_p)
        stmt = src[m.start():end_p]
        if end_p < len(src) and src[end_p] == ";":
            stmt += ";"
        parts.append(stmt)

    # Fold `var IN... = "...";` + `var isin = { ... };` into one compact object literal
    m_tr = re.search(r"\bconst trDTAA\s*=\s*new Map\(", src)
    m_is = re.search(r"\bvar isin\s*=\s*\{", src)
    if not m_tr or not m_is:
        raise RuntimeError("Lookup table isin not found in main.js")
    region = src[m_tr.start():m_is.start()]
    isin_vars = dict(re.findall(r"var\s+([A-Za-z0-9_$]+)\s*=\s*(\"[^\"]*\"|'[^']*');", region))
    open_b = src.find("{", m_is.start())
    end_b = find_balanced_end(src, open_b)
    pairs = re.findall(r"([A-Za-z0-9_$]+)\s*:\s*([A-Za-z0-9_$]+)", src[open_b + 1:end_b - 1])
    isin_obj = {}
    for k, v in pairs:
        if v not in isin_vars:
            raise RuntimeError(f"Unresolved ISIN variable {v!r} for key {k!r}")
        raw = isin_vars[v]
        isin_obj[k] = raw[1:-1]
    parts.append(f"const isin = {json.dumps(isin_obj, separators=(',', ':'), ensure_ascii=False)};")
    parts.append("Object.assign(globalThis, { pinToState, countries, ifsc, trDTAA, isin });")
    return "\n\n".join(parts) + "\n"


def extract_core_js(main_js_path: Path) -> str:
    """Extract RootService, JSONService, MapService from main.js."""
    src = main_js_path.read_text(encoding="utf-8")
    parts = [
        "// Extracted from ITDe-Filing main.js (RootService, JSONService, MapService only)",
        "'use strict';",
    ]
    for cname in ("RootService", "JSONService", "MapService"):
        parts.append(extract_class_and_statics(src, cname, include_statics=True))

    parts.append("globalThis.__itrCore = { RootService, JSONService, MapService };")
    code = _normalize_webpack_refs("\n\n".join(parts) + "\n")

    for forbidden in ("generateDigest", "HmacSHA256"):
        if forbidden in code:
            raise RuntimeError(f"Security assertion failed: unexpected token {forbidden!r} in core.js")
    return code


def extract_form_js(wrapper_js_path: Path, form: str) -> tuple[str, dict[str, int]]:
    """Extract staticMap*, createStaticMap, jTree*, schedulesData, ChangeMap* for ``form``."""
    src = wrapper_js_path.read_text(encoding="utf-8")
    parts = [f"// Extracted from {wrapper_js_path.name} for {form}", "'use strict';"]

    # 1. Extract all staticMap<FORM>* Map declarations
    sm_pattern = re.compile(rf"(?:const|let|var)\s+(staticMap{re.escape(form)}[A-Za-z0-9_]*)\s*=\s*new Map\(")
    staticmap_count = 0
    for m in sm_pattern.finditer(src):
        open_paren = m.end() - 1
        end_paren = find_balanced_end(src, open_paren)
        stmt = src[m.start():end_paren]
        if end_paren < len(src) and src[end_paren] == ";":
            stmt += ";"
        parts.append(stmt)
        staticmap_count += 1
    if staticmap_count == 0:
        raise RuntimeError(f"No staticMap{form}* declarations found in {wrapper_js_path.name}")

    # 2. Extract createStaticMap()
    mc = re.search(r"function\s+createStaticMap\s*\([^)]*\)\s*\{", src)
    if not mc:
        raise RuntimeError(f"createStaticMap() not found in {wrapper_js_path.name}")
    c_end = find_balanced_end(src, mc.end() - 1)
    parts.append(src[mc.start():c_end])

    # 3. Extract jTree<FORM>
    mj = re.search(rf"(?:const|let|var)\s+jTree{re.escape(form)}\s*=\s*\{{", src)
    if not mj:
        raise RuntimeError(f"jTree{form} not found in {wrapper_js_path.name}")
    j_end = find_balanced_end(src, mj.end() - 1)
    j_stmt = src[mj.start():j_end]
    if j_end < len(src) and src[j_end] == ";":
        j_stmt += ";"
    parts.append(j_stmt)

    # 4. Extract schedulesData if present
    msd = re.search(r"(?:const|let|var)\s+schedulesData\s*=\s*JSON\.stringify\(", src)
    if msd:
        sd_end = find_balanced_end(src, msd.end() - 1)
        sd_stmt = src[msd.start():sd_end]
        if sd_end < len(src) and src[sd_end] == ";":
            sd_stmt += ";"
        parts.append(sd_stmt)

    # 5. Extract all ChangeMap* classes
    cm_classes: dict[str, str] = {}
    for m in re.finditer(r"\bclass\s+(ChangeMap[A-Za-z0-9_]+)\b", src):
        cname = m.group(1)
        if cname in cm_classes:
            continue
        code = extract_class_and_statics(src, cname, include_statics=False)
        cm_classes[cname] = code
        parts.append(code)

    agg_class = f"ChangeMap{form}Service"
    if agg_class not in cm_classes:
        raise RuntimeError(f"Aggregate class {agg_class} not found in {wrapper_js_path.name}")

    # Parse ChangeMap<FORM>Service constructor parameters to wire buildChangeMap(jsonService)
    m_ctor = re.search(r"constructor\s*\(([^)]*)\)", cm_classes[agg_class])
    if not m_ctor:
        raise RuntimeError(f"Constructor not found on {agg_class}")
    params = [p.strip() for p in m_ctor.group(1).split(",") if p.strip()]
    by_lower = {cn.lower(): cn for cn in cm_classes}
    arg_exprs: list[str] = []
    for p in params:
        cls = by_lower.get(p.lower())
        if not cls:
            raise RuntimeError(f"Cannot map constructor param {p!r} of {agg_class} to a ChangeMap class")
        arg_exprs.append(f"new {cls}(jsonService)")

    agg_prop = f"changeMap{form}"
    parts.append(
        f"""createStaticMap();
function buildChangeMap(jsonService) {{
  const agg = new {agg_class}(
    {",\n    ".join(arg_exprs)}
  );
  return agg.{agg_prop};
}}
globalThis.__itrForm = {{
  staticMap: staticMap{form},
  jTree: jTree{form},
  schedulesData: typeof schedulesData !== "undefined" ? schedulesData : null,
  buildChangeMap,
}};"""
    )

    full_code = _normalize_webpack_refs("\n\n".join(parts) + "\n")
    return full_code, {"changemap_count": len(cm_classes), "staticmap_count": staticmap_count}


def _node_check(js_path: Path) -> None:
    proc = subprocess.run(["node", "--check", str(js_path)], capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"node --check failed on {js_path}: {proc.stderr.strip()}")


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _infer_version(input_path: Path | None) -> str:
    if not input_path:
        return "unknown"
    m = re.search(r"(\d+\.\d+\.\d+)", input_path.name)
    return m.group(1) if m else "unknown"


def run_extract(
    *,
    dist_dir: Path | None,
    input_path: Path | None,
    output_dir: Path,
    forms: list[str],
    ay: str,
    suite: str,
    version: str | None,
    source_url: str | None,
    quiet: bool = False,
) -> dict:
    """Run extraction, node syntax checks, i18n copy, and manifest emission."""
    tmp_ctx: tempfile.TemporaryDirectory[str] | None = None
    try:
        if input_path is not None:
            tmp_ctx = tempfile.TemporaryDirectory(prefix="itr_dist_")
            resolved_dist = _unpack_wails_dist_to(input_path, Path(tmp_ctx.name) / "itr-offline")
        else:
            assert dist_dir is not None
            resolved_dist = dist_dir

        main_js = resolved_dist / "main.js"
        if not main_js.exists():
            raise FileNotFoundError(f"Missing main.js in {resolved_dist}")

        output_dir.mkdir(parents=True, exist_ok=True)
        i18n_out = output_dir / "i18n"
        i18n_out.mkdir(parents=True, exist_ok=True)

        lookups_path = output_dir / "lookups.js"
        lookups_path.write_text(extract_lookups_js(main_js), encoding="utf-8")
        _node_check(lookups_path)

        core_path = output_dir / "core.js"
        core_path.write_text(extract_core_js(main_js), encoding="utf-8")
        _node_check(core_path)

        # Copy global English i18n and shared itr-online i18n (contains common.errors.basic.*)
        en_global = resolved_dist / "assets" / "i18n" / "en.json"
        if en_global.exists():
            shutil.copy2(en_global, i18n_out / "en.json")

        routing_ay = ay[2:] if len(ay) >= 4 else ay
        en_online = resolved_dist / "assets" / f"itr-online-{routing_ay}" / "i18n" / "en.json"
        if en_online.exists():
            shutil.copy2(en_online, i18n_out / "itr-online.en.json")

        forms_meta: dict[str, dict] = {}
        for form in forms:
            f_up = form.upper()
            f_low = form.lower()
            wrapper = resolved_dist / f"projects_itr-offline_src_app_wrappers_{f_low}-lib-wrapper_module_ts.js"
            if not wrapper.exists():
                raise FileNotFoundError(f"Wrapper module not found for {f_up}: {wrapper}")
            code, counts = extract_form_js(wrapper, f_up)
            out_js = output_dir / f"{f_low}.js"
            out_js.write_text(code, encoding="utf-8")
            _node_check(out_js)

            # Copy form-specific English i18n if present
            form_i18n = resolved_dist / "assets" / f"itr-online-{routing_ay}" / "i18n" / f_up / "en.json"
            if form_i18n.exists():
                shutil.copy2(form_i18n, i18n_out / f"{f_low}.en.json")

            forms_meta[f_up] = {
                "file": out_js.name,
                "bytes": out_js.stat().st_size,
                "sha256": _sha256(out_js),
                **counts,
            }

        ver = version or _infer_version(input_path or resolved_dist)
        manifest = {
            "ay": ay,
            "suite": suite,
            "version": ver,
            "source_url": source_url,
            "extracted_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "core": {
                "file": core_path.name,
                "bytes": core_path.stat().st_size,
                "sha256": _sha256(core_path),
            },
            "lookups": {
                "file": lookups_path.name,
                "bytes": lookups_path.stat().st_size,
                "sha256": _sha256(lookups_path),
            },
            "forms": forms_meta,
        }
        (output_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

        if not quiet:
            total_bytes = manifest["core"]["bytes"] + manifest["lookups"]["bytes"] + sum(v["bytes"] for v in forms_meta.values())
            print(f"Extracted core + {len(forms_meta)} forms ({total_bytes / (1024*1024):.2f} MB JS) -> {output_dir}")
        return manifest
    finally:
        if tmp_ctx is not None:
            tmp_ctx.cleanup()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Extract pure Node-compatible CBDT validation JS bundles from ITDe-Filing.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Examples:\n"
            "  python3 scripts/extract.py --dist-dir ./dist/itr-offline --version 1.2.5\n"
            "  python3 scripts/extract.py --input ./ITDe-Filing-2026-1.2.5.dmg_.zip\n"
            "  python3 scripts/extract.py --dist-dir ./dist/itr-offline --forms ITR3,ITR4 --output ./extracted\n"
        ),
    )
    parser.add_argument("--input", help="Path to ITDe-Filing .dmg_.zip, .dmg, or unpacked Mach-O Setup binary")
    parser.add_argument("--dist-dir", help="Path to an already-extracted itr-offline directory")
    parser.add_argument("--output", default=DEFAULT_OUTPUT, help=f"Destination directory (default: {DEFAULT_OUTPUT})")
    parser.add_argument("--forms", default="ITR1,ITR2,ITR3,ITR4", help="Comma-separated ITR forms (default: ITR1,ITR2,ITR3,ITR4)")
    parser.add_argument("--ay", default="2026", help="Assessment year (default: 2026)")
    parser.add_argument("--suite", default="1-4", help="Utility suite identifier, e.g. 1-4, 5, 6, 7 (default: 1-4)")
    parser.add_argument("--version", help="Utility version label (auto-inferred from --input if omitted)")
    parser.add_argument("--source-url", help="Optional download URL recorded in manifest.json")
    parser.add_argument("--quiet", action="store_true", help="Suppress summary output")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if not args.input and not args.dist_dir:
        print("ERROR: Pass either --input <ITDe-Filing-*.dmg_.zip|.dmg|bin> or --dist-dir <itr-offline>", file=sys.stderr)
        return 2
    input_path = Path(args.input).resolve() if args.input else None
    dist_dir = Path(args.dist_dir).resolve() if (not input_path and args.dist_dir) else None
    forms = [f.strip().upper() for f in args.forms.split(",") if f.strip()]
    try:
        run_extract(
            dist_dir=dist_dir,
            input_path=input_path,
            output_dir=Path(args.output).resolve(),
            forms=forms,
            ay=args.ay,
            suite=args.suite,
            version=args.version,
            source_url=args.source_url,
            quiet=args.quiet,
        )
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
