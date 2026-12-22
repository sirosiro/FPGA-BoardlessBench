# 20_dma_cdma: CPUを使わずに大量コピーする「DMA転送」

画像データやネットワークパケットなど、メガバイト単位の大きなデータをCPUが1バイトずつ `for` ループでコピーしていると、CPUがそれだけで手一杯になって他の処理が止まってしまいます。

そこで登場するのが **「DMA（Direct Memory Access: 直接メモリアクセス）」** です。
CPUが「ここからここまでコピーしておいて！」と専用のハードウェア（DMAコントローラ）に頼むだけで、CPUは別の仕事をしている間にハードウェアがメモリ間コピーを完了してくれます。

このシナリオでは、Zynq AXI CDMA（PG034 Simple-Mode）のレジスタプログラミングモデルを再現した **C++ 機能エミュレーション**（`process_simple_cdma()` / `memmove()` ベース）を通じて、FW からの DMA 制御・メモリ転送・エラー検知・UIO 割り込み処理をボードレスで検証します。

> [!NOTE]
> **検証範囲（Level 1 と Level 2 の区別）**  
> 本シナリオは **FW 統合・機能検証（Level 1）** を対象としています。転送本体は Verilator の Verilog AXI4 RTL 回路ではなく C++ シミュレータ側の `process_simple_cdma()` で実装されているため、AXI4 バースト、`VALID`/`READY` ハンドシェイク、バックプレッシャー、サイクル単位のバス競合等の **RTL・バスプロトコル検証（Level 2）** は対象外です。

![FPGA-BoardlessBench (F-BB) AXI CDMA Dashboard](assets/dashboard.gif)

---

## このシナリオのゴール
**「AXI CDMA のレジスタに転送元・転送先・サイズを設定し、ハードウェア（`sim_main.cpp`）側の自動転送と完了割り込み（IRQ）でメモリ間転送を実行する」**

---

## 直感イメージ：CPUとFPGAのやり取り
FW 側では `memcpy` も `CDMASR` ステータス直書きも行いません。CPUはレジスタ（`CDMACR` / `SA` / `DA` / `BTT`）を設定して起動するだけで、データ転送と `CDMASR` 更新・割り込み通知はハードウェア側が代行します。

```mermaid
flowchart LR
    subgraph CPU ["CPU (C言語: main.c)"]
        Order["レジスタ設定\n① Soft Reset (CDMACR bit 2)\n② SA: 0x40000000\n③ DA: 0x40003000\n④ BTT: 1024 (起動)"]
    end

    subgraph DMA ["AXI CDMA ハードウェア (sim_main.cpp)"]
        Engine["Simple-Mode DMA 転送エンジン\n(アドレス・アライメント検証 / 転送 / IRQ)"]
    end

    subgraph Memory ["メモリ空間"]
        SRC["転送元バッファ (SRC)"]
        DST["転送先バッファ (DST)"]
    end

    CPU -->|"MMIO 書込み"| DMA
    DMA -->|"自動コピー"| SRC
    SRC -->|"完了後に CDMASR / IRQ 更新"| DST
```

---

## PG034 準拠レジスタと基本ステップ（コードの読み方）

[main.c](main.c) の Test 1〜5 はすべて、Verilator シミュレータ（[generator_rtl.py](../../../scripts/vfpga/generator_rtl.py) の `process_simple_cdma()`）によるハードウェア自動転送を使用します。

1. **Soft Reset（`CDMACR` bit 2）**: 転送前に `CDMACR = (1u << 2)` を書き込み、HW 側がリセット完了（bit 2 クリア・`CDMASR.Idle = 1`）するまで待機します。
2. **転送パラメータ設定（`CDMACR`, `SA`, `DA`）**: 必要に応じて `IOC_IrqEn`（`CDMACR` bit 12）を設定し、`SA`（`0x18`）・`DA`（`0x20`）へ物理アドレスを書込みます。
3. **起動と完了待機（`BTT`, `CDMASR`, IRQ）**: `BTT`（`0x28`）への書込みをトリガーに HW 転送が開始され、FW は `CDMASR`（`0x04`）ポーリングまたは `/dev/uio0` の `poll()` / `read()` で完了を受け取ります。

