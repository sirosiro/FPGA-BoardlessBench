# 01c_protocol_assertion: バグを逃さない「プロトコル違反の自動検知」

ハードウェア開発で最も恐ろしいのは、「読み出し専用（Read-Only）のレジスタに間違えて書き込んでしまった」などのプログラムのバグが、実機では警告も出ずに静かに回路を壊してしまうことです。

このシナリオでは、ルール違反（プロトコル違反）のアクセスを自動的に検知して警告を出してくれる**「プロトコル・アサーション」**の仕組みを体験します。

![FPGA-BoardlessBench (F-BB) Protocol Assertion Dashboard](assets/dashboard.gif)

---

## このシナリオのゴール
**「読み出し専用（RO）や書き込み専用（WO）のレジスタに対する不正アクセスをシミュレータが自動検知する様子を確認する」**

---

## 直感イメージ：CPUとFPGAのやり取り
シミュレータの「見張り番（アサーションエンジン）」が、プログラムがルール違反の操作をした瞬間に警告を出します。

```mermaid
flowchart LR
    subgraph CPU ["C言語プログラム (main.c)"]
        BadWrite["STATUS (読み出し専用) に\n間違えて書き込み！"]
    end

    subgraph Watcher ["見張り番 (Assertion Engine)"]
        Check{"ルール違反を検知！"}
    end

    subgraph Alarm ["警告出力"]
        Log["警告: WRITE_TO_RO\n(読み出し専用への書き込み禁止)"]
    end

    BadWrite --> Check
    Check -->|"違反発見！"| Alarm
```

---

## 3つの基本ステップ（コードの読み方）

[main.c](main.c) の自動テストモード（[main.c](main.c#L99-L149)）では、`/dev/uio0` を `vfpga` にマッピングし（[main.c](main.c#L81)）、`fw_write_reg(vfpga, offset, val)` / `fw_read_reg(vfpga, offset)`（[main.c](main.c#L24-L33)）を使って以下の3ステップを実行しています。

1. **正しいアクセスを行う**
   - `fw_write_reg(vfpga, 0x00, 0x12345678);` で `CTRL`（読み書き可能: RW）に書き込み、`fw_read_reg(vfpga, 0x04);` で `STATUS`（読み出し専用: RO）から読み出します ➔ 正常終了。
2. **わざと間違ったアクセスを行う（テスト）**
   - 読み出し専用の `STATUS` レジスタ（`0x04`）に対して `fw_write_reg(vfpga, 0x04, 0xDEADBEEF);` と書き込んでみます（[main.c](main.c#L108)）。
3. **アサーション警告の記録を確認する**
   - シミュレータ（C-Shim）が `WRITE_TO_RO` 違反を検知して `/tmp/fbb_protocol_violations.log` に記録し、プログラムはログ内に `WRITE_TO_RO` と `reg=STATUS` が含まれていることを検証して `SUCCESS` を出力します。

*(※ 書き込み専用（WO）レジスタ `TRIG`（`0x08`）からの不正読み出し `READ_FROM_WO` は、後述のインタラクティブモードで GPIO Pin 3 または UART キー `4` から体験できます。)*

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。ビルドから実行まで自動で行われます。

```bash
./run.sh
```

**期待される出力例（自動テストモード）：**
```text
=== F-BB Scenario: 01c_protocol_assertion (Automated Mode) ===
=== Scenario 01c_protocol_assertion Test Result: SUCCESS ===
```
実行中、`STATUS`（`0x04`）への不正書き込みにより C-Shim のプロトコル・アサーションが `WRITE_TO_RO` 違反を検知して `stderr` 警告および `/tmp/fbb_protocol_violations.log` へ記録し、`main.c` がその記録を確認して `SUCCESS` を返します。

---

## 2. インタラクティブモード（Webダッシュボードで操作してみよう！）

プロジェクトルートから以下のコマンドを実行すると、インタラクティブモード（`FBB_INTERACTIVE=1` / `VFPGA_INTERACTIVE=1`）で起動します（[main.c](main.c#L151-L250)）。

```bash
./start_lab.sh tests/scenarios/01c_protocol_assertion/
```

ブラウザ（http://localhost:8080）を開くと、`fbb_layout.json` により **「GPIO / Pin Array」**（`vfpga_gpio`: `/dev/uio1`）、**「UART: vfpga_uart」**（`vfpga_uart`: `/dev/ttyUL0`）、**「Transaction Logger」** などのペインが表示されます。以下の操作で正常アクセスとプロトコル違反をリアルタイムに発生させ、**「Transaction Logger」** に警告アラートが流れる様子を確認できます。

| GPIO Pin (`GPIO / Pin Array`) | UART キー (`UART: vfpga_uart`) | 実行される操作 | 結果 |
| :--- | :--- | :--- | :--- |
| **Pin 0** (Bit 0) | **`1`** | `CTRL` (`0x00`) への正常書き込み | `[OK] WRITE` |
| **Pin 1** (Bit 1) | **`2`** | `STATUS` (`0x04`) からの正常読み出し | `[OK] READ` |
| **Pin 2** (Bit 2) | **`3`** | RO `STATUS` (`0x04`) への不正書き込み | `WRITE_TO_RO` 違反 |
| **Pin 3** (Bit 3) | **`4`** | WO `TRIG` (`0x08`) からの不正読み出し | `READ_FROM_WO` 違反 |
| — | **`h`** | ヘルプメニューを再表示 | — |
| — | **`q`** | インタラクティブループを終了 | — |

---

## 3. ちょこっと改造チャレンジ！

理解を深めるために、コードを1箇所だけ変えてみましょう。

- **実験:** [main.c](main.c#L101-L109) の自動テストモード内で、書き込み専用（WO）の `TRIG` レジスタ（`0x08`）への正常な書き込みを追加して `./run.sh` を実行してみてください。
  ```c
  fw_write_reg(vfpga, 0x08, 0x1); // WOレジスタ TRIG への正当な書き込み
  ```
  ルール通りの書き込みでは違反にならず、そのまま `SUCCESS` となることが確認できます。逆に `fw_read_reg(vfpga, 0x08);` を書くと、`READ_FROM_WO` 違反として検知されます！

---

## 次のステップへ
これで「ハードウェアアクセスの安全検証」の重要性が分かりました！

- **次のシナリオ [20_dma_cdma](../20_dma_cdma/README.md)**:  
  次は、CPUを介さずにメガバイト単位のデータを一瞬で転送する高速化技術**「DMA（Direct Memory Access）」**に進みましょう。

---

## さらに詳しく知りたい方へ
GTR（`config.gtr`）のパーミッション属性（RO/WO/RW）の構文仕様やアサーションログの内部パイプラインは、**[ADVANCED.md](ADVANCED.md)** を参照してください。
