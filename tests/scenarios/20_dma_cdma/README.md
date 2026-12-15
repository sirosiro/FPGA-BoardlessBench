# 20_dma_cdma: CPUを使わずに大量コピーする「DMA転送」

画像データやネットワークパケットなど、メガバイト単位の大きなデータをCPUが1バイトずつ `for` ループでコピーしていると、CPUがそれだけで手一杯になって他の処理が止まってしまいます。

そこで登場するのが **「DMA（Direct Memory Access: 直接メモリアクセス）」** です。
CPUが「ここからここまでコピーしておいて！」と専用のハードウェア（DMAコントローラ）に頼むだけで、CPUは別の仕事をしている間にハードウェアが超高速でメモリ間コピーを完了してくれます。

このシナリオでは、Zynq等のSoCで標準的に使われる **「Xilinx AXI CDMA」** の制御を体験します。

![FPGA-BoardlessBench (F-BB) AroundView Dashboard](assets/dashboard.gif)

---

## このシナリオのゴール
**「AXI CDMAレジスタに転送元・転送先・サイズを設定し、CPU負荷ゼロでメモリ間高速転送を実行する」**

---

## 直感イメージ：CPUとFPGAのやり取り
CPUは指示書（レジスタ設定）を書くだけ。実際の重労働（データの運搬）はDMAハードウェアが代行します。

```mermaid
flowchart LR
    subgraph CPU ["CPU (C言語: main.c)"]
        Order["指示を出す\n① 転送元: 0x40000000\n② 転送先: 0x40003000\n③ サイズ: 1024バイト\n④ スタート！"]
    end

    subgraph DMA ["AXI CDMA ハードウェア"]
        Engine["DMA転送エンジン\n(超高速でデータを吸い上げて吐き出す)"]
    end

    subgraph Memory ["メモリ空間"]
        SRC["転送元バッファ (SRC)"]
        DST["転送先バッファ (DST)"]
    end

    CPU -->|"指示書を書く"| DMA
    DMA -->|"超高速コピー"| SRC
    SRC -->|"一瞬で完了！"| DST
```

---

## 3つの基本ステップ（コードの読み方）