### 検証される `CDMASR` ビット（PG034 準拠）
| ビット | 名称 | 種別 | 意味 |
| :--- | :--- | :---: | :--- |
| bit 1 | `Idle` | RO | `1` = 転送完了・待機中 |
| bit 4 | `DMAIntErr` | RO | 内部エラー（本環境では 4 バイト非アライメントアドレスを検知） |
| bit 5 | `DMASlvErr` | RO | スレーブエラー（定義定数のみ） |
| bit 6 | `DMADecErr` | RO | デコードエラー（未マップ／範囲外アドレスを検知） |
| bit 12 | `IOC_Irq` | W1C | 転送完了割り込みフラグ（`1` 書込みでクリア） |
| bit 14 | `Err_Irq` | W1C | エラー割り込みフラグ（`CDMACR.Err_IrqEn` 有効時に発火） |

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。

```bash
./run.sh
```

**期待される出力例（バッチ回帰モード `./test_bin --batch`）：**
- **Test 1**: Normal AXI CDMA Hardware Transfer (`1024 B`, `CDMASR: 0x00000002`) → `[PASS]`
- **Test 2**: Decode Error (Unmapped SA `0xDEADC000` → `DMADecErr` bit 6, `CDMASR: 0x00000042`) → `[PASS]`
- **Test 3**: Partial Transfer (`256 B` into `1024 B` buffer, residual data preserved) → `[PASS]`
- **Test 4**: Alignment Error (Unaligned SA `0x40000003` / DA `0x40003002` → `DMAIntErr` bit 4, `CDMASR: 0x00000012`) → `[PASS]`
- **Test 5**: Functional Auto-DMA (`BTT=512` + Completion IRQ via `/dev/uio0` + `CDMASR.IOC_Irq` W1C clear) → `[PASS]`
- **Test 6**: Decode Error Interrupt (`Err_IrqEn` + unmapped SA → `DMADecErr | Err_Irq` + `/dev/uio0` IRQ + W1C clear) → `[PASS]`

> **Webダッシュボードで対話モード（GPIOトリガー）を使ってみよう！**  
> `./start_lab.sh tests/scenarios/20_dma_cdma/` を実行すると、ブラウザ（http://localhost:8080）の **GPIO / Pin Array**（`gpio0`）の Pin 0〜5 を HIGH に切り替えることで **Test 1〜6 すべて** を個別にトリガーできます：
> - **Pin 0 (HIGH)**: Test 1 - 正常機能エミュレーション転送 (`1024 B`)
> - **Pin 1 (HIGH)**: Test 2 - デコードエラー (`SA=0xDEADC000` → `DMADecErr`)
> - **Pin 2 (HIGH)**: Test 3 - 部分転送 (`256 B` 転送・残領域保持)
> - **Pin 3 (HIGH)**: Test 4 - アライメントエラー (`SA/DA` 非アライメント → `DMAIntErr`)
> - **Pin 4 (HIGH)**: Test 5 - 機能エミュレーション転送＋完了 IRQ・W1C クリア (`512 B`)
> - **Pin 5 (HIGH)**: Test 6 - デコードエラー＋`Err_Irq`・W1C クリア

*(補足: 実機 Linux ユーザー空間でキャッシュ付きメモリと DMA を行う場合は、本サンプルの `O_SYNC` による非キャッシュマッピングのほか、カーネルの DMA API や `dma-buf` 等の正式なキャッシュ同期機構を使用してください。)*

---

## 2. ちょこっと改造チャレンジ！

`test_normal_transfer()`（[main.c](main.c)）で `cdma_kick_and_poll()` の `btt` を `1024` から `512` や `0x2000`（バッファ範囲外）に変更して `./run.sh` を実行し、部分コピーや `DMADecErr`（bit 6）の挙動を確認してみてください。

---

## 次のステップへ
- **次のシナリオ [21_can_socketcan_ecu](../21_can_socketcan_ecu/README.md)**: 車載CAN通信 & OBD-II診断へ進みます。
- **関連**: Mコアから CDMA を駆動する構成は [20b_mcore_cdma](../20b_mcore_cdma/README.md) を参照してください。
