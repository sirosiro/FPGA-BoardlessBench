#!/usr/bin/env python3
"""
@file tests/regression_test.py
@intent:responsibility
    全テストシナリオを自動検出してビルド・実行検証を行う回帰テストランナー。
    任意の --ui 指定時は、オプショナルな Playwright UI スモークテスト
    （tests/ui_smoke/check_dashboard.py）を連携実行する（未導入環境では自動スキップ）。
"""
import argparse
import os
import socket
import subprocess
import sys
import signal
import time
from urllib.parse import urlparse

def probe_host_environment():
    """
    Measure host compilation and filesystem latency to automatically
    calibrate appropriate build and execution timeouts.
    """
    if "FBB_BUILD_TIMEOUT" in os.environ and "FBB_TEST_TIMEOUT" in os.environ:
        b_to = int(os.environ["FBB_BUILD_TIMEOUT"])
        a_to = int(os.environ["FBB_TEST_TIMEOUT"])
        return b_to, a_to, f"User configured (Build: {b_to}s, Test: {a_to}s)"

    probe_file = "fbb_probe_tmp.c"
    probe_obj = "fbb_probe_tmp.o"
    probe_start = time.time()
    try:
        with open(probe_file, "w") as f:
            f.write("int main(void) { return 0; }\n")
        subprocess.run(
            ["gcc", "-O2", "-c", probe_file, "-o", probe_obj],
            capture_output=True,
            timeout=10
        )
        probe_dt = time.time() - probe_start
    except Exception:
        probe_dt = 0.50
    finally:
        if os.path.exists(probe_file):
            os.remove(probe_file)
        if os.path.exists(probe_obj):
            os.remove(probe_obj)

    # Robust environment detection: check container runtime, kernel markers (WSL/linuxkit/microsoft), or probe latency
    is_virtualized = (probe_dt > 0.08 or os.path.exists("/.dockerenv") or os.path.exists("/run/.containerenv"))
    if not is_virtualized:
        try:
            with open("/proc/version", "r") as f:
                v = f.read().lower()
                if any(k in v for k in ["microsoft", "wsl", "linuxkit"]):
                    is_virtualized = True
        except Exception:
            pass

    if is_virtualized:
        env_desc = f"Container / Virtualized Environment detected (Probe: {probe_dt:.2f}s)"
        default_build_timeout = 360  # 6 minutes for full Verilator + C++ build + git clones
        default_app_timeout = 60     # 60 seconds for app execution
    else:
        env_desc = f"Native Linux / Fast I/O detected (Probe: {probe_dt:.2f}s)"
        default_build_timeout = 240  # 4 minutes for full build
        default_app_timeout = 45     # 45 seconds for app execution

    b_to = int(os.environ.get("FBB_BUILD_TIMEOUT", default_build_timeout))
    a_to = int(os.environ.get("FBB_TEST_TIMEOUT", default_app_timeout))
    return b_to, a_to, env_desc

