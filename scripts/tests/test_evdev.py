import json
import os
import sys
import unittest

SCRIPT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from vfpga.parser import DTSParser
from vfpga.generator_shim import ShimGenerator
from vfpga.generator_rtl import ManifestGenerator


class TestEvdevSupport(unittest.TestCase):
    def test_24_dts_parse_and_generate(self):
        dts_path = os.path.abspath(
            os.path.join(SCRIPT_DIR, "..", "tests", "scenarios", "24_hdmi_evdev_touch", "config.dts")
        )
        model = DTSParser.parse(dts_path)
        ev_devs = model.get_evdev_devices()
        self.assertEqual(len(ev_devs), 1)
        ev = ev_devs[0]
        self.assertEqual(ev.path, "/dev/input/event0")
        self.assertEqual(ev.extra_props.get("abs_x_max"), 255)
        self.assertEqual(ev.extra_props.get("abs_y_max"), 255)

        shim = ShimGenerator().generate(model)
        self.assertIn("FBB_NUM_EVDEV_DEVS 1", shim)
        self.assertIn('"/dev/input/event0"', shim)
        self.assertIn('"/tmp/fbb_evdev_event0"', shim)
        self.assertIn("handle_evdev_ioctl", shim)

        manifest = json.loads(ManifestGenerator().generate(model))
        m_ev = [d for d in manifest["devices"] if d.get("type") == "evdev"]
        self.assertEqual(len(m_ev), 1)
        self.assertEqual(m_ev[0]["path"], "/dev/input/event0")
        self.assertEqual(m_ev[0]["fifo_path"], "/tmp/fbb_evdev_event0")
        self.assertEqual(m_ev[0]["abs_x_max"], 255)
        self.assertEqual(m_ev[0]["abs_y_max"], 255)


if __name__ == "__main__":
    unittest.main()
