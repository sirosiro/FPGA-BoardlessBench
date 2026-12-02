# Scenario 02b: 仮想 SPI マルチデバイス - 詳細設計 & アーキテクチャ解説

本ドキュメントは、Linux `spidev` サブシステム、マルチスレーブ（Chip Select 0/1）全二重通信、および仮想ペリフェラルデーモン連携に関する詳細仕様書です。

---

## 1. SPI 全二重通信 & インタラクティブ監視アーキテクチャ

```mermaid
graph TD
    subgraph A_Core["A Core (Master Application)"]
        App["test_bin (main.cpp)"]
    end
    subgraph ShimLayer["Interception Layer"]
        Shim["libfpgashim.so (C-Shim)"]
    end
    subgraph Backend["F-BB Backend & Dashboard (fbb_layout.json)"]
        Flash["fbb_spi_flash (W25Q128)"]
        ADC["fbb_spi_adc (MCP3208)"]
        UART["uart2: serial@e0001000 (/dev/ttyPS1)"]
        UIO["adc_regs: uio@40000000 (/dev/uio0)"]
        WebSlider["Web Dashboard (spiAdcPanel)"]
        WebUART["Web Dashboard (uartTerminal_serial)"]
        WebReg["Web Dashboard (registerMonitor / registerTracer)"]
    end

    App -->|"ioctl(SPI_IOC_MESSAGE)"| Shim
    App -->|"write() [VFPGA_INTERACTIVE]"| Shim
    App -->|"mmap() / uio_regs[ch] [VFPGA_INTERACTIVE]"| Shim
    Shim -->|"CS0: /dev/spidev0.0"| Flash
    Shim -->|"CS1: /dev/spidev0.1"| ADC
    Shim -->|"Serial TX"| UART
    Shim -->|"MMIO 0x00..0x1c"| UIO
    ADC <-->|"Shared Memory"| WebSlider
    UART --> WebUART
    UIO --> WebReg
```

---

## 2. デバイスツリー (`config.dts`) & UIO レジスタマップ (`config.gtr`)

`config.dts` では SPI バスに加えてインタラクティブモード用の UART と UIO レジスタバンクが定義されており、`VFPGA_INTERACTIVE` 有効時（[main.cpp](main.cpp#L148-L228)）に ADC の読み取り結果を通知・可視化します。

| ノード名 (`config.dts`) | デバイスパス | ベースアドレス | 用途 |
| :--- | :--- | :--- | :--- |
| `spi0: spi@e0006000` | `/dev/spidev0` (`.0` / `.1`) | `0xe0006000` | SPI Flash (CS0) / MCP3208 ADC (CS1) |
| `uart2: serial@e0001000` | `/dev/ttyPS1` | `0xe0001000` | `VFPGA_INTERACTIVE` 時のチャンネル変化ログ出力 (`uartTerminal_serial`) |
| `adc_regs: uio@40000000` | `/dev/uio0` | `0x40000000` | CH0〜CH7 値の仮想 FPGA レジスタ保持 (`registerMonitor` / `registerTracer`) |

[config.gtr](config.gtr#L4-L14) では `&adc_regs` に対して以下の 8 レジスタを定義しています：

| オフセット | レジスタ名 | 用途 |
| :--- | :--- | :--- |
| `0x00` 〜 `0x1c` (4バイト刻み) | `REG_ADC_CH0` 〜 `REG_ADC_CH7` | MCP3208 の各チャンネル（CH0〜CH7）の最新 12-bit 変換値を格納 |

---

## 3. 実機デバイス仕様 & データシート

1. **Winbond W25Q128JV (128M-bit NOR Flash)**
   - [W25Q128JV Product Page](https://www.winbond.com/hq/product/code-storage-flash-memory/serial-nor-flash/?__locale=en&partNo=W25Q128JV)
   - [W25Q128JV Datasheet (PDF)](https://www.winbond.com/resource-files/w25q128jv%20revf%2003272018%20plus.pdf)
   - コマンド: JEDEC ID (`0x9F`), Read (`0x03`), Sector Erase (`0x20`), Page Program (`0x02`)
2. **Microchip MCP3208 (12-bit 8ch ADC)**
   - [MCP3208 Product Page](https://www.microchip.com/en-us/product/MCP3208)
   - [MCP3208 Datasheet (PDF)](https://ww1.microchip.com/downloads/en/DeviceDoc/21298e.pdf)
   - 3バイト全二重フレームで 12-bit デジタル変換値を読み出し。

---

## 4. 全二重通信 (`spi_ioc_transfer`) の仕組み

SPI では、送信（MOSI）と受信（MISO）がクロックに同期して **同時に（Full-Duplex）** 行われます。

```c
struct spi_ioc_transfer tr = {
    .tx_buf = (unsigned long)tx,
    .rx_buf = (unsigned long)rx,
    .len = len,
    .speed_hz = 1000000,
    .bits_per_word = 8,
};
ioctl(fd, SPI_IOC_MESSAGE(1), &tr);
```
送信バッファ `tx` から 1 ビット送り出すのと同時に、受信バッファ `rx` に相手からの 1 ビットが吸い込まれます。