[main.c](main.c) の Test 1〜4 では `execute_cdma_transfer()`（[50-89行目](main.c#L50-L89)）で実機 AXI CDMA のレジスタ設定モデルに沿ってアライメント検証・`memcpy`・`CDMASR` 更新・`CDMA_BTT_OFFSET` 書込みを同期検証しており、さらに **Test 5 (`test_hw_cdma_auto_transfer_and_irq()`, [238-293行目](main.c#L238-L293)) では FW 側の `memcpy` を一切使わず、`BTT = 512` 書込みトリガーで Verilator シミュレータ（`sim_main.cpp`）側の Simple-mode ハードウェア自動 DMA 転送と `/dev/uio0` 完了 IRQ（`poll()` / `read()`）・`CDMASR` bit 12 W1C クリアを検証**しています。

Test 1〜4（`execute_cdma_transfer()`）の基本ステップ：

1. **転送パラメータ設定とアライメント検査 (`CDMASR`, `SA`, `DA`)**
   - `cdma[CDMA_SR_OFFSET / 4] = CDMASR_IDLE;`、`cdma[CDMA_SA_OFFSET / 4] = sa;`（`0x40000000`）、`cdma[CDMA_DA_OFFSET / 4] = da;`（`0x40003000`）を設定します（[52-54行目](main.c#L52-L54)）。
   - `sa` または `da` が 4 バイト境界にない場合は `cdma[CDMA_SR_OFFSET / 4] = CDMASR_DMADEC_ERR;` をセットし、`CDMA_BTT_OFFSET` を書き込まずにリターンします（[57-60行目](main.c#L57-L60)）。
2. **キャッシュ保守・データコピーと `CDMASR` 更新**
   - `flush_dcache_range()` 実行後、`btt > alloc_size` の場合は `alloc_size` バイトで切り捨てコピーして `CDMASR_IDLE | CDMASR_OVERRUN_ERR` をセットし、それ以外は `btt` バイトを `memcpy(dst_buf, src_buf, ...)` でコピーして `CDMASR_IDLE` をセットします（[67-78行目](main.c#L67-L78)）。続いて `invalidate_dcache_range()` を実行します（[85行目](main.c#L85)）。
3. **転送バイト数 (`BTT`) の記録と結果検証**
   - 最後に `cdma[CDMA_BTT_OFFSET / 4] = btt;`（[88行目](main.c#L88)）を書き込んでレジスタ状態を更新し、各テスト関数で `CDMASR` と転送先バッファの内容を検証します。

Test 5（`test_hw_cdma_auto_transfer_and_irq()`）では `/dev/uio0` を開いて IRQ をアンマスク後、`CDMACR` bit 12 (`IOC_IrqEn`)・`SA`・`DA`・`BTT = 512` を書き込み、`poll()` と `read()` で完了割り込みを受信してから転送結果と `CDMASR` bit 12 の W1C クリアを検証します（[238-293行目](main.c#L238-L293)）。

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。

```bash
./run.sh
```

**期待される出力例（バッチ回帰モード `./test_bin --batch`）：**
```text
======================================================================
 F-BB Scenario 20: Zynq AXI CDMA Emulation Test (Batch Regression Mode)
======================================================================

----------------------------------------------------------------------
[REPORT] Test 1: Normal AXI CDMA Memory Transfer
----------------------------------------------------------------------
  Result:        [PASS]
  Registers:
    CDMACR:      0x00000000
    CDMASR:      0x00000002 (Idle)
    SA:          0x40000000
    DA:          0x40003000
    BTT:         0x00000400 (1024 bytes)
  Memory Map Inspection:
    SRC[0..3]:   0xDEADBEEF 0xDEADBEF0 0xDEADBEF1 0xDEADBEF2
    DST[0..3]:   0xDEADBEEF 0xDEADBEF0 0xDEADBEF1 0xDEADBEF2 (Data Matched)
----------------------------------------------------------------------

[REPORT] Test 2: Alignment Error Test (Unaligned SA 0x40000003) -> [PASS] (CDMASR: 0x00000040)
[REPORT] Test 3: Buffer Underrun Test (256 B requested in 1024 B buffer) -> [PASS] (CDMASR: 0x00000002)
[REPORT] Test 4: Buffer Overrun Test (2048 B requested for 1024 B buffer) -> [PASS] (CDMASR: 0x00000022)
----------------------------------------------------------------------
[REPORT] Test 5: Hardware Auto-DMA (BTT Trigger + Completion IRQ)
----------------------------------------------------------------------
  Result:        [PASS]
  IRQ Count:     1, SR(before W1C)=0x00001002, SR(after W1C)=0x00000002
----------------------------------------------------------------------

>>> ALL SCENARIO 20 DMA TESTS PASSED SUCCESSFULLY! <<<
```

> **Webダッシュボードで対話モード（GPIOトリガー）を使ってみよう！**  
> `./start_lab.sh tests/scenarios/20_dma_cdma/` を実行すると [run.sh](run.sh#L5-L6) により `VFPGA_INTERACTIVE=1` で起動し、ブラウザ（http://localhost:8080）の **UART: serial** パネルへメニューが表示され、**GPIO / Pin Array**（`gpio0`）の Pin 0〜3 を HIGH に切り替えることで Test 1〜4 を個別にトリガーできます（[main.c](main.c#L91-L103), [L360-L383](main.c#L360-L383)）：
> - **Pin 0 (HIGH)**: Test 1 - 正常メモリ間転送 (`test_normal_transfer`)
> - **Pin 1 (HIGH)**: Test 2 - アライメントエラー (`test_alignment_error`: `DMADecErr`)
> - **Pin 2 (HIGH)**: Test 3 - バッファアンダーラン (`test_underrun_stale_data`: 古いデータの残存確認)
> - **Pin 3 (HIGH)**: Test 4 - バッファオーバーラン (`test_overrun_truncation`: 1024B 切り捨て & `OVERRUN_ERR`)

---

## 2. ちょこっと改造チャレンジ！

理解を深めるために、`test_normal_transfer()`（[main.c](main.c#L106-L138)）の転送バイト数 `btt` を変えて挙動の違いを確認してみましょう。現在の `test_normal_transfer()` では `alloc_size` と `memcmp` の比較長が `1024` バイトに固定されています（[112行目](main.c#L112), [120行目](main.c#L120)）。

- **実験1（オーバーラン検知の確認）:** [main.c](main.c#L112) の第4引数 `btt` のみを `1024` から `2048` に変更して `./run.sh` を実行すると、`btt > alloc_size` となり `CDMASR_OVERRUN_ERR`（Bit 5）がセットされて 1024 バイトで切り捨てコピーされます（[70-73行目](main.c#L70-L73)）。
- **実験2（部分コピー時の不一致確認）:** 同じく `btt` のみを `512` に変更して実行すると、後半の `dst_mem[128..255]` が `0x0` のまま残るため、[120行目](main.c#L120) の 1024 バイト `memcmp` が不一致となり `[FAIL]` になることを確認できます（512 バイト転送として PASS させるには `memcmp` の比較長も `512` に合わせます）。

---

## 次のステップへ
これで「DMAによる超高速データ転送」の基本が身につきました！

- **次のシナリオ [21_can_socketcan_ecu](../21_can_socketcan_ecu/README.md)**:  
  Stage 3の締めくくりとして、自動車や産業ロボットの命綱である**「車載CAN通信 & OBD-II診断」**に進みましょう。

---

## さらに詳しく知りたい方へ
アライメントエラー (`DMADecErr`) やバッファオーバーラン検知ロジックの詳細は、**[ADVANCED.md](ADVANCED.md)** を参照してください。
