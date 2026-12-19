#!/usr/bin/env python3
"""
@file scripts/fbb_ollama.py
@intent:responsibility
    Ollama 純正 /api/chat エンドポイントを用いた Context Offloading 用 CLI ヘルパー。
    commit メッセージ生成・長大ログ要約・ファイル対ファイル翻訳を think:false 既定で実行する。

F-BB Lightweight Ollama /api/chat Helper (Context Offloading CLI).

Uses Ollama's native /api/chat endpoint with proper chat templates,
default think=False, bounded num_ctx, and tiered keep_alive so small
models (e.g. qwen3:8b) respond in ~0.4-3s without exhausting memory
or wasting cloud LLM context tokens.

Zero external dependencies (Python 3 stdlib only).
"""

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_HOST = "http://host.docker.internal:11434"
DEFAULT_MODEL = "qwen3:8b"
DEFAULT_NUM_CTX_FAST = 8192
DEFAULT_NUM_CTX_LARGE = 16384
DEFAULT_KEEP_ALIVE_FAST = "30m"
DEFAULT_KEEP_ALIVE_LARGE = "5m"
DEFAULT_MAX_INPUT_CHARS = 16000


def normalize_host(raw: Optional[str] = None) -> str:
    """Normalize OLLAMA_HOST into an http(s)://host:port base URL."""
    value = (raw or os.environ.get("OLLAMA_HOST") or DEFAULT_HOST).strip()
    if not value:
        value = DEFAULT_HOST
    if not value.startswith(("http://", "https://")):
        value = "http://" + value
    return value.rstrip("/")


def is_fast_model(model: str) -> bool:
    """Heuristic for small/fast models suitable for resident keep_alive."""
    low = (model or "").lower()
    return any(tag in low for tag in (":8b", ":7b", ":4b", ":3b", ":1.5b", ":9b", "mini", "small"))


def default_num_ctx(model: str) -> int:
    return DEFAULT_NUM_CTX_FAST if is_fast_model(model) else DEFAULT_NUM_CTX_LARGE


def default_keep_alive(model: str) -> str:
    return DEFAULT_KEEP_ALIVE_FAST if is_fast_model(model) else DEFAULT_KEEP_ALIVE_LARGE


def truncate_text(text: str, max_chars: int = DEFAULT_MAX_INPUT_CHARS, head_tail: bool = False) -> str:
    """Bound input text size; use head+tail for logs so trailing errors remain."""
    if len(text) <= max_chars:
        return text
    if not head_tail:
        omitted = len(text) - max_chars
        return f"{text[:max_chars]}\n... [truncated {omitted} chars] ..."
    head_len = int(max_chars * 0.35)
    tail_len = max_chars - head_len
    omitted = len(text) - head_len - tail_len
    return f"{text[:head_len]}\n... [truncated {omitted} chars] ...\n{text[-tail_len:]}"


def build_chat_payload(
    model: str,
    messages: List[Dict[str, str]],
    think: bool = False,
    num_ctx: Optional[int] = None,
    temperature: float = 0.2,
    keep_alive: Optional[str] = None,
    fmt: Optional[str] = None,
    num_predict: Optional[int] = None,
    repeat_penalty: float = 1.1,
) -> Dict[str, Any]:
    """Build a native Ollama /api/chat JSON payload."""
    options: Dict[str, Any] = {
        "temperature": temperature,
        "num_ctx": int(num_ctx) if num_ctx is not None else default_num_ctx(model),
        "repeat_penalty": repeat_penalty,
    }
    if num_predict is not None:
        options["num_predict"] = int(num_predict)
    payload: Dict[str, Any] = {
        "model": model,
        "messages": messages,
        "stream": False,
        "think": bool(think),
        "keep_alive": keep_alive if keep_alive is not None else default_keep_alive(model),
        "options": options,
    }
    if fmt:
        payload["format"] = fmt
    return payload


def http_json(method: str, url: str, payload: Optional[Dict[str, Any]] = None, timeout: int = 120) -> Dict[str, Any]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def call_chat(
    host: str,
    model: str,
    messages: List[Dict[str, str]],
    think: bool = False,
    num_ctx: Optional[int] = None,
    temperature: float = 0.2,
    keep_alive: Optional[str] = None,
    fmt: Optional[str] = None,
    num_predict: Optional[int] = None,
    repeat_penalty: float = 1.1,
    timeout: int = 120,
) -> Tuple[str, Dict[str, Any]]:
    payload = build_chat_payload(
        model=model,
        messages=messages,
        think=think,
        num_ctx=num_ctx,
        temperature=temperature,
        keep_alive=keep_alive,
        fmt=fmt,
        num_predict=num_predict,
        repeat_penalty=repeat_penalty,
    )
    resp = http_json("POST", f"{host}/api/chat", payload, timeout=timeout)
    content = (resp.get("message") or {}).get("content", "")
    return content.strip(), resp


