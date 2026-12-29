"""
@file scripts/vfpga/generator_shim.py
@intent:responsibility
    DTS モデル（BoardModel）を解析し、libfpgashim.c.template に対する mmap ルートテーブル（routes[]）、
    レジスタアクセス権限テーブル（reg_perms[]）、I2C/UART/SPI/RPMsg 各デバイスパス判定コードを展開・注入して
    具象 C-Shim ソースコード（libfpgashim.c）を生成する。
@intent:rationale
    DTS の変更に合わせて C-Shim のルーティングテーブルを 100% 自動同期させることで、
    手動修正によるマッピング漏れやレジスタ権限の不整合を根絶する（Single Source of Truth 原則）。
"""

import os
from vfpga.models import BoardModel
from vfpga.generator_base import BaseGenerator
from vfpga.generator_rtl import _apply_gpio_pin_metadata


def _extract_gpio_chip_entry(dev, min_base, chip_idx):
    base_off = dev.base_addr - min_base
    out_off = [-1, -1, -1, -1]
    in_off = [-1, -1, -1, -1]
    dir_off = [-1, -1, -1, -1]
    dir_output_is_1 = 0
    for reg in dev.registers:
        r_up = reg.name.upper()
        l_up = (reg.logical_name or reg.name).upper()
        off_val = base_off + int(reg.offset, 0)
        bank = 1 if ("2" in r_up or "2" in l_up) and not r_up.endswith("32") else 0
        for idx in range(4):
            if r_up.endswith(f"_{idx}") or l_up.endswith(f"_{idx}"):
                bank = idx
                break
        if getattr(reg, "direction_mode", None) is not None:
            if dir_off[bank] < 0:
                dir_off[bank] = off_val
            if bank == 0:
                has_tri = ("TRI" in r_up or "TRI" in l_up)
                has_inv = ("INV" in r_up or "INV" in l_up)
                dir_output_is_1 = 0 if (has_tri and not has_inv) else 1
        elif any(k in l_up or k in r_up for k in ("DATA_IN", "PDIR", "DIN", "PIN_IN", "PSR")) or l_up == "IN" or r_up == "IN":
            if in_off[bank] < 0:
                in_off[bank] = off_val
        elif any(k in l_up or k in r_up for k in ("DATA_OUT", "PDOR", "DATA", "DR", "GPIO_OUT")) or l_up == "OUT" or r_up == "OUT":
            if out_off[bank] < 0:
                out_off[bank] = off_val
    for b in range(4):
        if in_off[b] < 0 and out_off[b] >= 0:
            in_off[b] = out_off[b]
        if out_off[b] < 0 and in_off[b] >= 0:
            out_off[b] = in_off[b]

    meta = {}
    _apply_gpio_pin_metadata(dev, meta)
    lines = meta.get("pin_count") or (64 if out_off[1] >= 0 or in_off[1] >= 0 else 32)
    out_str = ", ".join(str(x) for x in out_off)
    in_str = ", ".join(str(x) for x in in_off)
    dir_str = ", ".join(str(x) for x in dir_off)
    return '    { "gpiochip%d", "%s", %d, %d, { %s }, { %s }, { %s } }' % (
        chip_idx, dev.name[:31], lines, dir_output_is_1, out_str, in_str, dir_str
    )


