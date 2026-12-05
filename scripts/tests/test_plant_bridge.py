#!/usr/bin/env python3
"""
@file scripts/tests/test_plant_bridge.py
@intent:responsibility
    ADR #018 で導入した汎用 FbbPlantBridge、: WO ストローブ自動クリア、
    mmap64 横取り、および rtl.f ファイルリスト対応の単体テストを実施する。
"""

import os
import sys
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
        dev.registers = [
            Register(name="CR_CTRL", offset="0x00", direction="RW"),
            Register(name="SR_STATUS", offset="0x04", direction="RO"),
            Register(name="WATCHDOG_KICK", offset="0x24", direction="WO"),
        ]
        self.model = BoardModel(devices=[dev], name="test_plant_board")

    def test_simulator_generator_emits_plant_bridge_and_wo_autoclear(self):
        gen = SimulatorGenerator()
        cpp = gen.generate(self.model)

        self.assertIn("class FbbPlantBridge", cpp)
        self.assertIn("0x46425031u", cpp)
        self.assertIn("has_plant_pwm_o<T>::value", cpp)
        self.assertIn("has_plant_out_bus<T>::value", cpp)
        self.assertIn("has_plant_in_bus<T>::value", cpp)
        self.assertIn("plant_bridge.step(", cpp)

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


if __name__ == "__main__":
    unittest.main()
