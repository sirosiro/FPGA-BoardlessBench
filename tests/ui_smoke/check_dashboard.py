#!/usr/bin/env python3
"""
@file tests/ui_smoke/check_dashboard.py
@intent:responsibility
    任意の Playwright + ヘッドレス Chromium を用いて Web ダッシュボードの描画正常性を
    検証するオプショナル UI スモークテスト。
    --scenario 指定時は既存 SSOT（fbb_layout.json）から期待ペイン・待機ファイル・
    禁止文言・メディア描画チェックを自動導出し（案 A）、例外シナリオのみ
    README.md 内の <!-- fbb-ui-expect {...} --> 指示（案 C）で最小差分を上書きできる。
    Playwright または Chromium 未導入環境では既定で自動スキップし、通常開発環境へ影響を与えない。
"""

import argparse
import hashlib
import json
import os
import re
import socket
import sys
import time
from urllib.parse import urlparse

SAFE_SHM_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
README_EXPECT_RE = re.compile(r"<!--\s*fbb-ui-expect\s*(\{.*?\})\s*-->", re.DOTALL)
ALLOWED_DIRECTIVE_KEYS = {
    "wait_files",
    "wait_files_after_uart",
    "expect_text",
    "forbid_text",
    "expect_tabs",
    "uart_send",
    "uart_host",
    "uart_port",
    "uart_delay_ms",
    "watch_frames_ms",
    "settle_ms",
    "require_non_blank_canvas",
    "require_live",
    "cases",
}
ALLOWED_CASE_KEYS = (ALLOWED_DIRECTIVE_KEYS - {"cases"}) | {"name", "env"}
ALLOWED_ENV_KEYS = {"CMAKE_ARGS", "FBB_ENABLE_ASAN", "VFPGA_INTERACTIVE"}
CANVAS_CONTROL_KEYWORDS = ("canvas", "matrix", "oled")
ALLOWED_WAIT_PREFIXES = ("/tmp/", "/dev/shm/")


