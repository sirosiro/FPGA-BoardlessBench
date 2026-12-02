# 02b_multi_spi: 高速・全二重で送受信する「SPI通信」

I2Cは2本の線で手軽に通信できる反面、速度がやや遅く（数十kbps〜数Mbps）、送信と受信を同時に行うことはできませんでした。
そこで、カメラや高速ADC（アナログ・デジタル変換器）、大容量フラッシュメモリなどで使われるのが **「SPI（エス・ピー・アイ）」** です。

SPIは **4本の線（CS, SCLK, MOSI, MISO）** を使い、**「送信しながら同時に受信する（全二重通信）」** という超高速な仕組みを持っています。

このシナリオでは、**「SPIフラッシュメモリ」** と **「SPI電圧センサー（ADC）」** の2つのデバイスを制御します。

![FPGA-BoardlessBench (F-BB) AroundView Dashboard](assets/dashboard.png)

---

## このシナリオのゴール
**「Linux標準のSPIインターフェース（spidev）を使い、フラッシュメモリへの読み書きとADCセンサーの電圧読み取りを行う」**

---

## 直感イメージ：CPUとFPGAのやり取り
SPIでは、「チップセレクト（CS）」という線で通信相手を1つだけ選び、クロックに合わせて同時にデータをやり取りします。

```mermaid
flowchart LR
    subgraph CPU ["CPU (C++: main.cpp)"]
        C_App["プログラム"]
    end

    subgraph SPI_Bus ["Linux SPI デバイス"]
        CS0["/dev/spidev0.0 (CS0: Flash用)"]
        CS1["/dev/spidev0.1 (CS1: ADC用)"]
    end

    subgraph Devices ["外部チップ"]
        Flash["SPI Flash (W25Q128)\n高速データ読み書き"]
        ADC["12-bit ADC (MCP3208)\n電圧をデジタル変換"]
    end

    C_App -->|"① CS0を選択"| CS0
    CS0 <-->|"送信と同時に受信"| Flash

    C_App -->|"② CS1を選択"| CS1
    CS1 <-->|"送信と同時に受信"| ADC
```

---

## 3つの基本ステップ（コードの読み方）

[main.cpp](main.cpp) で行っていることは、以下の3ステップです。

1. **SPIポートを開く (`open`)**
   - `open("/dev/spidev0.0", O_RDWR);` でフラッシュメモリ側を開きます。
2. **送信と受信をセットにして同時に通信する (`ioctl`)**
   - `struct spi_ioc_transfer` に「送りたいデータ（`tx_buf`）」と「受け取る箱（`rx_buf`）」をセットします。
   - `ioctl(fd, SPI_IOC_MESSAGE(1), &tr);` を呼ぶと、送信と受信が1回の操作で同時に完了します。
3. **ADCセンサーから電圧値を読み取る (`/dev/spidev0.1`)**
   - CS1（ADC）に切り替えて3バイト送信すると、アナログ電圧の12ビット値（0〜4095）が受信バッファに返ってきます。

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。

```bash
./run.sh
```

**期待される出力例：**
```text
[SPI Test] Starting SPI multi-device verification...
[SPI Test] 1. Opening SPI Flash (/dev/spidev0.0)...
[SPI Test] Read JEDEC ID...
[SPI Test] JEDEC ID: Manuf=0xEF, Type=0x40, Capacity=0x18
[SPI Test] Status Reg 1 (Before WEL): 0x00
[SPI Test] Status Reg 1 (After WEL): 0x02
[SPI Test] Erasing sector at 0x001000...
[SPI Test] Page Program at 0x001000...
[SPI Test] Reading back written data...
[SPI Test] Read Back: 0xDE 0xAD 0xBE 0xEF
[SPI Test] SPI Flash tests passed.
[SPI Test] 2. Opening SPI ADC (/dev/spidev0.1)...
[SPI Test] ADC Channel 0 Raw Digital Value: 2048 (expected 2048)
[SPI Test] SPI ADC tests passed.
[SPI Test] ALL SPI TESTS COMPLETED SUCCESSFULLY!
```

> **Webダッシュボードで電圧を変えてみよう！**  
> プロジェクトルートから `./start_lab.sh tests/scenarios/02b_multi_spi/` を実行し、ブラウザ（http://localhost:8080）を開くと、インタラクティブモード（`VFPGA_INTERACTIVE`）で動作します。画面上の **電圧スライダー**（MCP3208 パネル）を動かすと、`main.cpp` が CH0〜CH7 を周期読み出しして電圧換算値を **「UART: serial」**（`/dev/ttyPS1`）に出力し、同時に仮想FPGAレジスタ（`/dev/uio0` の `REG_ADC_CH0`〜`REG_ADC_CH7`）を更新するため **「Registers」** や **「Tracer」** でも変化を確認できます！

---

## 2. ちょこっと改造チャレンジ！

理解を深めるために、コードを1箇所だけ変えてみましょう。

- **実験1（非インタラクティブ時のチャンネル指定 & 電圧換算表示）:**  
  [main.cpp](main.cpp#L135-L145) の 135行目付近を見てみてください。
  ```cpp
  uint8_t tx_adc[3] = {0x01, 0x80, 0x00};
  uint8_t rx_adc[3] = {0};
  ok = spi_transfer(adc_fd, tx_adc, rx_adc, 3);
  ```
  `tx_adc[1]` の `0x80` が「Single-Ended・CH0」を指定するコマンド（`0x80 | (ch << 4)`）です。また、`main.cpp` の通常実行では 12bit 生値（`adc_val`）のみ表示していますが、インタラクティブモードの [main.cpp](main.cpp#L193-L197) と同様に `double voltage = (adc_val / 4095.0) * 3.3;` を計算して表示するコードを追加して `./run.sh` を実行してみてください。
- **実験2（全8チャンネルのスキャン処理を読む）:**  
  [main.cpp](main.cpp#L178-L186) の `VFPGA_INTERACTIVE` ループ内では、`tx_loop[0] = 0x01; tx_loop[1] = 0x80 | (ch << 4);` によって CH0〜CH7 を順番にポーリングしています。例えばループ範囲を `ch < 4` に絞るなどして、UART やレジスタモニタの表示がどう変わるか試してみましょう！

---

## 次のステップへ
これで「SPI通信の全二重アクセス」が身につきました！

- **次のシナリオ [03_uart_console](../03_uart_console/README.md)**:  
  次は、組み込み開発のデバッグで最も身近な**「UARTシリアル通信コンソール」**に進みましょう。

---

## さらに詳しく知りたい方へ
W25Q128 / MCP3208 のコマンド仕様や `spi_ioc_transfer` の詳細なタイミングチャートは、**[ADVANCED.md](ADVANCED.md)** を参照してください。