def is_port_open(host, port, timeout=0.5):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def run_ui_smoke(ui_url, ui_strict=False, ui_scenario=None):
    smoke_script = os.path.join("tests", "ui_smoke", "check_dashboard.py")
    if not os.path.exists(smoke_script):
        print(f"[UI Smoke] Error: {smoke_script} not found.")
        return False

    parsed = urlparse(ui_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)

    server_proc = None
    started_server = False
    try:
        if host in ("localhost", "127.0.0.1", "::1") and not is_port_open(host, port):
            print(f"\n[UI Smoke] Starting temporary dashboard/server.js for {ui_url} ...")
            os.makedirs("logs", exist_ok=True)
            log_fh = open(os.path.join("logs", "dashboard_ui_smoke.log"), "w")
            try:
                server_proc = subprocess.Popen(
                    ["node", os.path.join("dashboard", "server.js")],
                    stdout=log_fh,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            finally:
                log_fh.close()
            started_server = True
            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline and not is_port_open(host, port):
                if server_proc.poll() is not None:
                    print(f"[UI Smoke] Temporary dashboard/server.js exited early (rc={server_proc.returncode}).")
                    return False
                time.sleep(0.2)
            if not is_port_open(host, port):
                print(f"[UI Smoke] Timed out waiting for {ui_url}.")
                return False

        cmd = [sys.executable, smoke_script, "--url", ui_url]
        if ui_strict:
            cmd.append("--strict")
        if ui_scenario:
            cmd.extend(["--scenario", ui_scenario])
        print(f"\n[UI Smoke] >>> Running: {' '.join(cmd)} <<<")
        proc = subprocess.run(cmd)
        return proc.returncode == 0
    finally:
        if started_server and server_proc is not None and server_proc.poll() is None:
            try:
                os.killpg(os.getpgid(server_proc.pid), signal.SIGTERM)
                server_proc.wait(timeout=3)
            except Exception:
                try:
                    os.killpg(os.getpgid(server_proc.pid), signal.SIGKILL)
                except Exception:
                    pass


def run_ui_lab(target_dirs, ui_url="http://localhost:8080", ui_strict=False):
    """
    Opt-in interactive lab UI verification runner.
    Starts start_lab.sh per scenario (and per README fbb-ui-expect case, if defined),
    runs tests/ui_smoke/check_dashboard.py --scenario <dir> [--case <name>], and cleans up.
    """
    smoke_dir = os.path.join("tests", "ui_smoke")
    smoke_script = os.path.join(smoke_dir, "check_dashboard.py")
    if not os.path.exists(smoke_script):
        print(f"[UI Lab] Error: {smoke_script} not found.")
        return False

    if smoke_dir not in sys.path:
        sys.path.insert(0, smoke_dir)
    import check_dashboard as cd

    parsed = urlparse(ui_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)

    all_ok = True
    for s_dir in target_dirs:
        try:
            cases = cd.list_readme_cases(s_dir)
        except Exception as exc:
            print(f"[UI Lab] FAIL: {s_dir} (invalid fbb-ui-expect: {exc})")
            all_ok = False
            continue
        if not cases:
            cases = [{"name": "default"}]

        for case in cases:
            cname = case.get("name", "default")
            case_env = os.environ.copy()
            for ek, ev in (case.get("env") or {}).items():
                case_env[ek] = ev

            print(f"\n[UI Lab] >>> Starting lab for {s_dir} (case: {cname}) <<<")
            os.makedirs("logs", exist_ok=True)
            for log_name in ("controller.log", "dashboard.log", "sim.log"):
                lp = os.path.join("logs", log_name)
                if os.path.exists(lp):
                    os.remove(lp)

            lab_log_path = os.path.join("logs", f"ui_lab_{os.path.basename(os.path.normpath(s_dir))}_{cname}.log")
            start_ts = time.time()
            lab_proc = None
            with open(lab_log_path, "w") as lf:
                lab_proc = subprocess.Popen(
                    ["./start_lab.sh", s_dir],
                    stdin=subprocess.DEVNULL,
                    stdout=lf,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                    env=case_env,
                )
            try:
                ctrl_log = os.path.join("logs", "controller.log")
                ready = False
                deadline = time.monotonic() + 120.0
                while time.monotonic() < deadline:
                    if lab_proc.poll() is not None:
                        print(f"[UI Lab] start_lab.sh exited early (rc={lab_proc.returncode}). Log: {lab_log_path}")
                        break
                    if is_port_open(host, port) and os.path.exists(ctrl_log):
                        try:
                            if os.path.getmtime(ctrl_log) >= start_ts:
                                if "Backend is ready." in open(ctrl_log, errors="replace").read():
                                    ready = True
                                    break
                        except OSError:
                            pass
                    time.sleep(0.4)

                if not ready:
                    print(f"[UI Lab] FAIL: {s_dir} ({cname}) did not become ready. Log: {lab_log_path}")
                    all_ok = False
                    continue

                cmd = [sys.executable, smoke_script, "--url", ui_url, "--scenario", s_dir]
                if cname != "default" or any(c.get("name") != "default" for c in cases):
                    cmd.extend(["--case", cname])
                if ui_strict:
                    cmd.append("--strict")
                print(f"[UI Lab] >>> Running: {' '.join(cmd)} <<<")
                chk = subprocess.run(cmd)
                if chk.returncode != 0:
                    print(f"[UI Lab] FAIL: {s_dir} ({cname}) check_dashboard rc={chk.returncode}. Log: {lab_log_path}")
                    all_ok = False
                else:
                    print(f"[UI Lab] PASS: {s_dir} ({cname})")
            finally:
                if lab_proc is not None and lab_proc.poll() is None:
                    try:
                        os.killpg(os.getpgid(lab_proc.pid), signal.SIGTERM)
                        lab_proc.wait(timeout=5)
                    except Exception:
                        try:
                            os.killpg(os.getpgid(lab_proc.pid), signal.SIGKILL)
                        except Exception:
                            pass
                for _ in range(30):
                    if not is_port_open(host, port):
                        break
                    time.sleep(0.1)

    return all_ok


def main():
    parser = argparse.ArgumentParser(
        description="F-BB Regression Test Harness (with optional Playwright UI smoke check)"
    )
    parser.add_argument(
        "scenarios",
        nargs="*",
        help="Optional scenario directory names to test (defaults to all scenarios)",
    )
    parser.add_argument(
        "--ui",
        action="store_true",
        help="Run optional Playwright dashboard UI smoke test after scenario tests (auto-skips if not installed)",
    )
    parser.add_argument(
        "--ui-only",
        action="store_true",
        help="Run only the optional Playwright dashboard UI smoke test",
    )
    parser.add_argument(
        "--ui-strict",
        action="store_true",
        help="Fail instead of skipping when Playwright/Chromium is unavailable (for CI/CD)",
    )
    parser.add_argument(
        "--ui-url",
        default="http://localhost:8080",
        help="Dashboard URL for UI smoke test (default: http://localhost:8080)",
    )
    parser.add_argument(
        "--ui-scenario",
        default=None,
        help="Optional scenario directory passed as --scenario to check_dashboard.py",
    )
    parser.add_argument(
        "--ui-lab",
        action="store_true",
        help="Opt-in: start start_lab.sh per scenario and run check_dashboard.py --scenario (including README fbb-ui-expect cases)",
    )
    args = parser.parse_args()

    if args.ui_only:
        if args.ui_lab:
            lab_targets = []
            if args.ui_scenario:
                lab_targets.append(args.ui_scenario)
            else:
                for name in args.scenarios:
                    cand = os.path.join("tests", "scenarios", name)
                    lab_targets.append(cand if os.path.isdir(cand) else name)
            if not lab_targets:
                print("[UI Lab] Error: specify scenario name(s) or --ui-scenario <dir> with --ui-lab --ui-only.")
                sys.exit(1)
            ok = run_ui_lab(lab_targets, ui_url=args.ui_url, ui_strict=args.ui_strict)
        else:
            ok = run_ui_smoke(args.ui_url, ui_strict=args.ui_strict, ui_scenario=args.ui_scenario)
        sys.exit(0 if ok else 1)

    scenarios_dir = "tests/scenarios"
    if not os.path.exists(scenarios_dir):
        print(f"Error: {scenarios_dir} does not exist.")
        sys.exit(1)

    scenarios = []
    for item in sorted(os.listdir(scenarios_dir)):
        path = os.path.join(scenarios_dir, item)
        if os.path.isdir(path):
            run_sh = os.path.join(path, "run.sh")
            config_gtr = os.path.join(path, "config.gtr")
            config_dts = os.path.join(path, "config.dts")
            if os.path.exists(run_sh) and (os.path.exists(config_gtr) or os.path.exists(config_dts)):
                scenarios.append(item)

    if args.scenarios:
        targets = set(args.scenarios)
        scenarios = [s for s in scenarios if s in targets]

    build_timeout, app_timeout, env_desc = probe_host_environment()

    print("=" * 60)
    print(f"F-BB Regression Test Harness (Auto-Calibrating)")
    print(f"Host Environment : {env_desc}")
    print(f"Timeouts         : Build Phase = {build_timeout}s | Execution Phase = {app_timeout}s")
    print(f"Total Scenarios  : {len(scenarios)}")
    print("=" * 60)
    for s in scenarios:
        print(f"  - {s}")
    print("-" * 60)
    
    results = {}
    
    for s in scenarios:
        s_path = os.path.join(scenarios_dir, s)
        print(f"\n[Runner] >>> Starting Test: {s} <<<")
        
        # 1. Clean
        print(f"[Runner] Cleaning environment for {s}...")
        clean_cmd = ["./tests/scenario_runner.sh", s_path, "--clean"]
        subprocess.run(clean_cmd, capture_output=True, text=True)
        if os.path.exists("/tmp/fbb_memory_violation"):
            os.remove("/tmp/fbb_memory_violation")
        
        # Ensure non-interactive batch test environment by completely unsetting VFPGA_INTERACTIVE
        test_env = os.environ.copy()
        test_env.pop("VFPGA_INTERACTIVE", None)

        # 2. Phase 1: Build Phase (Generous timeout, fails fast on compiler errors)
        print(f"[Runner] [Phase 1/2] Building simulation engine & application (timeout: {build_timeout}s)...")
        build_cmd = ["./tests/scenario_runner.sh", s_path, "--build-only"]
        build_proc = subprocess.Popen(
            build_cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
            env=test_env
        )
        b_stdout, b_stderr = "", ""
        try:
            b_stdout, b_stderr = build_proc.communicate(timeout=build_timeout)
            build_passed = (build_proc.returncode == 0)
        except subprocess.TimeoutExpired:
            print(f"[Runner] Scenario {s} build timed out (exceeded {build_timeout}s limit). Terminating...")
            try:
                pgid = os.getpgid(build_proc.pid)
                os.killpg(pgid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            b_stdout, b_stderr = build_proc.communicate()
            results[s] = "FAILED (Build Timeout)"
            print(f"[Runner] RESULT: {s} FAILED (Build Timeout)")
            continue

        if not build_passed:
            results[s] = f"FAILED (Build Error: {build_proc.returncode})"
            print(f"[Runner] RESULT: {s} FAILED (Build Error: {build_proc.returncode})")
            print("--- Build Output (last 30 lines) ---")
            lines = b_stdout.splitlines() + b_stderr.splitlines()
            for line in lines[-30:]:
                print(line)
            print("-" * 60)
            continue

        # 3. Phase 2: App Execution Phase (Monitored for hangs, deadlocks, and assertions)
        is_infinite = s in ("S01_cpp_lfsr_sequencer",)
        scenario_app_timeout = 15 if is_infinite else app_timeout
        print(f"[Runner] [Phase 2/2] Executing scenario with RTL simulator (timeout: {scenario_app_timeout}s)...")
        run_cmd = ["./tests/scenario_runner.sh", s_path, "--skip-build"]
        
        proc = subprocess.Popen(
            run_cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
            env=test_env
        )
        
        stdout, stderr = "", ""
        is_passed = False
        try:
            stdout, stderr = proc.communicate(timeout=scenario_app_timeout)
            is_passed = (proc.returncode == 0)
        except subprocess.TimeoutExpired:
            if is_infinite:
                print(f"[Runner] Scenario {s} timed out as expected. Terminating process group...")
            else:
                print(f"[Runner] Scenario {s} execution timed out (exceeded {scenario_app_timeout}s limit)...")
            try:
                pgid = os.getpgid(proc.pid)
                os.killpg(pgid, signal.SIGTERM)
                time.sleep(1)
                os.killpg(pgid, signal.SIGKILL)
            except ProcessLookupError:
                pass
                
            try:
                stdout, stderr = proc.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                stdout, stderr = proc.communicate()
            is_passed = is_infinite  # Only treat timeout as pass for intentional infinite loops
            
        if is_passed:
            print(f"[Runner] RESULT: {s} PASSED")
            results[s] = "PASSED"
        else:
            exit_code = proc.returncode
            fail_reason = "Execution Timeout" if exit_code == -15 else f"Exit Code: {exit_code}"
            print(f"[Runner] RESULT: {s} FAILED ({fail_reason})")
            results[s] = f"FAILED ({fail_reason})"
            
            # Print last 30 lines of runner output
            print("--- Runner Output (last 30 lines) ---")
            lines = stdout.splitlines() + stderr.splitlines()
            for line in lines[-30:]:
                print(line)
                
            # Print controller.log and simulator.log if they exist
            controller_log = os.path.join(s_path, "controller.log")
            if os.path.exists(controller_log):
                print(f"--- controller.log (last 20 lines) ---")
                with open(controller_log, "r") as f:
                    c_lines = f.readlines()
                    for line in c_lines[-20:]:
                        print(line.strip())
                        
            simulator_log = os.path.join(s_path, "simulator.log")
            if os.path.exists(simulator_log):
                print(f"--- simulator.log (last 20 lines) ---")
                with open(simulator_log, "r") as f:
                    s_lines = f.readlines()
                    for line in s_lines[-20:]:
                        print(line.strip())
            
            print("-" * 60)
            
    print("\n" + "=" * 60)
    print("TEST EXECUTION SUMMARY")
    print("=" * 60)
    passed_count = 0
    failed_count = 0
    for s, res in results.items():
        print(f"  {s:<40}: {res}")
        if "PASSED" in res:
            passed_count += 1
        else:
            failed_count += 1
            
    print("-" * 60)
    print(f"Total: {len(results)} | Passed: {passed_count} | Failed: {failed_count}")
    print("=" * 60)

    ui_failed = False
    if args.ui_lab:
        lab_targets = [args.ui_scenario] if args.ui_scenario else [os.path.join(scenarios_dir, s) for s in scenarios]
        lab_ok = run_ui_lab(lab_targets, ui_url=args.ui_url, ui_strict=args.ui_strict)
        print(f"  {'[UI Lab] Interactive lab UI check':<40}: {'PASSED/SKIPPED' if lab_ok else 'FAILED'}")
        if not lab_ok:
            ui_failed = True
    elif args.ui:
        ui_ok = run_ui_smoke(args.ui_url, ui_strict=args.ui_strict, ui_scenario=args.ui_scenario)
        print(f"  {'[UI Smoke] Dashboard check':<40}: {'PASSED/SKIPPED' if ui_ok else 'FAILED'}")
        if not ui_ok:
            ui_failed = True

    if failed_count > 0 or ui_failed:
        sys.exit(1)
    else:
        sys.exit(0)

if __name__ == "__main__":
    main()