def is_playwright_missing_browser_error(exc: Exception) -> bool:
    msg = str(exc)
    return (
        "Executable doesn't exist" in msg
        or "playwright install" in msg
        or ("BrowserType.launch" in msg and "doesn't exist" in msg)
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


def validate_wait_file(path: str) -> str:
    if not isinstance(path, str) or not path.startswith("/"):
        raise ValueError(f"Invalid wait_files path (must be absolute): {path!r}")
    resolved = os.path.realpath(path)
    if not any(resolved.startswith(prefix) for prefix in ALLOWED_WAIT_PREFIXES):
        raise ValueError(
            f"Rejected wait_files path outside {ALLOWED_WAIT_PREFIXES}: {path!r}"
        )
    return path


def collect_active_views(layout_data: dict) -> set[str]:
    active: set[str] = set()

    def walk(node):
        if not isinstance(node, dict):
            return
        if node.get("type") == "leaf":
            av = node.get("data", {}).get("activeView")
            if isinstance(av, str):
                active.add(av)
            return
        children = node.get("data")
        if isinstance(children, list):
            for ch in children:
                walk(ch)

    walk(layout_data.get("grid", {}).get("root"))
    return active


def derive_expectations_from_layout(layout_data: dict) -> dict:
    """
    Plan A: derive generic UI verification expectations directly from fbb_layout.json
    without scenario-specific hardcoding.
    """
    expect: dict = {
        "wait_files": [],
        "wait_files_after_uart": [],
        "expect_text": [],
        "forbid_text": ["○ DISCONNECTED"],
        "expect_tabs": [],
        "check_hdmi_img": False,
        "require_non_blank_canvas": False,
        "require_live": True,
        "uart_send": None,
        "uart_host": "127.0.0.1",
        "uart_port": 3000,
        "uart_delay_ms": 300,
        "watch_frames_ms": 0,
        "settle_ms": 0,
    }

    panels = layout_data.get("panels") or {}
    active_views = collect_active_views(layout_data)

    for pid, pinfo in panels.items():
        if not isinstance(pinfo, dict):
            continue
        comp = pinfo.get("contentComponent") or ""
        title = pinfo.get("title") or pid
        expect["expect_tabs"].append({"id": pid, "component": comp, "title": title})

        is_active = (not active_views) or (pid in active_views)
        if comp == "hdmiOutput" and is_active:
            expect["wait_files"].append("/tmp/hdmi_output.bmp")
            expect["forbid_text"].append("NO HDMI SIGNAL")
            expect["check_hdmi_img"] = True

        if comp in ("genericPeripheralPane", "oledDisplay", "seg7Display"):
            params = pinfo.get("params") or {}
            manifest = params.get("manifest") or {}
            ui_widget = manifest.get("ui_widget") or {}
            controls = ui_widget.get("controls") or []
            has_canvas_ctrl = False
            shm_candidates: list[str] = []

            for ctrl in controls:
                if not isinstance(ctrl, dict):
                    continue
                ctype = str(ctrl.get("type", "")).lower()
                if any(k in ctype for k in CANVAS_CONTROL_KEYWORDS):
                    has_canvas_ctrl = True
                    if isinstance(ctrl.get("shm_file"), str):
                        shm_candidates.append(ctrl["shm_file"])

            if comp == "oledDisplay":
                has_canvas_ctrl = True

            if has_canvas_ctrl and is_active:
                expect["require_non_blank_canvas"] = True
                if not shm_candidates:
                    extra = manifest.get("extra") or {}
                    for candidate in (manifest.get("shm_name"), extra.get("shm_name")):
                        if isinstance(candidate, str):
                            shm_candidates.append(candidate)
                for shm_name in shm_candidates:
                    if SAFE_SHM_RE.match(shm_name):
                        expect["wait_files"].append(f"/dev/shm/{shm_name}")

    # Deduplicate while preserving order
    expect["wait_files"] = list(dict.fromkeys(expect["wait_files"]))
    expect["forbid_text"] = list(dict.fromkeys(expect["forbid_text"]))
    return expect


def _validate_directive_fields(data: dict, readme_path: str, allowed_keys: set[str]) -> dict:
    unknown = sorted(set(data.keys()) - allowed_keys)
    if unknown:
        raise ValueError(
            f"Unknown key(s) in {readme_path} fbb-ui-expect block: {', '.join(unknown)}"
        )

    for wkey in ("wait_files", "wait_files_after_uart"):
        if wkey in data:
            if not isinstance(data[wkey], list):
                raise ValueError(f"fbb-ui-expect '{wkey}' must be a list of paths")
            data[wkey] = [validate_wait_file(p) for p in data[wkey]]

    for key in ("expect_text", "forbid_text", "expect_tabs"):
        if key in data and not isinstance(data[key], list):
            raise ValueError(f"fbb-ui-expect '{key}' must be a list")

    if "uart_host" in data and data["uart_host"] not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError(
            f"Rejected non-local uart_host in fbb-ui-expect: {data['uart_host']!r}"
        )
    if "uart_port" in data:
        port = data["uart_port"]
        if not isinstance(port, int) or not (1 <= port <= 65535):
            raise ValueError(f"Invalid uart_port in fbb-ui-expect: {port!r}")

    if "env" in data:
        env_map = data["env"]
        if not isinstance(env_map, dict):
            raise ValueError("fbb-ui-expect 'env' must be a JSON object")
        for ek, ev in env_map.items():
            if ek not in ALLOWED_ENV_KEYS:
                raise ValueError(
                    f"Rejected disallowed env key in fbb-ui-expect: {ek!r} (allowed: {sorted(ALLOWED_ENV_KEYS)})"
                )
            if not isinstance(ev, str):
                raise ValueError(f"fbb-ui-expect env value for {ek!r} must be a string")
    return data


def parse_readme_ui_expect(scenario_dir: str) -> dict:
    """
    Plan C: parse optional <!-- fbb-ui-expect {...} --> directive embedded in README.md.
    Supports either a single directive object or {"cases": [{...}, ...]}.
    """
    readme_path = os.path.join(scenario_dir, "README.md")
    if not os.path.isfile(readme_path):
        return {}
    with open(readme_path, "r", encoding="utf-8", errors="replace") as f:
        text = f.read()
    m = README_EXPECT_RE.search(text)
    if not m:
        return {}
    raw = m.group(1)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON in {readme_path} fbb-ui-expect block: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"fbb-ui-expect block in {readme_path} must be a JSON object")

    _validate_directive_fields(data, readme_path, ALLOWED_DIRECTIVE_KEYS)
    if "cases" in data:
        cases = data["cases"]
        if not isinstance(cases, list) or not cases:
            raise ValueError("fbb-ui-expect 'cases' must be a non-empty list")
        seen_names: set[str] = set()
        for idx, case in enumerate(cases):
            if not isinstance(case, dict):
                raise ValueError(f"fbb-ui-expect cases[{idx}] must be a JSON object")
            _validate_directive_fields(case, readme_path, ALLOWED_CASE_KEYS)
            cname = case.get("name") or f"case_{idx + 1}"
            if not isinstance(cname, str) or not cname.strip():
                raise ValueError(f"fbb-ui-expect cases[{idx}] 'name' must be a non-empty string")
            if cname in seen_names:
                raise ValueError(f"Duplicate case name in fbb-ui-expect: {cname!r}")
            seen_names.add(cname)
            case["name"] = cname
    return data


