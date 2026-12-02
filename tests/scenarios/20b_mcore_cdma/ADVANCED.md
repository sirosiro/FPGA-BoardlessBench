# Scenario 20b: AMP M-Core AXI CDMA オフロード - 詳細設計 & アーキテクチャ解説

本ドキュメントは、Mコア（リアルタイムプロセッサ）主導の AXI CDMA 直接制御、Aコア Linux との連携、およびアライメント/境界エラー検知機構の詳細仕様書です。

---

## 1. Mコア CDMA オフロードアーキテクチャ

```mermaid
flowchart TD
    subgraph A_Core["A-Core (Linux) / Runner"]
        Runner["run.sh (remoteproc0 ライフサイクル管理 & バッチ起動)"]
        Host["main.c (対話モード時の GPIO 0x40001000 初期化・待機)"]
    end

    subgraph M_Core["M-Core (Real-time Firmware)"]
        FW["mcore_cdma.c (SA/DA設定・アライメント検査・memcpy・BTT記録)"]
    end

    subgraph Hardware["FPGA / Shared Memory"]
        CDMA["AXI CDMA Registers (0x40002000)"]
        SRC["Source Memory (0x40000000)"]
        DST["Destination Memory (0x40003000)"]
    end

    Runner -->|"remoteproc0 start / --batch 実行"| FW
    Runner -.->|"対話モード (VFPGA_INTERACTIVE=1)"| Host
    FW -->|"CDMASR/SA/DA/BTT 読み書き"| CDMA
    FW -->|"memcpy 同期コピー (L61-L69)"| SRC
    SRC --> DST
```

### 実装上の役割分担と処理フロー（コード準拠）
- **`run.sh` による `remoteproc0` 制御と起動** ([run.sh:L10-L31](run.sh#L10-L31)):
  - `mcore_cdma.elf` を `/lib/firmware/` へコピーし、`/sys/class/remoteproc/remoteproc0/{firmware,state}` を操作して Mコアの起動・停止を行います。
  - バッチモードでは `test_bin`（`main.c`）を実行せず、`./mcore_cdma.elf --batch` を直接実行します（[run.sh:L26](run.sh#L26)）。
- **`main.c` の実際の処理** ([main.c:L19-L61](main.c#L19-L61)):
  - `remoteproc` へのアクセスは行わず、`GPIO_BASE_ADDR`（`0x40001000`）を `mmap` して `gpio[1] = 0xFFFFFFFF`（全ピン入力設定）を書き込んだ後、バッチモードでは即終了、対話モード（`VFPGA_INTERACTIVE=1`）ではループ待機します。
- **`mcore_cdma.c` (`execute_mcore_cdma_transfer()`) の転送実装** ([mcore_cdma.c:L41-L80](mcore_cdma.c#L41-L80)):
  - `CDMASR` を `CDMASR_IDLE` にリセットし、`SA`・`DA` を設定した上で 4 バイト境界のアライメントを検査します（[L43-L51](mcore_cdma.c#L43-L51)）。不正アライメント時は `CDMASR_DMADEC_ERR` をセットして即座にリターンし、`memcpy` および `CDMA_BTT_OFFSET` 書き込みは実行しません。
  - 正常時はキャッシュメンテナンス（`__builtin___clear_cache`）を前後に行いながら C コード側で `memcpy(dst_buf, src_buf, ...)` を実行し、`CDMASR` を直接更新（`btt > alloc_size` の場合は `alloc_size` で切り詰めて `CDMASR_IDLE | CDMASR_OVERRUN_ERR` をセット）します（[L58-L76](mcore_cdma.c#L58-L76)）。
  - 最後に `cdma[CDMA_BTT_OFFSET / 4] = btt;` を書き込みます（[L79](mcore_cdma.c#L79)）。なお、本シナリオには BTT 書き込みをフックするハードウェア／C-Shim 側の自動転送機構や、Mコアから Aコアへの転送完了通知機構は実装されていません。

---

## 2. 特徴と利点

- **Linux CPU負荷ゼロ**: DMA のセットアップ・転送待ちをすべて M コアが担うため、Linux（Aコア）は UI やネットワーク処理に専念可能。
- **ミリ秒以下の超低遅延起動**: Linux のスケジューラやコンテキストスイッチを挟まず、ハードウェア割り込みに応答して即座に DMA をキック可能。

---

## 3. ヘテロジニアス・マルチコアにおけるメモリコヒーレンシとバリア

Mコア（ベアメタル/RTOS）が DMA 転送を行い、Aコア（Linux）がその結果を参照するようなマルチプロセッサ・ヘテロジニアス環境では、**コア間のキャッシュコヒーレンシとメモリバリア** が極めて重要な設計課題となります。

### 3.1. 実機 SoC におけるマルチコア競合モデル
- **非コヒーレント共有メモリ**:
  多くの SoC では、Aコア（Cortex-A）の L1/L2 キャッシュと Mコア（Cortex-M）の TCM/キャッシュ、および AXI CDMA バスマスタの間でハードウェア・キャッシュコヒーレンシが効いていません。
- **F-BB と実機のギャップ**:
  F-BB 上ではホスト PC の同一アドレス空間（POSIX shm）を直接参照するため、キャッシュ不整合は発生しません。しかし、実機では以下のシーケンスを怠ると破綻します：
  1. **Aコア**: Mコアへ DMA 要求を出す前に、共有バッファの **Clean（メモリへの書き戻し）** を実行。
  2. **Mコア**: DMA 転送キック前に `__DMB()`（Data Memory Barrier）を実行。
  3. **Mコア**: DMA 完了後、Aコアへ割込通知を送る前に `__DSB()`（Data Synchronization Barrier）を実行。
  4. **Aコア**: Mコアからの完了通知を受信後、共有バッファの **Invalidate（キャッシュ破棄）** を実行してからデータを読む。

> [!IMPORTANT]
> `mcore_cdma.c` では `__builtin___clear_cache()` を使用して透過性を維持していますが、実機 Cortex-M / Cortex-R 開発へ移行する際は、CMSIS 提供の `SCB_CleanDCache()` / `SCB_InvalidateDCache()` および `__DMB()` の適用を忘れないよう設計してください。
