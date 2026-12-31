# 20d_udmabuf_dma_stream: Linux `u-dma-buf` + 軽量キャッシュ同期検証シナリオ

## 概要
本シナリオは、実機 Zynq Linux 環境で広く使われる **`ikwzm/u-dma-buf`**（`/dev/udmabuf*` + `/sys/class/u-dma-buf/<name>/*`）と PG021 AXI DMA（Simple-Mode + AXI4-Stream RTL）の連携、および **軽量なキャッシュ同期漏れ検証（`sync_for_device` / `sync_for_cpu`）** を検証する最小ベースラインシナリオです。

FW（[main.c](./main.c)）にはシミュレータ固有の条件分岐（`#ifdef SIMULATION`）を一切含めず、実機 Linux と同じ手順で動作します。

## アドレスマップ（[config.dts](./config.dts)）
| ノード | 互換性 (`compatible`) | 物理アドレス | サイズ | デバイスパス |
| :--- | :--- | :--- | :--- | :--- |
| `udmabuf0` | `ikwzm,u-dma-buf` | `0x40000000` | `0x4000` (16 KiB) | `/dev/udmabuf0` |
| `gpio0` | `xlnx,xps-gpio-1.00.a` | `0x40004000` | `0x1000` | `/dev/uio2` |
| `axi_dma0` | `xlnx,axi-dma-1.00.a` | `0x40005000` | `0x1000` | `/dev/uio0` |
| `uart0` | `xlnx,xps-uart-1.00.a` | `0x40006000` | `0x1000` | `/dev/ttyPS0` |
| `xor_ctrl0` | `generic-uio` | `0x40007000` | `0x1000` | `/dev/uio1` |
| `udmabuf1` | `ikwzm,u-dma-buf` | `0x40010000` | `0x4000` (16 KiB) | `/dev/udmabuf1` |
| `udmabuf2` | `ikwzm,u-dma-buf` (`dma-coherent`) | `0x40020000` | `0x4000` (16 KiB) | `/dev/udmabuf2` |

## 検証項目（全 15 テスト）
### 正常系・エラーインジェクション検知
1. **Test 1**: `/sys/class/u-dma-buf/udmabuf{0,1}/{phys_addr,size}` の動的検出、`access()`、範囲外 `mmap`（`size + 4096`）の `MAP_FAILED` 拒否。
2. **Test 2**: 正常手順（`sync_for_device` [`DMA_TO_DEVICE`] → AXI DMA + AXI4-Stream XOR RTL → `sync_for_cpu` [`DMA_FROM_DEVICE`]）で全 256 ワードのビット完全一致および違反 `0` 件を確認。
3. **Test 3**: `sync_for_device` 呼び忘れ時の `UDMABUF_CACHE_VIOLATION`（`missing_sync_for_device`）検知。
4. **Test 4**: `sync_direction` 取り違え時の `wrong_direction` 検知（`DMA_READ` / `CPU_SYNC` 両方向）。
5. **Test 5**: 転送サイズに満たない部分同期時の `range_not_covered` 検知（両方向）。
6. **Test 6**: `sync_offset + sync_size > size` の範囲超過時の `sync_range_overflow` 検知（両方向）。
7. **Test 7b**: `sync_for_cpu` を呼ばずに次の DMA 書き込みで上書きした際の `op=DMA_WRITE` / `missing_sync_for_cpu` 検知。
8. **Test 7**: DMA 書き込み後に `sync_for_cpu` を呼ばず `munmap()` した際の `op=CPU_UNMAP` / `missing_sync_for_cpu` 検知。
9. **Test 8**: `O_RDWR | O_SYNC`（コヒーレント／非キャッシュオープン）時に `sync_for_*` 省略で誤検知 `0` 件かつビット完全一致となることを確認。

### 誤検知（False Positive）ゼロ検証
10. **Test 9**: `mmap()` 直後に `close(fd)` する標準的な Linux イディオムで誤検知 `0` 件を確認。
11. **Test 10**: `DMA_BIDIRECTIONAL (0)` 指定での往復同期で誤検知 `0` 件を確認。
12. **Test 11**: 先頭以外のサブレンジ同期（`offset = 0x1000`, `len = 1024`）で誤検知 `0` 件を確認。
13. **Test 12**: 正常な `sync_for_device → DMA → sync_for_cpu` を 3 往復連続実行し、前サイクルの状態残留による誤検知が `0` 件であることを確認。
14. **Test 13**: DMA 書き込み対象外の送信側（`udmabuf0`）および同期済み受信側（`udmabuf1`）の `munmap()` で誤検知 `0` 件を確認。
15. **Test 14**: DTS に `dma-coherent;` を付与した `udmabuf2` で `sync_for_*` 省略時に誤検知 `0` 件かつビット完全一致となることを確認。