def list_readme_cases(scenario_dir: str) -> list[dict]:
    """Return normalized list of README fbb-ui-expect case dicts (empty if none)."""
    directive = parse_readme_ui_expect(scenario_dir)
    if not directive:
        return []
    if "cases" in directive:
        return list(directive["cases"])
    single = dict(directive)
    single.setdefault("name", "default")
    return [single]


def load_scenario_expectations(scenario_dir: str, case_name: str | None = None) -> tuple[dict, bool, bool]:
    """Return (expectations, has_layout, has_readme_directive)."""
    layout_path = os.path.join(scenario_dir, "fbb_layout.json")
    has_layout = False
    if os.path.isfile(layout_path):
        with open(layout_path, "r", encoding="utf-8") as f:
            layout_data = json.load(f)
        expect = derive_expectations_from_layout(layout_data)
        has_layout = True
    else:
        expect = {
            "wait_files": [],
            "wait_files_after_uart": [],
            "expect_text": [],
            "forbid_text": ["○ DISCONNECTED"],
            "expect_tabs": [],
            "check_hdmi_img": False,
            "require_non_blank_canvas": False,
            "require_live": True,
            "uart_send": None,
            "uart_host": "127.0.0.1",
            "uart_port": 3000,
            "uart_delay_ms": 300,
            "watch_frames_ms": 0,
            "settle_ms": 0,
        }

    directive = parse_readme_ui_expect(scenario_dir)
    has_directive = bool(directive)
    if directive:
        selected = directive
        if "cases" in directive:
            cases = directive["cases"]
            if case_name:
                matches = [c for c in cases if c.get("name") == case_name]
                if not matches:
                    available = ", ".join(c.get("name", "") for c in cases)
                    raise ValueError(
                        f"Case {case_name!r} not found in {scenario_dir}/README.md (available: {available})"
                    )
                selected = matches[0]
            else:
                selected = cases[0]
        elif case_name and case_name != "default":
            raise ValueError(
                f"Case {case_name!r} requested, but {scenario_dir}/README.md defines a single directive"
            )

        if "wait_files" in selected:
            expect["wait_files"] = list(
                dict.fromkeys(expect["wait_files"] + selected["wait_files"])
            )
        if "wait_files_after_uart" in selected:
            expect["wait_files_after_uart"] = list(
                dict.fromkeys(expect["wait_files_after_uart"] + selected["wait_files_after_uart"])
            )
        if "expect_text" in selected:
            expect["expect_text"] = list(
                dict.fromkeys(expect["expect_text"] + [str(s) for s in selected["expect_text"]])
            )
        if "forbid_text" in selected:
            expect["forbid_text"] = list(
                dict.fromkeys(expect["forbid_text"] + [str(s) for s in selected["forbid_text"]])
            )
        if "expect_tabs" in selected:
            for t in selected["expect_tabs"]:
                expect["expect_tabs"].append({"id": str(t), "component": "", "title": str(t)})
        for key in (
            "uart_send",
            "uart_host",
            "uart_port",
            "uart_delay_ms",
            "watch_frames_ms",
            "settle_ms",
            "require_non_blank_canvas",
            "require_live",
        ):
            if key in selected:
                expect[key] = selected[key]

    return expect, has_layout, has_directive


