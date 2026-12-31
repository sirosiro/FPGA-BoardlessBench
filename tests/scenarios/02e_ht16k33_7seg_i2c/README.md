# 02e_ht16k33_7seg_i2c: I2Cで画面と数字を光らせる「ディスプレイ制御」

前回の [02_multi_i2c](../02_multi_i2c/README.md) ではI2C通信の基本手順を学びました。
このシナリオでは、I2C通信の実践編として **「4桁7セグメントLED」** と **「OLEDグラフィック画面」** の2つの表示デバイスを同時に光らせてみます！

Webダッシュボードを開くと、実際に画面上でLEDの数字がカウントアップしたり、OLEDにグラフィックが描画される様子がリアルタイムに確認できます。

![FPGA-BoardlessBench (F-BB) HT16K33 7-Segment & OLED I2C Dashboard](assets/dashboard.gif)

---

## このシナリオのゴール
**「1本のI2Cバスから2つの異なるディスプレイ（7セグLEDとOLED）にデータを送り、同時に文字や数字を表示する」**

---

## 直感イメージ：CPUとFPGAのやり取り
同じ1本の通信線（`/dev/i2c-0`）を使って、宛先アドレスを切り替えながら交互に表示データを送信します。

```mermaid
flowchart LR
    subgraph CPU ["CPU (C++: main.cpp)"]
        C_App["プログラム"]
    end

    subgraph I2C_Bus ["1本のI2Cバス (/dev/i2c-0)"]
        Line["SCL (クロック) / SDA (データ)"]
    end

    subgraph Displays ["Webダッシュボード上の画面"]
        LED7["7セグLED (アドレス 0x70)\n「00:00」や「dEAd」を表示"]
        OLED["OLED画面 (アドレス 0x3C)\n図形やテキストを描画"]
    end

    C_App -->|"① 0x70へ数字データを送信"| Line
    Line --> LED7

    C_App -->|"② 0x3Cへ描画コマンドを送信"| Line
    Line --> OLED
```

---

## 3つの基本ステップ（コードの読み方）

[main.cpp](main.cpp) で行っていることは、以下の3ステップです。

1. **7セグLED（アドレス `0x70`）の初期化と数字送信**
   - HT16K33チップに「発振器ON（`0x21`）」「表示ON（`0x81`）」「最大輝度（`0xEF`）」コマンドを送り、`SEVEN_SEG_FONT`（`0`〜`F` のビットマップ）を使って文字や数字を表示します。
2. **OLED画面（アドレス `0x3C`）の初期化とグラフィック描画**
   - SSD1306チップへ描画フレームバッファ（1024バイト）を転送し、ステータス文字列やプログレスバーを表示します。
3. **タイマー表示と診断モードの切り替え**
   - タイマーをカウントアップしながら7セグLEDとOLEDの両方を更新し、一定ステップごとに診断モード（7セグLEDで `dEAd` 点滅、OLEDで `STATUS: 0xDEAD` 表示）へ切り替わります。

---

## 1. まずは動かしてみよう！

Webダッシュボードで視覚的に楽しむため、プロジェクトルートから以下のコマンドを実行します。

```bash
./start_lab.sh tests/scenarios/02e_ht16k33_7seg_i2c/
```

ブラウザで **`http://localhost:8080`** を開いてみてください！  
画面上に **「7セグLED」** と **「OLEDディスプレイ」** が現れ、数字（`MM:SS`）がカウントアップしたり、診断モード時に7セグLEDの **`dEAd`** が点滅し、OLEDに **`STATUS: 0xDEAD`** が表示される様子が確認できます。

*(※CLIで自動テストだけ実行したい場合は `./run.sh` を実行します)*

---

## 2. ちょこっと改造チャレンジ！

理解を深めるために、7セグLEDに表示する文字列を変えてみましょう。

- **実験:** [main.cpp](main.cpp#L228) の 228行目付近（[seg7_write_display](main.cpp#L137) の呼び出し部分）を見てみてください。
  ```cpp
  seg7_write_display(fd,
      SEVEN_SEG_FONT[0x0D], // 'd'
      SEVEN_SEG_FONT[0x0E], // 'E'
      false,
      SEVEN_SEG_FONT[0x0A], // 'A'
      SEVEN_SEG_FONT[0x0D]  // 'd'
  );
  ```
  これらの `SEVEN_SEG_FONT[...]` のインデックスを `0x01, 0x02, 0x03, 0x04`（`1234`）や `0x0B, 0x0E, 0x0E, 0x0F`（`bEEF`）に書き換えて、もう一度 `./run.sh`（または `./start_lab.sh tests/scenarios/02e_ht16k33_7seg_i2c/`）を実行してみてください。  
  7セグLEDの表示文字が変わることが確認できます！

---

## 次のステップへ
これで「I2Cを使った実践的なデバイス制御」が身につきました！

- **次のシナリオ [02b_multi_spi](../02b_multi_spi/README.md)**:  
  次は、I2Cよりもさらに高速に大量のデータを送受信できる**「SPI通信」**に進みましょう。

---

## さらに詳しく知りたい方へ
SSD1306 / HT16K33 の詳細データシートや、C-Shim による共有メモリ（`/dev/shm`）描画バッファ同期の内部構造は、**[ADVANCED.md](ADVANCED.md)** を参照してください。