*(※ 設計上の注意: 現在の `udmabuf_on_dma_read()` は DMA 読出しごとに `sync_for_device` フラグを消費します。静止画のように CPU 未変更の同一 `u-dma-buf` を複数回連続で DMA 読出しする応用では、毎回 `sync_for_device` を呼ぶか、`O_SYNC` / `dma-coherent` / `FBB_UDMABUF_CACHE_CHECK=0` を指定してください。)*

## 実行方法
### 自動回帰テスト（バッチモード）
```bash
./tests/scenarios/20d_udmabuf_dma_stream/run.sh
```
### 対話型ラボモード（`Transaction Logger` でライブ確認）
```bash
fbb lab 20d
```
`FBB_INTERACTIVE=1`（後方互換: `VFPGA_INTERACTIVE=1`）時は自動終了せず待機します。**`GPIO / Pin Array` の `B0〜B7` トグル** または **UART コンソール（`1〜8`, `h`, `q`）** から以下を実行し、`Transaction Logger` の **`CACHE VIOLATION`** バッジをリアルタイム確認できます。
- `B0` / `1`: 正常同期（違反 0 件）
- `B1` / `2`: `missing_sync_for_device` 注入
- `B2` / `3`: `wrong_direction` 注入（両方向）
- `B3` / `4`: `range_not_covered` 注入（部分同期）
- `B4` / `5`: `sync_range_overflow` 注入
- `B5` / `6`: `missing_sync_for_cpu` 注入（連続 DMA 上書き）
- `B6` / `7`: `dma-coherent`（`udmabuf2`）転送（違反 0 件）
- `B7` / `8`: 全 15 テスト（`Test 1〜14`）一括実行

キャッシュ同期検証を一時的に無効化したい場合は `FBB_UDMABUF_CACHE_CHECK=0` を指定して実行できます。

## 設計範囲と選定理由（最小版＋軽量版）
本実装は Linux `u-dma-buf` / `dma-buf` の**完全互換版ではなく、「最小版（静的 DTS 予約 + `phys_addr`/`size` + `open`/`mmap`）＋軽量なキャッシュ同期検証」**です。

### 対応範囲と非対応範囲
| 項目 | 対応状況 | 備考 |
| :--- | :---: | :--- |
| 静的 DTS 予約（`ikwzm,u-dma-buf`）と `/dev/udmabuf*` の `open` / `mmap` | 対応 | 境界外 `mmap` は `EINVAL` で拒否 |
| `/sys/class/u-dma-buf/<name>/` メタデータ（`phys_addr` / `size` 等） | 対応 | `O_SYNC` / `dma-coherent` 時の抑止にも対応 |
| `sync_for_device` / `sync_for_cpu` の呼び忘れ・方向誤り・範囲不整合検知 | 対応 | 状態追跡により `/tmp/fbb_protocol_violations.log` へ記録 |
| 二面バッファ（CPU/DRAM 分離）による古いデータ参照そのものの再現 | 非対応 | 単一 SHM 上で動作するためデータ値は最新が参照される |
| `udmabuf_mgr` 等による動的バッファ作成 | 非対応 | DTS で静的定義した領域のみ扱う |
| `dma-buf` fd の他サブシステム（V4L2 / DRM 等）共有 | 非対応 | カーネルサブシステム間のゼロコピー共有は対象外 |

### 完全互換版を見送った理由
- **保守コストと信頼性**: 本来 Linux カーネルが担う CMA アロケータ・`dma-buf` fd テーブル・参照カウント・各種 `ioctl` をユーザー空間の C-Shim（`LD_PRELOAD`）で再実装すると、`fork`/`exec` や複数プロセス間で複雑さと不具合リスクが急増するため。
- **費用対効果**: 実機 Zynq 開発で最も頻発するキャッシュ同期ミス（`sync_for_device` / `sync_for_cpu` の呼び忘れ・方向誤り・範囲不足／超過）は、二面コピーのメモリ・性能負荷なしでも状態追跡によって早期検知できるため。
- **ツール間の役割分担**: V4L2 / DRM / GStreamer を含む完全な `dma-buf` 共有スタックの検証が必要になった段階では、QEMU（実カーネル）や実機 Zynq を用いる方が合理的であり、F-BB は「軽量・高速・ボードレスな事前検証基盤」としての強みを優先するため。
