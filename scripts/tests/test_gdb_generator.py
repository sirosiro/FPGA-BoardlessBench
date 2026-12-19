"""
@file scripts/tests/test_gdb_generator.py
@intent:responsibility
    GdbExtensionGenerator がマルチデバイス構成で正しい FBB_SHM_BASE_ADDR と SHM オフセット計算を出力し、
    構文的に有効な fbb_gdb.py およびライブ fd_contexts 検査コードを生成することを検証する。
"""

import os
import sys
import unittest

SCRIPTS_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

from vfpga.generator_gdb import GdbExtensionGenerator
from vfpga.models import BoardModel, Device, Register


class TestGdbGenerator(unittest.TestCase):
    def test_multi_device_shm_base_and_live_fd_contexts(self):
        dev_a = Device("ctrl_a", "/dev/uio0", "uio", "0x40000000 0x1000")
        dev_a.registers = [Register(name="REG_A", offset="0x04", direction="RW")]
        dev_b = Device("ctrl_b", "/dev/uio1", "uio", "0x40002000 0x1000")
        dev_b.registers = [Register(name="REG_B", offset="0x08", direction="RW")]
        model = BoardModel([dev_a, dev_b], name="multi_dev_test")

        code = GdbExtensionGenerator().generate(model)
        # Must compile cleanly as Python source
        compile(code, "fbb_gdb.py", "exec")

        self.assertIn("FBB_SHM_BASE_ADDR = 0x40000000", code)
        self.assertIn("shm_offset = addr - FBB_SHM_BASE_ADDR", code)
        self.assertNotIn('sf.seek(reg["offset"])', code)
        self.assertIn('gdb.parse_and_eval("fd_contexts")', code)
        self.assertIn("FBB_DEV_TYPE_NAMES", code)


if __name__ == "__main__":
    unittest.main()
