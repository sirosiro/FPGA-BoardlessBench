#!/usr/bin/env python3
"""
@file scripts/tests/test_plant_bridge.py
@intent:responsibility
    ADR #018 で導入した汎用 FbbPlantBridge、: WO ストローブ自動クリア、
    mmap64 横取り、および rtl.f ファイルリスト対応の単体テストを実施する。
"""

import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import mmap
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
from vfpga.models import BoardModel, Device, Register
from vfpga.generator_rtl import SimulatorGenerator
from vfpga.generator_shim import ShimGenerator


class TestPlantBridgeAndCoreAdr018(unittest.TestCase):

    def setUp(self):
        self.proj_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../"))
        dev = Device(
            name="vfpga_reg@43c00000",
            path="/dev/uio0",
            dev_type="uio",
            base_reg="0x43c00000 0x1000",
            node_name="vfpga_reg",
            label="vfpga_reg",
        )
        dev.extra_props["fbb,plant-sync-reg"] = "STEP_COMMIT"
        dev.registers = [
            Register(name="CR_CTRL", offset="0x00", direction="RW"),
            Register(name="SR_STATUS", offset="0x04", direction="RO"),
            Register(name="WATCHDOG_KICK", offset="0x24", direction="WO"),
            Register(name="STEP_COMMIT", offset="0xA0", direction="WO"),
        ]
        self.model = BoardModel(devices=[dev], name="test_plant_board")

    def test_simulator_generator_emits_plant_bridge_and_wo_autoclear(self):
        gen = SimulatorGenerator()
        cpp = gen.generate(self.model)

        self.assertIn("class FbbPlantBridge", cpp)
        self.assertIn("0x46425031u", cpp)
        self.assertIn('#define FBB_DEFAULT_PLANT_SYNC_REG "STEP_COMMIT"', cpp)
        self.assertIn("has_plant_pwm_o<T>::value", cpp)
        self.assertIn("has_plant_out_bus<T>::value", cpp)
        self.assertIn("has_plant_in_bus<T>::value", cpp)
        self.assertIn("plant_bridge.step(", cpp)
        self.assertIn("plant_bridge.pace()", cpp)

        # : WO metadata and auto-clear emission
        self.assertIn('.name="WATCHDOG_KICK", .addr=0x43c00024, .is_wo=1', cpp)
        self.assertIn('.name="CR_CTRL", .addr=0x43c00000, .is_wo=0', cpp)
        self.assertIn("if (registers[i].is_wo)", cpp)
        self.assertIn("if (registers[i].is_wo) continue;", cpp)

    def test_shim_generator_emits_mmap64(self):
        gen = ShimGenerator()
        c_src = gen.generate(self.model)
        self.assertIn("void *mmap64(void *addr, size_t length, int prot, int flags, int fd, off64_t offset)", c_src)

    def test_sim_traits_has_plant_ports(self):
        traits_path = os.path.join(self.proj_root, "src/include/sim_traits.h")
        with open(traits_path, "r") as f:
            traits = f.read()
        for sym in ("has_plant_pwm_o", "has_plant_out_bus", "has_plant_in_bus"):
            self.assertEqual(traits.count(sym), 3, f"Expected SFINAE + macro/dummy defs for {sym}")

    def test_cmake_supports_rtl_f_filelist(self):
        cmake_path = os.path.join(self.proj_root, "CMakeLists.txt")
        with open(cmake_path, "r") as f:
            cmake = f.read()
        self.assertIn('EXISTS "${SCENARIO_DIR}/rtl.f"', cmake)
        self.assertIn("RTL_FILELIST", cmake)

    def test_start_gate_and_commit_lockstep_runtime(self):
        """Compile generated sim_main.cpp against mock Vvfpga_top and verify Start-Gate + commit lockstep."""
        dev = Device(
            name="vfpga_reg@43c00000",
            path="/dev/uio0",
            dev_type="uio",
            base_reg="0x43c00000 0x1000",
            node_name="vfpga_reg",
            label="vfpga_reg",
        )
        dev.extra_props["fbb,plant-sync-reg"] = "STEP_COMMIT"
        dev.registers = [
            Register(name="CR_CTRL", offset="0x00", direction="RW"),
            Register(name="SENSOR_IN", offset="0x04", direction="RO"),
            Register(name="STEP_COMMIT", offset="0xA0", direction="WO"),
        ]
        model = BoardModel(devices=[dev], name="test_lockstep_board")
        cpp = SimulatorGenerator().generate(model)

        with tempfile.TemporaryDirectory() as tmpdir:
            shm_path = os.path.join(tmpdir, "vfpga_test_shm")
            sock_path = os.path.join(tmpdir, "plant.sock")

            with open(os.path.join(tmpdir, "verilated.h"), "w") as f:
                f.write(
                    "#pragma once\n"
                    "#include <vector>\n"
                    "struct Verilated {\n"
                    "  static volatile bool finished;\n"
                    "  static void commandArgs(int, char**) {}\n"
                    "  static void traceEverOn(bool) {}\n"
                    "  static bool gotFinish() { return finished; }\n"
                    "};\n"
                    "volatile bool Verilated::finished = false;\n"
                )
            with open(os.path.join(tmpdir, "verilated_vcd_c.h"), "w") as f:
                f.write(
                    "#pragma once\n"
                    "#include <stdint.h>\n"
                    "struct VerilatedVcdC {\n"
                    "  void open(const char*) {}\n"
                    "  void dump(uint64_t) {}\n"
                    "  void close() {}\n"
                    "};\n"
                )
            with open(os.path.join(tmpdir, "vfpga_system_config.h"), "w") as f:
                f.write(
                    f'#define SHM_FILE "{shm_path}"\n'
                    "#define SHM_SIZE 4096\n"
                    '#define PL_SPI_SOCKET ""\n'
                )
            with open(os.path.join(tmpdir, "Vvfpga_top.h"), "w") as f:
                f.write(
                    "#pragma once\n"
                    "#include <stdint.h>\n"
                    "struct Vvfpga_top {\n"
                    "  uint8_t clk = 0, rst_n = 1, w_en = 0;\n"
                    "  uint32_t addr = 0, w_data = 0, r_data = 0;\n"
                    "  uint32_t plant_pwm_o = 0;\n"
                    "  uint32_t plant_out_bus[16] = {0};\n"
                    "  uint32_t plant_in_bus[32] = {0};\n"
                    "  uint32_t cr_ctrl_reg = 0;\n"
                    "  void trace(void*, int) {}\n"
                    "  void eval() {\n"
                    "    if (w_en && addr == 0x43c00000u) cr_ctrl_reg = w_data;\n"
                    "    plant_out_bus[0] = cr_ctrl_reg;\n"
                    "    if (addr == 0x43c00000u) r_data = cr_ctrl_reg;\n"
                    "    else if (addr == 0x43c00004u) r_data = plant_in_bus[0];\n"
                    "    else r_data = 0;\n"
                    "  }\n"
                    "};\n"
                )

            sim_cpp = os.path.join(tmpdir, "sim_main.cpp")
            sim_bin = os.path.join(tmpdir, "vfpga_sim_test")
            with open(sim_cpp, "w") as f:
                f.write(cpp)

            inc_dir = os.path.join(self.proj_root, "src/include")
            res = subprocess.run(
                ["g++", "-std=c++17", "-O2", f"-I{tmpdir}", f"-I{inc_dir}", sim_cpp, "-o", sim_bin],
                capture_output=True, text=True,
            )
            self.assertEqual(res.returncode, 0, f"Compile failed: {res.stderr}")

            # Pre-create zeroed SHM
            with open(shm_path, "wb") as f:
                f.write(b"\x00" * 4096)

            seen_requests = []
            stop_srv = threading.Event()

            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(sock_path)
            srv.listen(1)
            srv.settimeout(0.1)

            def plant_loop():
                while not stop_srv.is_set():
                    try:
                        conn, _ = srv.accept()
                    except socket.timeout:
                        continue
                    with conn:
                        conn.settimeout(0.2)
                        while not stop_srv.is_set():
                            try:
                                buf = b""
                                while len(buf) < 144:
                                    chunk = conn.recv(144 - len(buf))
                                    if not chunk:
                                        break
                                    buf += chunk
                                if len(buf) < 144:
                                    break
                                magic, ver, clk_cyc, step_seq = struct.unpack("<4I", buf[:16])
                                out_w0 = struct.unpack("<I", buf[80:84])[0]
                                seen_requests.append((step_seq, out_w0))
                                in_words = [0] * 32
                                in_words[0] = step_seq * 100
                                resp = struct.pack("<4I32I", magic, ver, 0, 0, *in_words)
                                conn.sendall(resp)
                            except socket.timeout:
                                continue
                            except OSError:
                                break

            t = threading.Thread(target=plant_loop, daemon=True)
            t.start()

            sim_env = os.environ.copy()
            sim_env["FBB_PLANT_SOCK"] = sock_path
            sim_env["FBB_PLANT_SYNC_MODE"] = "commit"
            sim_env["FBB_PLANT_START_GATE"] = "auto"
            sim_env["FBB_PLANT_REALTIME"] = "1"
            sim_env["FBB_PLANT_STEP_US"] = "5000"

            proc = subprocess.Popen(
                [sim_bin], cwd=tmpdir, env=sim_env,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
            )
            try:
                # Before any commit strobe, Start-Gate must hold step_seq=0 even after waiting
                time.sleep(0.15)
                self.assertEqual(seen_requests, [], "Start-Gate must not advance before first commit strobe")

                with open(shm_path, "r+b") as sf:
                    mm = mmap.mmap(sf.fileno(), 4096)
                    try:
                        for k in range(1, 5):
                            # Write CR_CTRL (0x00) and STEP_COMMIT (0xA0)
                            mm[0:4] = struct.pack("<I", 0x100 + k)
                            mm[0xA0:0xA4] = struct.pack("<I", 1)
                            deadline = time.monotonic() + 2.0
                            sensor_val = 0
                            while time.monotonic() < deadline:
                                sensor_val = struct.unpack("<I", mm[4:8])[0]
                                if sensor_val == k * 100:
                                    break
                                time.sleep(0.001)
                            self.assertEqual(sensor_val, k * 100, f"Step {k} did not flush immediately")
                            # Simulate irregular FW pause (> step_us) between steps
                            if k == 2:
                                time.sleep(0.04)
                    finally:
                        mm.close()

                self.assertEqual(
                    seen_requests,
                    [(1, 0x101), (2, 0x102), (3, 0x103), (4, 0x104)],
                    f"Commit lockstep failed exact 1:1 matching: {seen_requests}",
                )
            finally:
                proc.terminate()
                proc.wait(timeout=3)
                if proc.stdout:
                    proc.stdout.close()
                stop_srv.set()
                t.join(timeout=2)
                srv.close()


if __name__ == "__main__":
    unittest.main()
