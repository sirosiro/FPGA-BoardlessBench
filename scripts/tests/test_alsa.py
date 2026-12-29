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


class TestAlsaSupport(unittest.TestCase):
    def test_25_dts_parse_and_generate(self):
        dts_path = os.path.abspath(
            os.path.join(SCRIPT_DIR, "..", "tests", "scenarios", "25_alsa_audio_pcm", "config.dts")
        )
        model = DTSParser.parse(dts_path)
        al_devs = model.get_alsa_devices()
        self.assertEqual(len(al_devs), 1)
        al = al_devs[0]
        self.assertEqual(al.path, "/dev/snd/pcmC0D0p")
        self.assertEqual(al.extra_props.get("sample_rate"), 48000)
        self.assertEqual(al.extra_props.get("channels"), 2)
        self.assertEqual(al.extra_props.get("period_frames"), 512)

        shim = ShimGenerator().generate(model)
        self.assertIn("FBB_NUM_ALSA_DEVS 1", shim)
        self.assertIn('"/dev/snd/pcmC0D0p"', shim)
        self.assertIn('"/tmp/fbb_alsa_pcmC0D0p"', shim)
        self.assertIn("handle_alsa_ioctl", shim)

        manifest = json.loads(ManifestGenerator().generate(model))
        m_al = [d for d in manifest["devices"] if d.get("type") == "alsa"]
        self.assertEqual(len(m_al), 1)
        self.assertEqual(m_al[0]["stream_path"], "/tmp/fbb_alsa_pcmC0D0p")
        self.assertEqual(m_al[0]["sample_rate"], 48000)
        self.assertEqual(m_al[0]["channels"], 2)
        self.assertEqual(m_al[0]["format"], "S16_LE")


if __name__ == "__main__":
    unittest.main()
