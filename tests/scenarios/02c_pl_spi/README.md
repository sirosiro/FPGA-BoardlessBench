# PL側 AXI SPI Bridge 検証シナリオ (`02c_pl_spi`)

本シナリオは、PL (FPGA) 側に実装された **自作 AXI-Lite SPI マスタコントローラ (Verilog)** の入出力ピンの物理的動作を Verilator シミュレータ上でキャプチャし、F-BB の外部ペリフェラルエミュレータ (**仮想 12-bit ADC MCP3208**) と UNIX ドメインソケットを介して相互に連携・同期させる、高度な総合検証テストケースです。

![FPGA-BoardlessBench (F-BB) PL AXI SPI Bridge Dashboard](assets/dashboard.png)

---

## 本シナリオの構成と特徴

実機において「PL（RTL）側に配置した SPI コントローラ IP から外部デバイス（ADC）を制御する」回路を、一切の物理 FPGA ボードなし（Boardless）で検証します。

1. **AXI-Lite 接続のカスタム SPI コントローラ (PL/RTL)**
   - `tests/scenarios/02c_pl_spi/vfpga_top.v` にて記述。
   - ベースアドレス `0x40000000`（`/dev/uio0`）に `REG_SPI_TX` (`0x00`), `REG_SPI_RX` (`0x04`), `REG_SPI_CTRL` (`0x08`), `REG_SPI_STATUS` (`0x0c`) レジスタを実装。
   - クロック分周とステートマシンにより、出力ピン `pl_spi_sclk`, `pl_spi_mosi`, `pl_spi_cs_n` を直接ドライブし、入力ピン `pl_spi_miso` をサンプリングします。
2. **透過的レジスタ同期**
   - ファームウェア (`main.cpp`) は、通常の UIO デバイス `/dev/uio0` をオープンして `mmap` し、直接物理メモリレジスタを叩くようにコーディングされています。
   - `libfpgashim.so` のシステムコールフックと、`vfpga_sim` の同期エンジンにより、メモリへの書き込みが瞬時に Verilator 内の RTL レジスタに反映され、クロックが進みます。
3. **PlSpiBridge によるシリアル物理ピン ➔ UNIXドメインソケット変換**
   - シミュレータ (`vfpga_sim`) 内部の `PlSpiBridge` が、RTL の SPI ピンのトグル（SCLK 立ち上がり/立ち下がり、CSアサート）をピン単位で監視します。
   - 8ビット単位（3バイトパディング形式）で蓄積した全二重シリアルバイトデータを、ソケット `/tmp/fbb_spi_b1_c0` を介して外部プロセス `fbb_spi_adc` と双方向同期通信します。
4. **ダッシュボード可視化・対話用の補助ペリフェラル (`vfpga_gpio` / `uart2`)**
   - **`vfpga_gpio` (`/dev/uio1` @ `0x40002000`)**: `config.gtr` で `DATA @ 0x00`, `TRI @ 0x04` が定義されており、`vfpga_top.v` の `l_pins_o[7:0]`（`[0]`: `pl_spi_sclk`, `[1]`: `pl_spi_mosi`, `[2]`: `pl_spi_cs_n`, `[3]`: `pl_spi_miso`, `[7:4]`: FSM `state`）を通じてダッシュボードの `gpioPanel` にピン状態とステートを表示します。
   - **`uart2` (`/dev/ttyUL0` @ `0x40003000`)**: `VFPGA_INTERACTIVE` モード時に `main.cpp` がオープンし、ADC CH0 の変化ログをダッシュボードの UART ターミナルへ出力します。

---

## アーキテクチャ構成

```mermaid
graph TD
    subgraph A_Core["A Core (Master Application)"]
        App["test_bin / main.cpp"] -->|Read/Write REG_SPI_xxx| Shim["libfpgashim.so"]
        App -.->|"VFPGA_INTERACTIVE: open /dev/ttyUL0"| UART["uart2 (/dev/ttyUL0 @ 0x40003000)"]
    end

    subgraph SHM_Layer["Shared Memory (Virtual AXI registers)"]
        Shim -->|mmap redirect| SHM["/tmp/pl_spi_ctrl (Shared Memory File)"]
    end

    subgraph Sim_Engine["RTL Simulation Engine (vfpga_sim)"]
        SHM <-->|Register Syncer| RTL["Verilog SPI Controller (vfpga_top.v)"]
        RTL -->|Pin Toggle: SCLK, MOSI, CS_N| Bridge["PlSpiBridge (sim_main.cpp)"]
        Bridge -->|Pin Input: MISO| RTL
        RTL -->|"l_pins_o[7:0] (SPI Pins & FSM State)"| GPIO["vfpga_gpio (/dev/uio1 @ 0x40002000)"]
    end

    subgraph Peripherals["F-BB Peripheral & Dashboard"]
        Bridge <-->|UNIX Domain Socket: /tmp/fbb_spi_b1_c0| ADC["Virtual SPI ADC (fbb_spi_adc)"]
        GPIO -.->|"DATA @ 0x00 / TRI @ 0x04"| DashGPIO["Dashboard gpioPanel"]
        UART -.->|/dev/ttyUL0| DashUART["Dashboard UART: serial (uartTerminal_serial)"]
    end
```

---

## 通信タイミングと遅延設計 (4バイトシーケンス)

シミュレーション環境では、マスタ（RTL）の送信ビットが確定した段階（CS立ち上がり）でソケット同期を行うため、スレーブの応答データが MISO ピンに物理的に現れるのは **1バイト分遅延** します。
この遅延を吸収しつつ MCP3208 の仕様に整合させるため、検証ファームウェアは以下の **4バイト転送シーケンス** で 12-bit ADC 値を回収します。

1. **Byte 1 送信 (`0x01`: Start Bit)**
   - スレーブはコマンド開始を認識。
2. **Byte 2 送信 (`0x80`: SGL/DIFF=1, CH0)**
   - スレーブはチャンネル設定を認識し、ADC値 (`2048` = `0x800`) を応答バッファに準備。
3. **Byte 3 送信 (`0x00`: dummy)**
   - スレーブの応答上位4ビット (`0x08`) を `rx3` で取得。
4. **Byte 4 送信 (`0x00`: dummy)**
   - スレーブの応答下位8ビット (`0x00`) を `rx4` で取得。
5. **デコード**: `adc_val = ((rx3 & 0x0F) << 8) | rx4` ➔ `2048` となり、正しく判定されます。

---

## テストの実行方法

### 自動テストランナーでの実行
以下のスクリプトを呼び出すことで、RTLコードのビルド、コード自動生成、ファームウェアビルド、および検証アサーションが全て自動実行されます。

```bash
./tests/scenario_runner.sh tests/scenarios/02c_pl_spi
```

### 期待される出力ログ (SUCCESS)
```text
[Runner] >>> Starting Scenario: 02c_pl_spi <<<
...
[Runner] Executing application with LD_PRELOAD...
[Shim Debug] open: /dev/tty
[Shim Debug] open: ./run.sh
[FW] PL SPI verification firmware started.
[Shim Debug] open: /dev/uio0
[FW] Received bytes: 0x00, 0x00, 0x08, 0x00
[FW] Decoded ADC Value: 2048 (Expected: 2048)
[FW] PL SPI ADC verification passed successfully.

[Runner] RESULT: SUCCESS
```
