"""
@file scripts/test_gen_vfpga.py
@intent:responsibility
    DTSParser および各種コードジェネレータ（C-Shim/RTL/Sim/Manifest）の基本生成契約を検証する単体テスト。
"""
import unittest
import os
import sys
from gen_vfpga import DTSParser, BoardModel, SystemConfigGenerator, DeviceConfigGenerator, ShimGenerator, RTLGenerator, SimulatorGenerator, ManifestGenerator

class TestVFPGAEngine(unittest.TestCase):
    def setUp(self):
        self.sample_dts = """
        / {
            compatible = "test,device-a", "test,device-b";
            model = "Test Board Model V1";
            vfpga_reg@40000000 {
                compatible = "generic-uio";
                reg = <0x40000000 0x1000>;
                label = "/dev/uio0";
                registers = "EN@0x14, RST@0x10";
            };
            i2c_test@50000000 {
                compatible = "cdns,i2c-r1p10";
                reg = <0x50000000 0x100>;
                label = "/dev/i2c-1";
                bus_id = "1";
            };
        };
        """
        # テンポラリなDTSファイルを作成
        with open("test_sample.dts", "w") as f:
            f.write(self.sample_dts)

    def tearDown(self):
        if os.path.exists("test_sample.dts"):
            os.remove("test_sample.dts")

    def test_parser(self):
        model = DTSParser.parse("test_sample.dts")
        self.assertEqual(len(model.devices), 2)
        
        # compatible と model 名のパース結果を確認 (カンマ区切り文字列のパース検証)
        self.assertEqual(model.compatible_bytes, b"test,device-a\x00test,device-b\x00")
        self.assertEqual(model.model_name, "Test Board Model V1")
        
        uio = model.get_uio_device()
        self.assertIsNotNone(uio)
        self.assertEqual(uio.name, "vfpga_reg")
        self.assertEqual(uio.path, "/dev/uio0")
        
        # レジスタが正しくパースされているか
        reg_names = [r.name for r in uio.registers]
        self.assertIn("EN", reg_names)
        self.assertIn("RST", reg_names)
        
        # I2C デバイスの確認
        i2c = next(d for d in model.devices if d.type == "i2c")
        self.assertEqual(i2c.extra_props["bus_id"], "1")

    def test_config_generator(self):
        model = DTSParser.parse("test_sample.dts")
        gen = SystemConfigGenerator()
        content = gen.generate(model)
        self.assertIn("#define SHM_FILE \"/tmp/vfpga_reg\"", content)
        self.assertIn("#define SHM_SIZE 4096", content)

    def test_shim_generator(self):
        model = DTSParser.parse("test_sample.dts")
        gen = ShimGenerator()
        content = gen.generate(model)
        # MMAP ルートの確認
        self.assertIn('{ 0x40000000, 0x1000, SHM_FILE, "/dev/uio0", "vfpga_reg" }', content)
        # I2C マッチングの確認
        self.assertIn('strcmp(pathname, "/dev/i2c-1") == 0', content)
        # 基本的な関数・UIO eventfd / sysfs フックの存在確認
        self.assertIn("int open(const char *pathname, int flags, ...)", content)
        self.assertIn("void *mmap(void *addr, size_t length, int prot, int flags, int fd, off_t offset)", content)
        self.assertIn("int munmap(void *addr, size_t length)", content)
        self.assertIn("static ssize_t i2c_rw_bytes(", content)
        self.assertIn("static ssize_t spi_rw_bytes(", content)
        self.assertIn("static int handle_gpiochip_ioctl(", content)
        self.assertIn("static int handle_gpioline_ioctl(", content)
        self.assertIn("static int open_uio_eventfd(int route_idx, int flags)", content)
        self.assertIn('strncmp(pathname, "/sys/class/uio/", 15) == 0', content)
        self.assertIn("DIR *opendir(const char *name)", content)
        self.assertIn("FILE *fopen(const char *pathname, const char *mode)", content)

    def test_rtl_generator(self):
        model = DTSParser.parse("test_sample.dts")
        gen = RTLGenerator()
        content = gen.generate(model)
        self.assertIn("module vfpga_top", content)
        self.assertIn("output reg [31:0] EN", content)
        self.assertIn("output reg [31:0] RST", content)
        self.assertIn("32'h40000014: EN <= w_data;", content)

    def test_manifest_generator(self):
        import json
        model = DTSParser.parse("test_sample.dts")
        gen = ManifestGenerator()
        content = gen.generate(model)
        manifest = json.loads(content)
        self.assertEqual(manifest["board"], "vfpga_reg")
        self.assertEqual(manifest["shm_path"], "/tmp/vfpga_reg")
        self.assertEqual(manifest["hdmi_output_path"], "/tmp/hdmi_output.bmp")
        self.assertTrue(any(d["name"] == "vfpga_reg" for d in manifest["devices"]))
        self.assertTrue(any(d["type"] == "i2c" for d in manifest["devices"]))

    def test_manifest_gpio_pin_counts(self):
        import json
        import tempfile

        dts_text = """/dts-v1/;
/ {
    gpio_118: gpio@41200000 {
        compatible = "xlnx,xps-gpio-1.00.a";
        reg = <0x41200000 0x1000>;
        label = "/dev/uio0";
        ngpios = <118>;
        registers = "DATA1 @ 0x00, TRI1 @ 0x04, DATA2 @ 0x08, TRI2 @ 0x0C, DATA3 @ 0x10, TRI3 @ 0x14, DATA4 @ 0x18, TRI4 @ 0x1C";
    };
    gpio_dual: gpio@41210000 {
        compatible = "xlnx,xps-gpio-1.00.a";
        reg = <0x41210000 0x1000>;
        label = "/dev/uio1";
        xlnx,gpio-width = <16>;
        xlnx,gpio2-width = <8>;
        registers = "DATA @ 0x00, TRI @ 0x04, DATA2 @ 0x08, TRI2 @ 0x0C";
    };
    gpio_clamped: gpio@41220000 {
        compatible = "xlnx,xps-gpio-1.00.a";
        reg = <0x41220000 0x1000>;
        label = "/dev/uio2";
        ngpios = <200>;
        registers = "DATA @ 0x00, TRI @ 0x04";
    };
    gpio_legacy: gpio@41230000 {
        compatible = "xlnx,xps-gpio-1.00.a";
        reg = <0x41230000 0x1000>;
        label = "/dev/uio3";
        registers = "DATA @ 0x00, TRI @ 0x04";
    };
};
"""
        with tempfile.NamedTemporaryFile("w", suffix=".dts", delete=False) as tf:
            tf.write(dts_text)
            dts_path = tf.name
        try:
            model = DTSParser.parse(dts_path)
            manifest = json.loads(ManifestGenerator().generate(model))
            by_name = {d["name"]: d for d in manifest["devices"]}

            self.assertEqual(by_name["gpio_118"]["pin_count"], 118)
            self.assertEqual(by_name["gpio_dual"]["channel_pins"], [16, 8])
            self.assertEqual(by_name["gpio_dual"]["pin_count"], 24)
            self.assertEqual(by_name["gpio_clamped"]["pin_count"], 118)
            self.assertNotIn("pin_count", by_name["gpio_legacy"])
            self.assertNotIn("channel_pins", by_name["gpio_legacy"])
        finally:
            if os.path.exists(dts_path):
                os.remove(dts_path)

if __name__ == "__main__":
    unittest.main()
