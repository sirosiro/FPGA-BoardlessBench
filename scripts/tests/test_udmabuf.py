import os
import sys
import unittest

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(PROJECT_ROOT, "scripts"))

from vfpga.parser import DTSParser
from vfpga.generator_base import SystemConfigGenerator
from vfpga.generator_shim import ShimGenerator
from vfpga.generator_rtl import SimulatorGenerator


class TestUdmabufSupport(unittest.TestCase):
    def test_20d_scenario_parses_udmabuf_and_generates_hooks(self):
        gtr_path = os.path.join(
            PROJECT_ROOT, "tests", "scenarios", "20d_udmabuf_dma_stream", "config.gtr"
        )
        model = DTSParser.parse(gtr_path)
        udma_devs = model.get_udmabuf_devices()
        self.assertEqual(len(udma_devs), 3)
        self.assertEqual([d.name for d in udma_devs], ["udmabuf0", "udmabuf1", "udmabuf2"])
        self.assertEqual([d.path for d in udma_devs], ["/dev/udmabuf0", "/dev/udmabuf1", "/dev/udmabuf2"])
        self.assertEqual([d.base_addr for d in udma_devs], [0x40000000, 0x40010000, 0x40020000])
        self.assertEqual([d.size for d in udma_devs], [0x4000, 0x4000, 0x4000])
        self.assertIn("dma-coherent", udma_devs[2].extra_props)

        # Ensure u-dma-buf was NOT misclassified as a DMA controller
        dma_devs = [d for d in model.devices if d.type == "dma"]
        self.assertEqual(len(dma_devs), 1)
        self.assertEqual(dma_devs[0].name, "axi_dma0")

        # SHM size covers 0x40000000..0x40024000 = 0x24000
        self.assertEqual(SystemConfigGenerator.compute_shm_size(model), 0x24000)

        shim_src = ShimGenerator().generate(model)
        self.assertIn('"/dev/udmabuf0"', shim_src)
        self.assertIn('"/dev/udmabuf1"', shim_src)
        self.assertIn('"/dev/udmabuf2"', shim_src)
        self.assertIn("/sys/class/u-dma-buf", shim_src)
        self.assertIn("FBB_DEV_UDMABUF", shim_src)

        sim_src = SimulatorGenerator().generate(model)
        self.assertIn("#define FBB_NUM_UDMABUF_REGIONS 3", sim_src)
        self.assertIn("udmabuf_on_dma_read", sim_src)
        self.assertIn("udmabuf_on_dma_write", sim_src)


if __name__ == "__main__":
    unittest.main()
