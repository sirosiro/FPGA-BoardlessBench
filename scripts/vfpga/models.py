# @intent:responsibility DTS/GTR から抽出される BoardModel・Device・Register 等の内部データモデル定義
# =============================================================================
# Data Models
# =============================================================================

class Register:
    def __init__(self, name, offset, direction='RW', logical_name=None, direction_mode=None, group=None):
        self.name = name
        self.offset = offset
        self.direction = direction.upper()
        self.logical_name = logical_name
        self.direction_mode = direction_mode
        self.group = group or "General"

class I2CSlave:
    def __init__(self, name, addr, compatible, mock_file=None, init_val=0x10):
        self.name = name
        self.addr = addr
        self.compatible = compatible
        self.mock_file = mock_file
        self.init_val = init_val

class SPISlave:
    def __init__(self, name, cs, compatible, mock_file=None, init_val=2048):
        self.name = name
        self.cs = cs
        self.compatible = compatible
        self.mock_file = mock_file
        self.init_val = init_val

class Device:
    def __init__(self, name, path, dev_type, base_reg, node_name=None, label=None):
        self.name = name
        self.path = path
        self.type = dev_type
        self.base_reg = base_reg
        self.node_name = node_name or name.split("_")[0]
        self.label = label
        self.registers = []
        self.extra_props = {}
        self.i2c_slaves = []
        self.spi_slaves = []
        # Parse base_addr and size from base_reg (e.g. "0x40000000 0x1000")
        try:
            parts = base_reg.split()
            self.base_addr = int(parts[0], 0) if len(parts) >= 1 else 0
            self.size = int(parts[1], 0) if len(parts) >= 2 else 0
        except (ValueError, TypeError, IndexError, AttributeError):
            self.base_addr = 0
            self.size = 0

class BoardModel:
    def __init__(self, devices, name="vfpga"):
        self.devices = devices
        self.name = name
    def get_uio_device(self):
        return next((d for d in self.devices if d.type in ['uio', 'gpio', 'dma', 'udmabuf']), None)
    def get_uio_devices(self):
        return [d for d in self.devices if d.type in ['uio', 'gpio', 'dma', 'udmabuf']]
    def get_udmabuf_devices(self):
        return [d for d in self.devices if d.type == 'udmabuf']
    def get_evdev_devices(self):
        return [d for d in self.devices if d.type == 'evdev']
    def get_alsa_devices(self):
        return [d for d in self.devices if d.type == 'alsa']
    def get_uart_devices(self):
        return [d for d in self.devices if d.type == 'uart']