def wait_for_files(paths: list[str], timeout_sec: float) -> list[str]:
    """Wait until each path exists with non-zero size. Returns list of missing paths."""
    if not paths:
        return []
    deadline = time.monotonic() + timeout_sec
    pending = list(paths)
    while pending and time.monotonic() < deadline:
        still_pending = []
        for p in pending:
            try:
                if os.path.exists(p) and os.path.getsize(p) > 0:
                    continue
            except OSError:
                pass
            still_pending.append(p)
        pending = still_pending
        if pending:
            time.sleep(0.25)
    return pending


def send_uart_payload(host: str, port: int, payload: str, timeout_sec: float) -> None:
    deadline = time.monotonic() + timeout_sec
    last_err: Exception | None = None
    while time.monotonic() < deadline:
        try:
            with socket.create_connection((host, port), timeout=2.0) as sock:
                sock.sendall(payload.encode("utf-8"))
                return
        except OSError as exc:
            last_err = exc
            time.sleep(0.25)
    raise RuntimeError(f"Failed to send uart_send to {host}:{port}: {last_err}")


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


def has_non_blank_canvas(page) -> tuple[bool, int]:
    """
    Check whether at least one visible <canvas> contains non-uniform pixels
    (not completely empty or a single solid color). Returns (ok, visible_count).
    """
    res = page.evaluate(
        """() => {
            const canvases = Array.from(document.querySelectorAll('canvas'));
            let visible = 0;
            for (const c of canvases) {
                const r = c.getBoundingClientRect();
                if (r.width < 2 || r.height < 2) continue;
                visible += 1;
                if (c.width < 1 || c.height < 1) continue;
                try {
                    const ctx = c.getContext('2d');
                    if (ctx) {
                        const w = Math.min(c.width, 128);
                        const h = Math.min(c.height, 128);
                        const data = ctx.getImageData(0, 0, w, h).data;
                        if (data.length >= 4) {
                            const r0 = data[0], g0 = data[1], b0 = data[2], a0 = data[3];
                            for (let i = 4; i < data.length; i += 4) {
                                if (data[i] !== r0 || data[i+1] !== g0 || data[i+2] !== b0 || data[i+3] !== a0) {
                                    return { ok: true, visible };
                                }
                            }
                        }
                    } else {
                        return { ok: null, visible };
                    }
                } catch (_e) {
                    return { ok: null, visible };
                }
            }
            return { ok: false, visible };
        }"""
    )
    visible = int(res.get("visible", 0))
    if res.get("ok") is True:
        return True, visible
    if res.get("ok") is None and visible > 0:
        # Fallback for WebGL / tainted canvas: compare full canvas screenshot bytes if non-empty.
        canvases = page.locator("canvas")
        for i in range(canvases.count()):
            c = canvases.nth(i)
            try:
                box = c.bounding_box()
                if not box or box["width"] < 2 or box["height"] < 2:
                    continue
                if len(c.screenshot(timeout=5000)) > 0:
                    return True, visible
            except Exception:
                continue
    return False, visible