class ShimGenerator(BaseGenerator):
    """
    @class ShimGenerator
    @intent:responsibility
        libfpgashim.c の生成を担当。DTS のペリフェラルノードから各種ルート情報・判定コードを展開。
    """

    def generate(self, model: BoardModel):
        """
        @intent:responsibility
            BoardModel のデバイス構成から libfpgashim.c ソースコード文字列を生成する。
        @intent:pre-condition
            templates/libfpgashim.c.template が存在し、必要なフォーマット指定子（%s / %d）を含んでいること。
        """
        mmap_routes, i2c_matches, uart_matches, spi_matches, rpmsg_matches = [], [], [], [], []
        uart_count = 0
        mmap_devs = [dev for dev in model.devices if dev.type in ["uio", "gpio", "dma", "udmabuf"]]
        mmap_devs.sort(key=lambda d: d.base_addr)
        for dev in mmap_devs:
            reg_parts = dev.base_reg.split()
            if len(reg_parts) >= 2:
                mmap_routes.append('    { %s, %s, SHM_FILE, "%s", "%s" }' % (reg_parts[0], reg_parts[1], dev.path, dev.name))
        for i, dev in enumerate(model.devices):
            if dev.type == "i2c":
                bus_id = dev.extra_props.get("bus_id", "1")
                i2c_matches.append(
                    '    if (pathname != NULL && strcmp(pathname, "%s") == 0) { if (out_bus_id) *out_bus_id = %s; return 1; }'
                    % (dev.path, bus_id)
                )
            elif dev.type == "uart":
                uart_count += 1
                uart_matches.append(
                    '    if (pathname != NULL && strcmp(pathname, "%s") == 0) { if (out_uart_id) *out_uart_id = %d; return 1; }'
                    % (dev.path, uart_count)
                )
            elif dev.type == "spi":
                bus_id = dev.extra_props.get("bus_id", "0")
                if hasattr(dev, "spi_slaves"):
                    for slave in dev.spi_slaves:
                        dev_path = f"/dev/spidev{bus_id}.{slave.cs}"
                        spi_code = (int(bus_id) << 8) | int(slave.cs)
                        spi_matches.append(
                            '    if (pathname != NULL && strcmp(pathname, "%s") == 0) { if (out_spi_code) *out_spi_code = %d; return 1; }'
                            % (dev_path, spi_code)
                        )
            elif dev.type == "rpmsg":
                rpmsg_matches.append(
                    '    if (pathname != NULL && strcmp(pathname, "%s") == 0) {\n'
                    "        return handle_rpmsg_open();\n"
                    "    }" % dev.path
                )

        reg_perm_entries = []
        for dev in mmap_devs:
            for reg in dev.registers:
                base_addr_str = dev.base_reg.split()[0] if dev.base_reg else "0x0"
                reg_perm_entries.append('    { %s, %s, "%s", "%s" }' % (base_addr_str, reg.offset, reg.name, reg.direction))
        reg_perm_str = ", ".join(reg_perm_entries) if reg_perm_entries else ""
        num_reg_perms = len(reg_perm_entries)

        min_base = min(d.base_addr for d in mmap_devs) if mmap_devs else 0
        gpio_devs = [dev for dev in mmap_devs if dev.type == "gpio"]
        gpio_chip_entries = [
            _extract_gpio_chip_entry(dev, min_base, idx) for idx, dev in enumerate(gpio_devs)
        ]
        num_gpio_chips = len(gpio_chip_entries)
        if not gpio_chip_entries:
            gpio_chip_entries = ['    { "gpiochip0", "none", 0, 0, { -1, -1, -1, -1 }, { -1, -1, -1, -1 }, { -1, -1, -1, -1 } }']

        evdev_entries = []
        for dev in model.get_evdev_devices():
            ev_path = dev.path or "/dev/input/event0"
            ev_base = os.path.basename(ev_path)
            fifo_path = f"/tmp/fbb_evdev_{ev_base}"
            abs_x_max = int(dev.extra_props.get("abs_x_max", 255))
            abs_y_max = int(dev.extra_props.get("abs_y_max", 255))
            evdev_entries.append(
                '    { "%s", "%s", "%s", %d, %d }' % (ev_path, dev.name[:31], fifo_path, abs_x_max, abs_y_max)
            )
        num_evdev_devs = len(evdev_entries)
        if not evdev_entries:
            evdev_entries = ['    { NULL, "none", NULL, 255, 255 }']

        alsa_entries = []
        for dev in model.get_alsa_devices():
            al_path = dev.path or "/dev/snd/pcmC0D0p"
            al_base = os.path.basename(al_path)
            stream_path = f"/tmp/fbb_alsa_{al_base}"
            sample_rate = int(dev.extra_props.get("sample_rate", 48000))
            channels = int(dev.extra_props.get("channels", 2))
            period_frames = int(dev.extra_props.get("period_frames", 512))
            alsa_entries.append(
                '    { "%s", "%s", "%s", %d, %d, %d }' % (al_path, dev.name[:31], stream_path, sample_rate, channels, period_frames)
            )
        num_alsa_devs = len(alsa_entries)
        if not alsa_entries:
            alsa_entries = ['    { NULL, "none", NULL, 48000, 2, 512 }']

        # テンプレートファイルを読み込む
        template_path = os.path.join(os.path.dirname(__file__), "templates/libfpgashim.c.template")
        with open(template_path, "r") as f:
            template = f.read()

        return template % (
            ", ".join(mmap_routes),
            reg_perm_str,
            num_reg_perms,
            num_gpio_chips,
            ",\n".join(gpio_chip_entries),
            num_evdev_devs,
            ",\n".join(evdev_entries),
            num_alsa_devs,
            ",\n".join(alsa_entries),
            " ".join(i2c_matches),
            " ".join(uart_matches),
            " ".join(spi_matches),
            "\n".join(rpmsg_matches),
        )