def read_input_text(file_path: Optional[str]) -> str:
    if file_path:
        with open(file_path, "r", encoding="utf-8", errors="replace") as f:
            return f.read()
    return sys.stdin.read()


def write_output_text(text: str, out_path: Optional[str]) -> None:
    if out_path:
        with open(out_path, "w", encoding="utf-8") as f:
            f.write(text)
            if text and not text.endswith("\n"):
                f.write("\n")
    else:
        print(text)


def collect_git_diff(cwd: str, staged_only: bool = False) -> Tuple[str, str]:
    """Return (diff_stat, diff_text), preferring staged changes when present."""
    def run_git(args: List[str]) -> str:
        proc = subprocess.run(
            ["git"] + args,
            cwd=cwd,
            capture_output=True,
            text=True,
            errors="replace",
            check=False,
        )
        return proc.stdout.strip()

    staged_diff = run_git(["diff", "--cached"])
    if staged_diff:
        return run_git(["diff", "--cached", "--stat"]), staged_diff
    if staged_only:
        return "", ""
    return run_git(["diff", "--stat"]), run_git(["diff"])


def add_common_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--host", default=None, help="Ollama host URL (defaults to OLLAMA_HOST or host.docker.internal:11434)")
    parser.add_argument("--model", default=os.environ.get("FBB_OLLAMA_MODEL", DEFAULT_MODEL), help=f"Model name (default: {DEFAULT_MODEL})")
    parser.add_argument("--think", action="store_true", help="Enable thinking mode (default: false for speed)")
    parser.add_argument("--num-ctx", type=int, default=None, help="Context window size (default: 8192 for small models, 16384 for large)")
    parser.add_argument("--temperature", type=float, default=0.2, help="Sampling temperature (default: 0.2)")
    parser.add_argument("--keep-alive", default=None, help="Model keep_alive duration (default: 30m for small, 5m for large)")
    parser.add_argument("--timeout", type=int, default=120, help="HTTP timeout in seconds (default: 120)")
    parser.add_argument("--max-chars", type=int, default=DEFAULT_MAX_INPUT_CHARS, help=f"Max input characters (default: {DEFAULT_MAX_INPUT_CHARS})")
    parser.add_argument("--out", default=None, help="Write output directly to file path (keeps large output out of context)")


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Lightweight Ollama /api/chat helper for F-BB")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_models = sub.add_parser("models", help="List installed and loaded Ollama models")
    p_models.add_argument("--host", default=None)
    p_models.add_argument("--timeout", type=int, default=10)

    p_commit = sub.add_parser("commit", help="Generate English Conventional Commits message from git diff")
    add_common_args(p_commit)
    p_commit.add_argument("--cwd", default=".", help="Git repository directory (default: .)")
    p_commit.add_argument("--staged", action="store_true", help="Only inspect staged diff")
    p_commit.add_argument("--hint", default="", help="Optional short hint describing intent")

    p_sum = sub.add_parser("summarize", help="Summarize long logs or files (keeps head+tail)")
    add_common_args(p_sum)
    p_sum.add_argument("--file", default=None, help="Input file path (defaults to stdin)")
    p_sum.add_argument("--focus", default="errors, root cause, failing tests, and key file/line references", help="Extraction focus")

    p_tr = sub.add_parser("translate", help="Translate file/stdin preserving links, code, and identifiers")
    add_common_args(p_tr)
    p_tr.add_argument("--file", default=None, help="Input file path (defaults to stdin)")
    p_tr.add_argument("--to", default="ja", choices=("ja", "en"), help="Target language (default: ja)")

    p_chat = sub.add_parser("chat", help="Send a prompt or file to /api/chat")
    add_common_args(p_chat)
    p_chat.add_argument("--system", default=None, help="System prompt")
    p_chat.add_argument("--prompt", default=None, help="User prompt (or reads stdin/file)")
    p_chat.add_argument("--file", default=None, help="Optional file appended to user prompt")
    p_chat.add_argument("--json", action="store_true", help="Request JSON output format")

    args = parser.parse_args(argv)
    host = normalize_host(args.host)

    try:
        if args.cmd == "models":
            tags = http_json("GET", f"{host}/api/tags", timeout=args.timeout)
            ps = http_json("GET", f"{host}/api/ps", timeout=args.timeout)
            print(f"Host: {host}")
            print("Installed:")
            for m in tags.get("models") or []:
                size_gb = (m.get("size") or 0) / (1024 ** 3)
                print(f"  - {m.get('name')} ({size_gb:.1f} GB)")
            print("Loaded:")
            loaded = ps.get("models") or []
            if not loaded:
                print("  (none)")
            for m in loaded:
                vram_gb = (m.get("size_vram") or m.get("size") or 0) / (1024 ** 3)
                print(f"  - {m.get('name')} (mem={vram_gb:.1f} GB, ctx={m.get('context_length')})")
            return 0

        if args.cmd == "commit":
            stat, diff = collect_git_diff(args.cwd, staged_only=args.staged)
            if not diff:
                print("No git diff found.", file=sys.stderr)
                return 2
            trimmed = truncate_text(diff, max_chars=args.max_chars, head_tail=False)
            hint_block = f"\nExtra context: {args.hint}\n" if args.hint else ""
            messages = [
                {
                    "role": "system",
                    "content": (
                        "Write an accurate English Conventional Commits message based ONLY on the provided git diff. "
                        "Rules: (1) Subject line <= 72 chars using type(scope): summary. "
                        "(2) Blank line followed by 2-6 concise bullet points. "
                        "(3) Never write code, never invent files, functions, or tests not present in the diff. "
                        "(4) Output ONLY the commit message text with no markdown fences or commentary."
                    ),
                },
                {
                    "role": "user",
                    "content": f"Diff stat:\n{stat}\n{hint_block}\nDiff:\n{trimmed}",
                },
            ]
            out, _ = call_chat(
                host, args.model, messages,
                think=args.think, num_ctx=args.num_ctx,
                temperature=args.temperature, keep_alive=args.keep_alive,
                num_predict=512 if args.think else 256,
                timeout=args.timeout,
            )
            write_output_text(out, args.out)
            return 0

        if args.cmd == "summarize":
            raw = read_input_text(args.file)
            trimmed = truncate_text(raw, max_chars=args.max_chars, head_tail=True)
            messages = [
                {
                    "role": "system",
                    "content": (
                        "Summarize the input concisely for an embedded/FPGA software engineer. "
                        f"Focus on: {args.focus}. "
                        "Quote exact error messages, symbols, file paths, and line numbers when present. "
                        "Never fabricate details not present in the input."
                    ),
                },
                {"role": "user", "content": trimmed},
            ]
            out, _ = call_chat(
                host, args.model, messages,
                think=args.think, num_ctx=args.num_ctx,
                temperature=args.temperature, keep_alive=args.keep_alive,
                num_predict=768 if args.think else 512,
                timeout=args.timeout,
            )
            write_output_text(out, args.out)
            return 0

        if args.cmd == "translate":
            raw = read_input_text(args.file)
            trimmed = truncate_text(raw, max_chars=args.max_chars, head_tail=False)
            lang_name = "standard technical Japanese" if args.to == "ja" else "concise technical English"
            messages = [
                {
                    "role": "system",
                    "content": (
                        f"Translate the input into {lang_name}. "
                        "Preserve all markdown links (including file:// URLs), code blocks, inline backticks, "
                        "numbers, hex values, and official identifiers (e.g. PPA, DPPA, C-Shim, GTR) verbatim. "
                        "Do not add slang or coined words. Output ONLY the translated text."
                    ),
                },
                {"role": "user", "content": trimmed},
            ]
            out, _ = call_chat(
                host, args.model, messages,
                think=args.think, num_ctx=args.num_ctx,
                temperature=args.temperature, keep_alive=args.keep_alive,
                timeout=args.timeout,
            )
            write_output_text(out, args.out)
            return 0

        if args.cmd == "chat":
            body = args.prompt or ""
            if args.file:
                file_text = truncate_text(read_input_text(args.file), max_chars=args.max_chars, head_tail=False)
                body = f"{body}\n\n{file_text}".strip() if body else file_text
            elif not body:
                body = truncate_text(sys.stdin.read(), max_chars=args.max_chars, head_tail=False)
            messages: List[Dict[str, str]] = []
            if args.system:
                messages.append({"role": "system", "content": args.system})
            messages.append({"role": "user", "content": body})
            out, _ = call_chat(
                host, args.model, messages,
                think=args.think, num_ctx=args.num_ctx,
                temperature=args.temperature, keep_alive=args.keep_alive,
                fmt="json" if args.json else None,
                timeout=args.timeout,
            )
            write_output_text(out, args.out)
            return 0

    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        print(f"[fbb_ollama] HTTP {exc.code}: {detail}", file=sys.stderr)
        return 1
    except urllib.error.URLError as exc:
        print(f"[fbb_ollama] Connection failed ({host}): {exc.reason}", file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"[fbb_ollama] Error: {exc}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