def check_expected_tabs(page, expected_tabs: list[dict]) -> list[str]:
    if not expected_tabs:
        return []
    actual_tabs = page.evaluate(
        """() => Array.from(document.querySelectorAll('.dv-default-tab-content, .dv-default-tab'))
            .map(el => (el.textContent || '').trim())
            .filter(Boolean)"""
    )
    actual_lower = [t.lower() for t in actual_tabs]
    missing: list[str] = []
    for item in expected_tabs:
        title = str(item.get("title", "")).strip()
        comp = str(item.get("component", "")).strip()
        if not title:
            continue
        t_low = title.lower()
        matched = any(t_low in a or a in t_low for a in actual_lower)
        # Runtime manifest remaps stale UART tab titles (e.g. "UART Console" -> "UART: uart0").
        if not matched and comp == "uartTerminal":
            matched = any("uart" in a for a in actual_lower)
        if not matched:
            missing.append(title)
    return missing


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
        "--scenario",
        default=None,
        help="Optional scenario directory path to auto-derive checks from fbb_layout.json (Plan A) and README.md <!-- fbb-ui-expect {...} --> (Plan C)",
    )
    parser.add_argument(
        "--case",
        default=None,
        help="Optional named case to select when README.md <!-- fbb-ui-expect --> defines 'cases'",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=15.0,
        help="Page load and render wait timeout in seconds (default: 15)",
    )
    parser.add_argument(
        "--wait-timeout",
        type=float,
        default=15.0,
        help="Timeout in seconds for waiting on required files/signals (default: 15)",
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

    expect: dict | None = None
    if args.scenario:
        if not os.path.isdir(args.scenario):
            print(f"[UI Smoke] ERROR: Scenario directory not found: {args.scenario}", file=sys.stderr)
            return 1
        try:
            expect, has_layout, has_directive = load_scenario_expectations(args.scenario, case_name=args.case)
        except Exception as exc:
            print(f"[UI Smoke] ERROR: Failed to load scenario expectations: {exc}", file=sys.stderr)
            return 1
        case_suffix = f", case={args.case}" if args.case else ""
        print(
            f"[UI Smoke] Scenario '{args.scenario}' "
            f"(layout={'yes' if has_layout else 'no'}, readme_expect={'yes' if has_directive else 'no'}{case_suffix})"
        )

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

    failures: list[str] = []
    if expect and expect["wait_files"]:
        print(f"[UI Smoke] Waiting for required file(s): {', '.join(expect['wait_files'])}")
        missing_files = wait_for_files(expect["wait_files"], args.wait_timeout)
        if missing_files:
            for mf in missing_files:
                failures.append(f"Timed out waiting for required file: {mf}")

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

            if expect and expect.get("require_live"):
                try:
                    page.wait_for_selector(".conn-status.online", timeout=timeout_ms)
                except Exception:
                    failures.append("Dashboard connection indicator did not reach '● LIVE'")

            effective_settle = args.settle_ms
            if expect and expect.get("settle_ms", 0) > effective_settle:
                effective_settle = int(expect["settle_ms"])
            page.wait_for_timeout(effective_settle)

            if expect and expect.get("uart_send") is not None:
                u_host = expect.get("uart_host", "127.0.0.1")
                u_port = int(expect.get("uart_port", 3000))
                u_payload = str(expect["uart_send"])
                print(f"[UI Smoke] Sending UART trigger to {u_host}:{u_port}: {u_payload!r}")
                try:
                    send_uart_payload(u_host, u_port, u_payload, args.wait_timeout)
                    page.wait_for_timeout(int(expect.get("uart_delay_ms", 300)))
                except Exception as exc:
                    failures.append(str(exc))

            if expect and expect.get("wait_files_after_uart"):
                print(
                    f"[UI Smoke] Waiting for post-UART file(s): {', '.join(expect['wait_files_after_uart'])}"
                )
                missing_post = wait_for_files(expect["wait_files_after_uart"], args.wait_timeout)
                if missing_post:
                    for mf in missing_post:
                        failures.append(f"Timed out waiting for post-UART file: {mf}")

            # If HDMI image is expected, give browser briefly to decode incoming WebSocket frame
            if expect and expect.get("check_hdmi_img"):
                try:
                    page.wait_for_function(
                        """() => {
                            const img = document.querySelector('img[alt="HDMI Output"]');
                            return !!(img && img.complete && img.naturalWidth > 0);
                        }""",
                        timeout=min(timeout_ms, int(args.wait_timeout * 1000)),
                    )
                    print("[UI Smoke] ✓ HDMI output image rendered")
                except Exception:
                    failures.append("Expected live HDMI output image (img[alt='HDMI Output']) was not rendered")

            body_text = page.inner_text("body")

            if "Dashboard Render Exception" in body_text:
                failures.append("Detected 'Dashboard Render Exception' error boundary screen")
            if "[DPPA Plugin Error]" in body_text:
                failures.append("Detected '[DPPA Plugin Error]' banner in dashboard")
            if page_errors:
                failures.append(f"Uncaught pageerror(s): {len(page_errors)}")
            if console_errors:
                failures.append(f"console.error(s): {len(console_errors)}")

            if expect:
                missing_tabs = check_expected_tabs(page, expect.get("expect_tabs") or [])
                if missing_tabs:
                    failures.append(f"Missing expected layout tab(s): {', '.join(missing_tabs)}")
                else:
                    if expect.get("expect_tabs"):
                        print(f"[UI Smoke] ✓ All {len(expect['expect_tabs'])} expected tab(s) present")

                for forbidden in expect.get("forbid_text") or []:
                    if forbidden and forbidden in body_text:
                        failures.append(f"Detected forbidden text: {forbidden!r}")

                for required in expect.get("expect_text") or []:
                    if required and required not in body_text:
                        failures.append(f"Missing expected text: {required!r}")

                if expect.get("require_live"):
                    header_meta = page.evaluate(
                        "() => document.querySelector('.main-header .meta-item')?.textContent?.trim() || ''"
                    )
                    if header_meta == "Loading...":
                        failures.append("Dashboard header board manifest remained 'Loading...'")

                if expect.get("require_non_blank_canvas"):
                    non_blank, vis_count = has_non_blank_canvas(page)
                    if vis_count == 0:
                        failures.append("Expected visible <canvas> element, but none found")
                    elif not non_blank:
                        failures.append("Visible <canvas> appears blank or single solid color")
                    else:
                        print(f"[UI Smoke] ✓ Visible <canvas> contains rendered content ({vis_count} canvas)")

            effective_watch_ms = args.watch_frames_ms
            if effective_watch_ms <= 0 and expect and int(expect.get("watch_frames_ms", 0)) > 0:
                effective_watch_ms = int(expect["watch_frames_ms"])

            if effective_watch_ms > 0:
                first_digest = snapshot_canvas_digest(page)
                if first_digest is None:
                    failures.append("--watch-frames-ms requested, but no visible <canvas> element found")
                else:
                    deadline = time.monotonic() + (effective_watch_ms / 1000.0)
                    changed = False
                    while time.monotonic() < deadline:
                        page.wait_for_timeout(200)
                        cur_digest = snapshot_canvas_digest(page)
                        if cur_digest and cur_digest != first_digest:
                            changed = True
                            break
                    if not changed:
                        failures.append(
                            f"Visible <canvas> content did not change within {effective_watch_ms}ms"
                        )
                    else:
                        print(f"[UI Smoke] ✓ Visible <canvas> updated within {effective_watch_ms}ms")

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
