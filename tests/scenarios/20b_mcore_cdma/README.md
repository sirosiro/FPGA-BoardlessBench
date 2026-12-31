# 20b_mcore_cdma: マイコンが主導する「リアルタイムDMA」

Stage 4（マルチコア & RTOS）の総仕上げです！

Linuxのような大きなOSは、画面描画やネットワーク処理で忙しく、ミリ秒以下の正確なタイミングでDMA転送を開始することが難しい場合があります。
そこで、**「リアルタイムマイコン（Mコア）が直接FPGAのDMAコントローラを操作してデータを転送する」** という高度な協調設計を行います。

![FPGA-BoardlessBench (F-BB) M-Core AXI CDMA Dashboard](assets/dashboard.gif)

---

## このシナリオのゴール
**「Aコア（Linux）のCPU負荷を一切かけず、Mコア（マイコン）から直接AXI CDMAを叩いて高速データ転送を完了させる」**

---

## 直感イメージ：CPUとFPGAのやり取り
`run.sh` が `remoteproc0` 経由でマイコン（Mコア）ファームウェアを起動し、バッチ実行時は `./mcore_cdma.elf --batch` を直接実行します（対話モード時は `main.c` が GPIO `0x40001000` を初期化して待機します）。Mコア側が AXI CDMA レジスタと共有メモリを直接操作して転送検証を行います。

```mermaid
flowchart LR
    subgraph A_Core ["Aコア (Linux) / run.sh"]
        Host["run.sh が remoteproc0 で\nMコアFWを起動・制御\n(対話時は main.c が GPIO 初期化)"]
    end

    subgraph M_Core ["Mコア (mcore_cdma.c)"]
        Worker["① SA / DA 設定・4B境界チェック\n② C側 memcpy と CDMASR 更新\n③ 最後に CDMA_BTT_OFFSET 書き込み"]
    end

    subgraph Hardware ["FPGA / 共有メモリ"]
        CDMA["AXI CDMA レジスタ (0x40002000)"]
        SRC["転送元メモリ (0x40000000)"]
        DST["転送先メモリ (0x40003000)"]
    end

    Host -->|"remoteproc0 起動"| Worker
    Worker -->|"レジスタ読み書き"| CDMA
    Worker -->|"memcpy による同期転送"| SRC
    SRC --> DST
```

---

## 3つの基本ステップ（コードの読み方）

[mcore_cdma.c](mcore_cdma.c) で行っていることは、以下の3ステップです。

1. **MコアがCDMAレジスタと共有メモリ領域をマッピングする**（[mcore_cdma.c:L265-L268](mcore_cdma.c#L265-L268)）
   - `/dev/mem` 経由で AXI CDMA（`0x40002000`）、GPIO（`0x40001000`）、転送元バッファ（`0x40000000`）、転送先バッファ（`0x40003000`）を直接 `mmap` します。
2. **アライメント検査・同期転送・ステータス更新・BTT記録を行う**（`execute_mcore_cdma_transfer`, [mcore_cdma.c:L41-L80](mcore_cdma.c#L41-L80)）
   - `SA`（`0x18`）・`DA`（`0x20`）を設定し、32-bit（4バイト）アライメントを検査します。違反時は `CDMASR` に `CDMASR_DMADEC_ERR` を書き込んで即座にリターンし、`CDMA_BTT_OFFSET` への書き込みやコピーはスキップします（[L48-L51](mcore_cdma.c#L48-L51)）。
   - アライメント正常時はキャッシュメンテナンス（`__builtin___clear_cache`）を挟みつつ、C コード側で `memcpy(dst_buf, src_buf, ...)` を実行して `CDMASR`（`CDMASR_IDLE` またはオーバーラン時の `CDMASR_IDLE | CDMASR_OVERRUN_ERR`）を直接更新し（[L61-L69](mcore_cdma.c#L61-L69)）、その後に `cdma[CDMA_BTT_OFFSET / 4] = btt;`（`0x28`）を書き込みます（[L79](mcore_cdma.c#L79)）。
   - ※ 本シナリオでは BTT 書き込みをフックしてデータコピーを行うハードウェア／C-Shim 機構はなく、また Mコアから Aコアへの完了通知機構も実装していません。
3. **4パターンのDMAテストを実行し、シリアルコンソールへ結果を出力する**（[mcore_cdma.c:L83-L225](mcore_cdma.c#L83-L225), [L279-L321](mcore_cdma.c#L279-L321)）
   - バッチ実行時は [run.sh](run.sh#L10-L31) が `remoteproc0` を起動した後、`test_bin`（`main.c`）を介さずに `./mcore_cdma.elf --batch` を直接実行し、Normal / Alignment Error / Underrun / Overrun の4テストを検証します。対話モード（`VFPGA_INTERACTIVE=1`）時は `main.c` が GPIO を設定して待機し、Mコア側が GPIO ピン B0〜B3 の変化に応じて各テストを実行します。

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。

```bash
./run.sh
```

**期待される出力例：**
```text
[run.sh] Deploying M-Core CDMA firmware to /lib/firmware/...
[run.sh] Starting M-Core CDMA firmware via RemoteProc...
[run.sh] Executing M-Core CDMA Firmware Batch Regression Test...
======================================================================
 F-BB Scenario 20b: AMP M-Core Zynq AXI CDMA Test (Batch Mode)
======================================================================

----------------------------------------------------------------------
[M-CORE REPORT] Test 1: Normal AXI CDMA Memory Transfer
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

...（Test 2: Alignment Error Check / Test 3: Underrun / Test 4: Overrun が続く）...

>>> ALL SCENARIO 20b M-CORE DMA TESTS PASSED SUCCESSFULLY! <<<
```

---

## 2. ちょこっと改造チャレンジ！

- **実験:** [mcore_cdma.c](mcore_cdma.c) の転送サイズ設定と検査範囲を確認してみましょう。
  - `test_normal_transfer()`（[L84-L100](mcore_cdma.c#L84-L100)）ではバッファ上限 `alloc_size` が `1024` に固定され（[L89](mcore_cdma.c#L89)）、検証ループも 256 ワード（1024 バイト）分を比較しています（[L95-L100](mcore_cdma.c#L95-L100)）。
  - そのため、`btt` 引数（L89 の `1024`）だけを変更すると、1024 バイト超過時は `CDMASR_OVERRUN_ERR` が発生して 1024 バイトで切り詰められ、1024 バイト未満では未コピー領域が `0x0` のまま残り検証が FAIL になります。
  - 別の正常転送サイズ（`mmap` 上限の 4096 バイト以下）を試す場合は、`btt`・`alloc_size`・初期化／比較ループのワード数（256）を合わせて変更し、再ビルドして `./run.sh` を実行してください（アンダーランとオーバーランの挙動自体は、実装済みの Test 3 / Test 4 で確認できます）。

---

## 次のステップへ
これで **Stage 4: ヘテロジニアスマルチコア & RTOS（AMP: remoteproc・FreeRTOS・ThreadX・OpenAMP・MコアDMA）** は完了です！

- **次のステージ [16_amp_mcore_Rust_baremetal](../16_amp_mcore_Rust_baremetal/README.md)**:  
  最終ステージ **Stage 5: モダン組み込み & 発展技術** に進みます。C言語に代わる次世代の安全なプログラミング言語**「組み込みRust」**の世界へ飛び込みましょう！

---

## さらに詳しく知りたい方へ
Mコア主導DMAの割り込み制御やアライメントエラー判定の詳細は、**[ADVANCED.md](ADVANCED.md)** を参照してください。
