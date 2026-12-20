#!/usr/bin/env python3
"""
@file tests/ui_smoke/check_dashboard.py
@intent:responsibility
    任意の Playwright + ヘッドレス Chromium を用いて Web ダッシュボードの描画正常性
    （Dashboard Render Exception / DPPA Plugin Error / console.error / pageerror /
    任意での Canvas フレーム更新）を検証するオプショナル UI スモークテスト。
    Playwright または Chromium 未導入環境では既定で自動スキップし、通常開発環境へ影響を与えない。
"""

import argparse
import hashlib
import os
import sys
import time
from urllib.parse import urlparse


def is_playwright_missing_browser_error(exc: Exception) -> bool:
    msg = str(exc)
    return (
        "Executable doesn't exist" in msg
        or "playwright install" in msg
        or "BrowserType.launch" in msg and "doesn't exist" in msg
    )


def build_chromium_args() -> list[str]:
    # Safe defaults for headless Docker containers (including aarch64 without GPU).
    return [
        "--disable-dev-shm-usage",
        "--disable-gpu-sandbox",
        "--use-gl=angle",
        "--use-angle=swiftshader-webgl",
        "--enable-unsafe-swiftshader",
        "--ignore-gpu-blocklist",
    ]


def snapshot_canvas_digest(page) -> str | None:
    """Return a SHA-256 digest of all visible <canvas> PNG captures, or None if none exist."""
    canvases = page.locator("canvas")
    count = canvases.count()
    if count == 0:
        return None
    h = hashlib.sha256()
    captured = 0
    for i in range(count):
        c = canvases.nth(i)
        try:
            box = c.bounding_box()
            if not box or box["width"] < 2 or box["height"] < 2:
                continue
            h.update(c.screenshot(timeout=5000))
            captured += 1
        except Exception:
            continue
    return h.hexdigest() if captured > 0 else None


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Optional Playwright headless UI smoke test for F-BB Web Dashboard"
    )
    parser.add_argument(
        "--url",
        default="http://localhost:8080",
        help="Target dashboard URL (default: http://localhost:8080)",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=15.0,
        help="Page load and render wait timeout in seconds (default: 15)",
    )
    parser.add_argument(
        "--settle-ms",
        type=int,
        default=1500,
        help="Extra time to wait after DOM mount for dynamic panes to render (default: 1500)",
    )
    parser.add_argument(
        "--watch-frames-ms",
        type=int,
        default=0,
        help="If > 0, assert at least one visible <canvas> updates during this window (ms)",
    )
    parser.add_argument(
        "--screenshot",
        default=None,
        help="Optional PNG output path for saving a dashboard screenshot",
    )
    parser.add_argument(
        "--strict",
        action="store_true",
        help="Exit non-zero (code 2) if Playwright or Chromium is missing (recommended for CI/CD)",
    )
    args = parser.parse_args()

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        msg = (
            "[UI Smoke] SKIP: 'playwright' Python package is not installed.\n"
            "  Optional one-time setup:\n"
            "    pip install -r tests/ui_smoke/requirements-ui.txt\n"
            "    python3 -m playwright install chromium"
        )
        print(msg, file=sys.stderr if args.strict else sys.stdout)
        return 2 if args.strict else 0

    parsed = urlparse(args.url)
    if parsed.scheme not in ("http", "https"):
        print(f"[UI Smoke] ERROR: Unsupported URL scheme: {args.url}", file=sys.stderr)
        return 1

    timeout_ms = int(args.timeout * 1000)
    page_errors: list[str] = []
    console_errors: list[str] = []

    with sync_playwright() as p:
        try:
            browser = p.chromium.launch(headless=True, args=build_chromium_args())
        except Exception as exc:
            if is_playwright_missing_browser_error(exc):
                msg = (
                    "[UI Smoke] SKIP: Playwright Chromium binary is not installed.\n"
                    "  Optional one-time setup:\n"
                    "    python3 -m playwright install chromium\n"
                    "  (On Linux / CI runners without browser deps: python3 -m playwright install --with-deps chromium)"
                )
                print(msg, file=sys.stderr if args.strict else sys.stdout)
                return 2 if args.strict else 0
            print(f"[UI Smoke] ERROR: Failed to launch Chromium: {exc}", file=sys.stderr)
            return 1

        try:
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
            )

            print(f"[UI Smoke] Navigating to {args.url} ...")
            page.goto(args.url, wait_until="domcontentloaded", timeout=timeout_ms)
            page.wait_for_function(
                "() => { const r = document.getElementById('root'); return r && r.children.length > 0; }",
                timeout=timeout_ms,
            )
            page.wait_for_timeout(args.settle_ms)

            body_text = page.inner_text("body")
            failures: list[str] = []

            if "Dashboard Render Exception" in body_text:
                failures.append("Detected 'Dashboard Render Exception' error boundary screen")
            if "[DPPA Plugin Error]" in body_text:
                failures.append("Detected '[DPPA Plugin Error]' banner in dashboard")
            if page_errors:
                failures.append(f"Uncaught pageerror(s): {len(page_errors)}")
            if console_errors:
                failures.append(f"console.error(s): {len(console_errors)}")

            if args.watch_frames_ms > 0:
                first_digest = snapshot_canvas_digest(page)
                if first_digest is None:
                    failures.append("--watch-frames-ms requested, but no visible <canvas> element found")
                else:
                    deadline = time.monotonic() + (args.watch_frames_ms / 1000.0)
                    changed = False
                    while time.monotonic() < deadline:
                        page.wait_for_timeout(200)
                        cur_digest = snapshot_canvas_digest(page)
                        if cur_digest and cur_digest != first_digest:
                            changed = True
                            break
                    if not changed:
                        failures.append(
                            f"Visible <canvas> content did not change within {args.watch_frames_ms}ms"
                        )
                    else:
                        print(f"[UI Smoke] ✓ Visible <canvas> updated within {args.watch_frames_ms}ms")

            if args.screenshot:
                out_dir = os.path.dirname(os.path.abspath(args.screenshot))
                if out_dir:
                    os.makedirs(out_dir, exist_ok=True)
                page.screenshot(path=args.screenshot, full_page=False)
                print(f"[UI Smoke] Saved screenshot: {args.screenshot}")

            if failures:
                print("[UI Smoke] FAIL:", file=sys.stderr)
                for item in failures:
                    print(f"  - {item}", file=sys.stderr)
                for err in page_errors:
                    print(f"  [pageerror] {err}", file=sys.stderr)
                for err in console_errors:
                    print(f"  [console.error] {err}", file=sys.stderr)
                return 1

            print("[UI Smoke] PASS: Dashboard rendered cleanly with zero runtime/console errors.")
            return 0
        finally:
            browser.close()


if __name__ == "__main__":
    sys.exit(main())
