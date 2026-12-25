# 20c_axi_dma_stream: AXI DMA Simple-Mode + AXI4-Stream RTL 画像フィルタ

Zynq 実務で最も一般的な DMA 構成である **「PL 上の AXI DMA IP（PG021 Simple-Mode）と AXI4-Stream 自作回路の接続」** をボードレスで検証するシナリオです。

CPU（FW）が `MM2S` / `S2MM` レジスタを設定して起動すると、Verilator 上の Verilog RTL（[vfpga_top.v](vfpga_top.v)）が 64×64 画像をピクセル単位で処理し、結果を転送先メモリ（`dst_mem`）へ書き戻します。あわせて、元の画像（左）と RTL フィルタ処理後の画像（右）を並べた Before/After プレビューをダッシュボードの **HDMI Output** ペインへ出力します。

> [!NOTE]
> **検証範囲（Level 1 と Level 2 の区別）**  
> 本シナリオでは、**AXI4-Stream フィルタ回路と `tvalid`/`tready`/`tlast` ハンドシェイク（周期的バックプレッシャーを含む）は Verilator 上の Verilog RTL** で実行しています。一方で、**PG021 AXI DMA レジスタ制御（`MM2S_*` / `S2MM_*`）は C++ 機能モデル**（`process_simple_axi_dma_stream()`）です。Scatter-Gather（SG）モード、AXI4-MM バースト、PS 側キャッシュコヒーレンシ（HP/ACP ポート差）は対象外です。

---

## データフロー

```mermaid
flowchart LR
    subgraph MEM ["共有メモリ"]
        SRC["src_mem\n(0x40000000)\n64x64 XRGB32"]
        DST["dst_mem\n(0x40010000)\n64x64 XRGB32"]
    end

    subgraph DMA ["PG021 AXI DMA\n(C++ 機能モデル)"]
        MM2S["MM2S Channel\n(0x00..0x28)"]
        S2MM["S2MM Channel\n(0x30..0x58)"]
    end

    subgraph RTL ["vfpga_top.v (Verilator RTL)"]
        FILT["RGB Filter & Warp IP\n(RGB / 回転 / 歪み / 台形 /\nシャープネス / モザイク)"]
        BP["周期的バックプレッシャー\n(4サイクル中1サイクル停止)"]
    end

    SRC --> MM2S
    MM2S -->|"s_axis_*"| FILT
    BP -.->|"s_axis_tready"| FILT
    FILT -->|"m_axis_*"| S2MM
    S2MM --> DST
```

---

## 検証項目（Test 1〜6）

| テスト | 内容 | 検証ポイント |
| :--- | :--- | :--- |
| **Test 1** | 64×64 画像ラウンドトリップ + HDMI 出力 | FW の `memcpy` なしで 4,096 ピクセル全一致検証、`/tmp/hdmi_output.bmp` に Before/After 並列画像を出力 |
| **Test 2** | 完了割り込み（`/dev/uio0`）+ W1C クリア | `IOC_IrqEn` 設定 → `poll()` / `read()` で IRQ 受信 → `MM2S_DMASR` / `S2MM_DMASR` の W1C クリア |
| **Test 3** | バックプレッシャー耐性と境界保持 | 4 サイクルに 1 サイクル `s_axis_tready=0` が発生する条件で欠損・重複ゼロ、後続センチネル語が未破壊であることを確認 |
| **Test 4** | エラー検知 | 未マップ `MM2S_SA` による `DMADecErr`（bit 6）、非アライメント `S2MM_DA` による `DMAIntErr`（bit 4）を検証 |
| **Test 5** | 幾何変換 RTL（回転・歪み補正・台形補正） | 2 フェーズ BRAM バッファ経由で `rot=+25°`, `distort=+48`, `keystone=+40` を実行し、全 4,096 ピクセルが固定小数点リファレンスと完全一致することを検証 |
| **Test 6** | シャープネス & モザイク RTL | 4 近傍ラプラシアン強調（`sharpness=+32`）と `4×4` ブロック量子化（`mosaic=2`）を全 4,096 ピクセル完全一致検証 |

---

## 実行方法

### 1. バッチ回帰テスト
```bash
./tests/scenarios/20c_axi_dma_stream/run.sh
# または
python3 tests/regression_test.py 20c_axi_dma_stream
```

### 2. Web ダッシュボード（対話モード + HDMI Before/After + MCP3208 リアルタイム画像調整）
```bash
./start_lab.sh tests/scenarios/20c_axi_dma_stream/
```
起動時に Test 1（デフォルト `R+64 / G+24 / B+8`）が自動実行され、ブラウザ（`http://localhost:8080`）の **HDMI Output (Before / After)** ペインに、元画像（左）と RTL フィルタ処理後の画像（右）が並んで表示されます。

- **MCP3208 パネル（リアルタイム画像調整）**:
  - `CH0` / `CH1` / `CH2`: **R / G / B 輝度オフセット**（`OFFSET_R / G / B`、`0〜255`）
  - `CH3`: **回転**（`ROT_DEG`、`-180°〜+180°`、中央 `1.65 V = 0°`）
  - `CH4`: **レンズ歪み補正**（`DISTORT_K1`、`-128〜+127`、中央 `1.65 V = 0`）
  - `CH5`: **台形補正**（`KEYSTONE`、`-128〜+127`、中央 `1.65 V = 0`）
  - `CH6`: **シャープネス / ぼかし**（`SHARPNESS`、`-16〜+48`、中央 `1.65 V = 0`）
  - `CH7`: **モザイク**（`MOSAIC`、`0=OFF 〜 4=16×16` ブロック）
  - いずれかのスライダーを動かすと `main.c` が `/dev/spidev0.1` から値を読み取り、`rgb_filter0` レジスタ更新 → AXI DMA 再転送 → Verilator RTL 演算 → **HDMI Output (Before / After)** をリアルタイムに更新します。
- **GPIO / Pin Array（`gpio0`）**:
  - スイッチを **OFF → ON（青色）** に切り替えた瞬間（立ち上がりエッジ）に対応するテストが 1 回実行され、結果が **UART: uart0** ペインに出力されます（`B6`〜`B15` は未使用）。
  - 同じテストを再実行したい場合は、一度 **OFF に戻してから再度 ON** にしてください。
  - **Test 5 / 6 実行後**は内部パラメータが元の設定へ戻るため、HDMI 表示をスライダー設定に戻したい場合は `B0` を ON にするか、スライダーを少し動かしてください。

  | スイッチ | 実行されるテスト | 内容 |
  | :--- | :--- | :--- |
  | **`B0`** | **Test 1** | 現在の `rgb_filter0` 設定で 64×64 画像を再転送・全 4,096 画素検証・HDMI 更新 |
  | **`B1`** | **Test 2** | `/dev/uio0` 完了割り込み（IRQ）受信＋W1C クリア |
  | **`B2`** | **Test 3** | バックプレッシャー（4 サイクル中 1 サイクル停止）耐性＋境界保持（256 語） |
  | **`B3`** | **Test 4** | エラー検知（`DMADecErr` bit 6 / `DMAIntErr` bit 4） |
  | **`B4`** | **Test 5** | 幾何変換 RTL（回転 `+25°` / 歪み `+48` / 台形 `+40`）検証＋HDMI 更新 |
  | **`B5`** | **Test 6** | シャープネス（`+32`）＋モザイク（`4×4`）検証＋HDMI 更新 |

### 3. GUI スモーク検証（Playwright）
```bash
python3 tests/ui_smoke/check_dashboard.py --scenario tests/scenarios/20c_axi_dma_stream --strict
```
