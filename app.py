import json
import math
import os
from pathlib import Path

import pandas as pd
from flask import Flask, jsonify, render_template, request

app = Flask(__name__)

_CACHE = {}
_TOKENIZER_CACHE = {}

TOKENIZER_SOURCES = {
    "qwen3": ("Qwen/Qwen3-8B", "tokenizer.json"),
    "llama3.1": ("unsloth/Meta-Llama-3.1-8B", "tokenizer.json"),
}
KNOWN_ROLES = ("system", "user", "assistant", "tool")
MESSAGE_COL_HINTS = ("messages", "conversations", "conversation", "chat", "dialogue", "dialog")


def _load_dataframe(path: str) -> pd.DataFrame:
    p = Path(path).expanduser()
    if not p.exists():
        raise FileNotFoundError(f"File not found: {p}")
    if not p.is_file():
        raise ValueError(f"Not a file: {p}")

    ext = p.suffix.lower()
    if ext == ".jsonl" or ext == ".ndjson":
        rows = []
        with p.open("r", encoding="utf-8") as f:
            for i, line in enumerate(f, 1):
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError as e:
                    raise ValueError(f"Invalid JSON on line {i}: {e}") from e
        return pd.DataFrame(rows)
    if ext == ".json":
        with p.open("r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, list):
            return pd.DataFrame(data)
        if isinstance(data, dict):
            return pd.DataFrame([data])
        raise ValueError("Unsupported JSON top-level type")
    if ext == ".csv":
        return pd.read_csv(p)
    if ext == ".tsv":
        return pd.read_csv(p, sep="\t")
    if ext in (".xlsx", ".xls"):
        return pd.read_excel(p)
    raise ValueError(f"Unsupported file type: {ext}")


def _get_df(path: str, force: bool = False) -> pd.DataFrame:
    key = str(Path(path).expanduser().resolve())
    mtime = os.path.getmtime(key)
    cached = _CACHE.get(key)
    if not force and cached and cached["mtime"] == mtime:
        return cached["df"]
    df = _load_dataframe(path)
    _CACHE[key] = {"df": df, "mtime": mtime}
    return df


def _get_tokenizer(name: str):
    if name in _TOKENIZER_CACHE:
        return _TOKENIZER_CACHE[name]
    from huggingface_hub import hf_hub_download
    from tokenizers import Tokenizer

    repo, fname = TOKENIZER_SOURCES[name]
    path = hf_hub_download(repo, fname)
    tok = Tokenizer.from_file(path)
    _TOKENIZER_CACHE[name] = tok
    return tok


def _coerce_messages(v):
    """Return list of {role, content_str} or None if not a message list."""
    if v is None:
        return None
    if isinstance(v, str):
        s = v.strip()
        if not s or s[0] not in "[{":
            return None
        try:
            v = json.loads(s)
        except (json.JSONDecodeError, ValueError):
            return None
    if isinstance(v, dict):
        v = [v]
    if not isinstance(v, list) or not v:
        return None
    out = []
    for m in v:
        if not isinstance(m, dict) or "role" not in m:
            return None
        role = str(m.get("role", "")).lower().strip()
        content = m.get("content")
        text = _content_to_text(content)
        out.append({"role": role, "text": text})
    return out


def _content_to_text(content) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                for k in ("text", "content", "value"):
                    if isinstance(item.get(k), str):
                        parts.append(item[k])
                        break
        return "\n".join(parts)
    if isinstance(content, dict):
        for k in ("text", "content", "value"):
            if isinstance(content.get(k), str):
                return content[k]
    return str(content)


def _detect_messages_column(df: pd.DataFrame):
    for c in df.columns:
        if str(c).lower() in MESSAGE_COL_HINTS:
            sample = df[c].dropna().head(5)
            if any(_coerce_messages(v) is not None for v in sample):
                return c
    for c in df.columns:
        sample = df[c].dropna().head(20)
        hits = sum(1 for v in sample if _coerce_messages(v) is not None)
        if len(sample) and hits / len(sample) >= 0.6:
            return c
    return None


def _summarize(counts):
    if not counts:
        return None
    s = pd.Series(counts, dtype="float64")
    return {
        "n": int(s.size),
        "mean": float(s.mean()),
        "median": float(s.median()),
        "p90": float(s.quantile(0.90)),
        "p95": float(s.quantile(0.95)),
        "p99": float(s.quantile(0.99)),
        "min": int(s.min()),
        "max": int(s.max()),
        "sum": int(s.sum()),
    }


def _histogram(counts, bins: int = 24):
    if not counts:
        return {"edges": [], "counts": []}
    s = pd.Series(counts, dtype="float64")
    lo, hi = float(s.min()), float(s.max())
    if hi <= lo:
        hi = lo + 1.0
    edges = [lo + (hi - lo) * i / bins for i in range(bins + 1)]
    hist_counts = [0] * bins
    for v in counts:
        if v >= hi:
            hist_counts[-1] += 1
        else:
            idx = int((v - lo) / (hi - lo) * bins)
            if 0 <= idx < bins:
                hist_counts[idx] += 1
    return {"edges": edges, "counts": hist_counts}


def _cell_to_jsonable(v):
    if v is None:
        return None
    if isinstance(v, float) and math.isnan(v):
        return None
    if isinstance(v, (str, int, bool)):
        return v
    if isinstance(v, float):
        return v
    if isinstance(v, (list, dict)):
        try:
            return json.dumps(v, ensure_ascii=False, indent=2)
        except (TypeError, ValueError):
            return str(v)
    return str(v)


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/load", methods=["POST"])
def api_load():
    payload = request.get_json(force=True) or {}
    path = (payload.get("path") or "").strip()
    if not path:
        return jsonify({"error": "path is required"}), 400
    try:
        df = _get_df(path, force=bool(payload.get("reload")))
    except (FileNotFoundError, ValueError) as e:
        return jsonify({"error": str(e)}), 400
    except Exception as e:
        return jsonify({"error": f"Failed to load: {e}"}), 500

    columns = [str(c) for c in df.columns]
    messages_col = _detect_messages_column(df)
    return jsonify({
        "path": str(Path(path).expanduser().resolve()),
        "columns": columns,
        "total": int(len(df)),
        "messages_column": str(messages_col) if messages_col else None,
        "tokenizers": list(TOKENIZER_SOURCES.keys()),
    })


@app.route("/api/rows", methods=["POST"])
def api_rows():
    payload = request.get_json(force=True) or {}
    path = (payload.get("path") or "").strip()
    if not path:
        return jsonify({"error": "path is required"}), 400
    try:
        df = _get_df(path)
    except (FileNotFoundError, ValueError) as e:
        return jsonify({"error": str(e)}), 400

    filters = payload.get("filters") or []
    limit = int(payload.get("limit") or 10)
    offset = int(payload.get("offset") or 0)
    limit = max(1, min(limit, 500))
    offset = max(0, offset)

    filtered = df
    for f in filters:
        col = f.get("column")
        op = (f.get("op") or "contains").lower()
        val = f.get("value", "")
        if not col or col not in filtered.columns:
            continue
        series = filtered[col]
        s_str = series.astype(str)
        val_str = str(val)
        try:
            if op == "contains":
                mask = s_str.str.contains(val_str, case=False, na=False, regex=False)
            elif op == "equals":
                mask = s_str.str.lower() == val_str.lower()
            elif op == "not_equals":
                mask = s_str.str.lower() != val_str.lower()
            elif op == "regex":
                mask = s_str.str.contains(val_str, case=False, na=False, regex=True)
            elif op in (">", ">=", "<", "<=", "="):
                num = pd.to_numeric(series, errors="coerce")
                try:
                    v = float(val_str)
                except ValueError:
                    continue
                if op == ">":
                    mask = num > v
                elif op == ">=":
                    mask = num >= v
                elif op == "<":
                    mask = num < v
                elif op == "<=":
                    mask = num <= v
                else:
                    mask = num == v
                mask = mask.fillna(False)
            elif op == "empty":
                mask = series.isna() | (s_str.str.len() == 0)
            elif op == "not_empty":
                mask = ~(series.isna() | (s_str.str.len() == 0))
            else:
                continue
            filtered = filtered[mask]
        except Exception:
            continue

    total = int(len(filtered))
    slice_df = filtered.iloc[offset:offset + limit]

    rows = []
    for _, row in slice_df.iterrows():
        rows.append({str(k): _cell_to_jsonable(v) for k, v in row.items()})

    return jsonify({
        "columns": [str(c) for c in df.columns],
        "rows": rows,
        "total": total,
        "offset": offset,
        "limit": limit,
        "grand_total": int(len(df)),
    })


@app.route("/api/token_stats", methods=["POST"])
def api_token_stats():
    payload = request.get_json(force=True) or {}
    path = (payload.get("path") or "").strip()
    if not path:
        return jsonify({"error": "path is required"}), 400
    col = (payload.get("column") or "").strip()
    tokenizer_names = payload.get("tokenizers") or list(TOKENIZER_SOURCES.keys())
    max_rows = int(payload.get("max_rows") or 5000)
    max_rows = max(1, min(max_rows, 100000))

    try:
        df = _get_df(path)
    except (FileNotFoundError, ValueError) as e:
        return jsonify({"error": str(e)}), 400

    if not col:
        col = _detect_messages_column(df)
    if not col or col not in df.columns:
        return jsonify({"error": "no messages column detected; pass ?column=<name>"}), 400

    tokenizers = {}
    for name in tokenizer_names:
        if name not in TOKENIZER_SOURCES:
            continue
        try:
            tokenizers[name] = _get_tokenizer(name)
        except Exception as e:
            return jsonify({"error": f"failed to load tokenizer '{name}': {e}"}), 500
    if not tokenizers:
        return jsonify({"error": "no valid tokenizers requested"}), 400

    series = df[col].dropna()
    if len(series) > max_rows:
        series = series.head(max_rows)
    scanned = int(len(series))

    per_tok = {}
    valid_rows = 0
    for name, tok in tokenizers.items():
        by_role = {r: [] for r in KNOWN_ROLES}
        by_role["_other"] = []
        per_tok[name] = by_role

    for v in series:
        msgs = _coerce_messages(v)
        if not msgs:
            continue
        valid_rows += 1
        for name, tok in tokenizers.items():
            texts = [m["text"] for m in msgs]
            encs = tok.encode_batch(texts, add_special_tokens=False) if texts else []
            for m, enc in zip(msgs, encs):
                bucket = m["role"] if m["role"] in KNOWN_ROLES else "_other"
                per_tok[name][bucket].append(len(enc.ids))

    result = {
        "column": str(col),
        "scanned_rows": scanned,
        "valid_rows": valid_rows,
        "tokenizers": {},
    }
    for name, by_role in per_tok.items():
        combined = []
        roles_out = {}
        for role, counts in by_role.items():
            if not counts:
                continue
            roles_out[role] = {
                "stats": _summarize(counts),
                "histogram": _histogram(counts),
            }
            combined.extend(counts)
        result["tokenizers"][name] = {
            "roles": roles_out,
            "overall": {
                "stats": _summarize(combined),
                "histogram": _histogram(combined),
            } if combined else None,
        }
    return jsonify(result)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5001"))
    app.run(host="127.0.0.1", port=port, debug=True)
