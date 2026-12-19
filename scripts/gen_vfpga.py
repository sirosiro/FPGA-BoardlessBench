#!/usr/bin/env python3
"""
@file scripts/gen_vfpga.py
@intent:responsibility
    vfpga パッケージの CLI エントリポイントおよび後方互換ファサード。
    GTR/DTS 解析から C-Shim・RTL・シミュレータ・Manifest・GDB 拡張の生成を実行する。
"""
import sys
import os

# Ensure the scripts directory is in sys.path so the vfpga package can be imported
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# Expose package classes for backward compatibility (Facade)
from vfpga.models import Device, Register, I2CSlave, BoardModel
from vfpga.parser import DTSParser
from vfpga.generator_base import BaseGenerator, SystemConfigGenerator, DeviceConfigGenerator
from vfpga.generator_shim import ShimGenerator
from vfpga.generator_rtl import RTLGenerator, SimulatorGenerator, ManifestGenerator, RustPACGenerator
from vfpga.orchestrator import GeneratorOrchestrator

if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(1)
    model = DTSParser.parse(sys.argv[1])
    GeneratorOrchestrator(model, sys.argv[1]).generate_all()
