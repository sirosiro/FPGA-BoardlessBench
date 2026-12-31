# 23_amp_mcore_sfs: 依存ゼロ C89 スケジューラ（SFS）× ハードウェアタイマー割り込み

Zynq-7000 / ZynqMP などの実機 AMP（非対称マルチプロセッシング）開発において、A コア（Linux）の背後で動く M コア（Cortex-R5 / Cortex-M）は、必ずしも FreeRTOS や ThreadX のようなフル機能のプリエンプティブ RTOS を載せるわけではありません。安全規格対応や決定論的実行、メモリ節約の観点から「**単一スーパー・ループよりは構造化したいが、重い OS は不要**」という場面が多く存在します。

本シナリオは、標準 C ライブラリ非依存の C89 タスクスケジューラ **[simple-functions-scheduler (SFS)](https://github.com/sirosiro/simple-functions-scheduler)** を M コアで動作させ、**`pthread` を使わない実機透過な FPGA ハードウェアタイマー割り込み**と組み合わせて検証する実践テンプレートです。

---

## このシナリオのゴール
1. **SFS 全 5 コンポーネントの協調動作**: `SFS`（協調型スケジューラ）・`FRCC`（フリーランカウンタ）・`FIFO`（キュー）・`Matrix`（3 次元状態機械）・`Ring Buffer`（遷移ログ）を M コア上で統合実行する。
2. **純粋な HW/SW 境界分離**: FPGA RTL（`vfpga_timer@40000000`）はタイマー IP のみに限定し、A コア ↔ M コア間のコマンド／ステータス共有は OCM / AXI BRAM 相当の共有メモリ（`amp_shared_mem@40001000`）へ分離する。
3. **Time-Travel Debugging による動作観察**: UART 対話コンソールからの操作（`Pause → Burst 4x → Resume` 等）を、`Register State Tracer` で巻き戻しながら時系列検証する。

---

## 全体構成図（HW / SW 境界とデータフロー）

```mermaid
flowchart LR
    subgraph RTL ["FPGA Hardware IP: vfpga_timer@40000000 (vfpga_top.v)"]
        Timer["Programmable Timer\n(TIMER_CTRL / TIMER_PERIOD)"]
        IrqLine["TIMER_STATUS[0]\nmcore_irq_out"]
    end

    subgraph SHM ["AMP Shared Memory: amp_shared_mem@40001000 (OCM / AXI BRAM 相当)"]
        Mailbox["Mailbox (0x00-0x0C)\nCMD / STATUS / DATA_IN / DATA_OUT"]
        Telem["Telemetry (0x10-0x30)\nFRCC / HB / SM / FIFO / RingBuffer"]
    end

    subgraph MCore ["M-Core Firmware (mcore_sfs.c)"]
        ISR["Timer ISR\ngFreeRunCounter++\nREG_TIMER_INT_ACK = 1"]
        T1["Task 1: CMD_POLL (order=1)\nMailbox -> FIFO_push / Timer設定"]
        T2["Task 2: SM_WORKER (order=2)\nFIFO_pop -> Matrix状態確認 -> FRCC待機"]
        T3["Task 3: TELEM_HB (order=3)\nRingBuffer読出 + Heartbeat公開"]
        RB["Ring Buffer\n(SM_Log_Func_t -> rb_write)"]
    end

    subgraph ACore ["A-Core Linux (main.c)"]
        UART["UART Console (/dev/ttyUL0)\n対話メニュー"]
        UIO["UIO mmap (/dev/uio0, /dev/uio1)"]
    end

    Timer -->|"周期到達"| IrqLine
    IrqLine -->|"SIGUSR1 リレー"| ISR
    ISR -->|"MMIO W1C"| IrqLine
    ISR -.->|"FRCC更新"| T2
    ISR -.->|"FRCC更新"| T3
    T1 -->|"FIFO_push"| T2
    T2 -->|"状態遷移ログ"| RB
    RB -->|"1tick/件ドレイン"| T3
    T1 <--> Mailbox
    T2 <--> Mailbox
    T3 --> Telem
    UART <--> UIO
    UIO <--> Mailbox
    UIO -.-> Telem
```

---

## 1. 2 つの動かし方

### ① 自動回帰テストとして実行（CLI）
ビルド時に `simple-functions-scheduler`（最新 `master`）が自動クローンされ、以下の 5 項目を自動検証します。

```bash
# シナリオディレクトリ内から実行
cd tests/scenarios/23_amp_mcore_sfs
./run.sh

# またはリポジトリルートから実行
./tests/scenario_runner.sh tests/scenarios/23_amp_mcore_sfs/
```

**自動検証される 5 項目:**
1. M コア起動後、FPGA ハードウェアタイマー割り込み（`TIMER_HW_CNT >= 2`）が M コア ISR を駆動し、`STATUS & STATUS_RUNNING`・`FRCC_TICKS >= 2`・`HEARTBEAT_CNT >= 1` が進むこと
2. `CMD_SM_START` により Matrix が `IDLE -> ACTIVE` へ遷移し、Ring Buffer 経由で `RB_DRAINED_CNT >= 1` および `LAST_TRANSITION`（`0x00000001`）が記録・回収されること
3. `Pause`（`SUSPENDED`）中に 3 件連続 `CMD_ENQUEUE_DATA`（`10, 20, 30`）すると `FIFO_DEPTH == 3` で滞留し、`Resume` 後に `FIFO_PROCESSED == 3`・`FIFO_DEPTH == 0`・`DATA_OUT == 91`（`30 * 3 + 1`）へ消化されること
4. `MODE_DIAGNOSTIC` へ切り替え後、入力 `42` が `420`（`42 * 10`）として処理されること（`FIFO_PROCESSED == 4`）
5. `CMD_SM_STOP` で `STATE_IDLE` へ戻り（`RB_DRAINED_CNT >= 4`）、`CMD_SHUTDOWN` で `STATUS & STATUS_SHUTDOWN` がセットされ全タスクがクリーン終了すること

### ② Web ダッシュボードで対話操作＆Time-Travel 観察（Lab モード）

```bash
./bin/fbb lab tests/scenarios/23_amp_mcore_sfs/
```

ブラウザで `http://localhost:8080` を開くと、[fbb_layout.json](fbb_layout.json) で定義された **UART コンソール（`uartTerminal_vfpga_uart`）**・**Register Monitor（`registerMonitor`）**・**Register State Tracer（`registerTracer`）**・**DTS Visualizer & AI（`dtsVisualizer`）**・**Chaos & Fault Injection（`chaosEngine`）** の 5 ペインが表示されます。UART コンソールから以下の操作を行えます：

| キー | 分類 | 操作内容 |
| :---: | :--- | :--- |
| `1`〜`4` | Matrix 状態機械 | `Start` (`IDLE->ACTIVE`) / `Pause` (`->SUSPENDED`) / `Resume` (`->ACTIVE`) / `Stop` (`->IDLE`) |
| `5` | 動作モード | `MODE_NORMAL`（`val * 3 + 1`, HB 周期 3）⇔ `MODE_DIAGNOSTIC`（`val * 10`, HB 周期 1）切替 |
| `6` / `7` | FIFO 投入 | 単発パケット投入 / 4 連発バースト投入（`FIFO_DEPTH` 変化の観察向け） |
| `8` | タイマー周期 | `TIMER_PERIOD` 切替（`500` 高速 / `1500` 標準 / `3000` 低速） |
| `9` / `0` | 監視・終了 | テレメトリスナップショット表示 / M コアシャットダウン終了 |

---

## 2. Time-Travel Debugging 観察ガイド

Web ダッシュボードの `Register State Tracer` を使って、タイマー割り込みとスケジューラの振る舞いを時系列で観察するおすすめ手順です。

1. **Trace 対象の選択**: `Register Monitor` で **`vfpga_timer`（`TIMER_HW_CNT`）** と **`amp_shared_mem`（`FRCC_TICKS`, `SM_STATE`, `FIFO_DEPTH`, `DATA_OUT`, `LAST_TRANSITION`）** の Trace チェックを確認します（既定の `fbb_layout.json` では `TIMER_HW_CNT` / `FRCC_TICKS` は非表示のため、必要に応じて Trace を ON に切り替えてください。Lab 起動時は Tracer の 200ms サンプリングに合わせ `TIMER_PERIOD = 1500` へ自動調整されています）。
2. **Pause → Burst 4x → Resume を実行**:
   - UART で `1`（Start）→ `2`（Pause）→ `7`（Burst Enqueue 4x Packets）を入力します。
   - `SUSPENDED` 状態では `SM_WORKER` が FIFO を取り出さないため、`FIFO_DEPTH` が `4` まで積み上がります。
   - 続いて `3`（Resume）を入力すると、`TIMER_HW_CNT` / `FRCC_TICKS` の進みに合わせて `FIFO_DEPTH` が `4 -> 3 -> 2 -> 1 -> 0` と階段状に消化され、`DATA_OUT` が順次更新されます。
3. **Time-Travel で巻き戻し確認**:
   - Tracer の波形をクリックまたは左右キー（◄ / ►）で過去へ戻し、`SM_STATE` 変化直後の `LAST_TRANSITION` 更新（`(mode << 24) | (old << 16) | (event << 8) | new`）と、2 ティック待機（`FRCGapCheckStart(..., 2)`）後に結果が出力される因果関係を 1 サンプルずつ確認できます。

---

## 3. メモリマップ＆コマンド早見表

ハードウェアトポロジは [config.dts](config.dts)、仮想レジスタ契約は [config.gtr](config.gtr) に分離定義されています（対話コンソール用 UART として `vfpga_uart@40002000` / `compatible = "xlnx,xps-uartlite-1.00.a"` / `/dev/ttyUL0` / `port = <2000>` も定義）。

### `vfpga_timer@40000000`（`/dev/uio0` — FPGA RTL タイマー IP）

| オフセット | 物理アドレス | レジスタ名 | 属性 | 用途 |
| :--- | :--- | :--- | :---: | :--- |
| `0x00` | `0x40000000` | `TIMER_CTRL` | `RW` | Bit 0: `ENABLE`（初期値 `0`。M コアが ISR 登録後に `1` を設定） |
| `0x04` | `0x40000004` | `TIMER_PERIOD` | `RW` | 割り込み周期（RTL クロック数。自動テスト初期値 `500` / Lab モード `1500`） |
| `0x08` | `0x40000008` | `TIMER_STATUS` | `RO` | Bit 0: `IRQ_PENDING`（`mcore_irq_out` と直結） |
| `0x0C` | `0x4000000C` | `TIMER_INT_ACK` | `WO` | Bit 0 に `1` 書込で割り込みフラグ解除（Read は常に `0`） |
| `0x10` | `0x40000010` | `TIMER_HW_CNT` | `RO` | FPGA ハードウェア側での累計割り込み発行回数 |

### `amp_shared_mem@40001000`（`/dev/uio1` — AMP 共有メモリ）

| オフセット | 物理アドレス | レジスタ名 | 属性 | 用途 |
| :--- | :--- | :--- | :---: | :--- |
| `0x00` | `0x40001000` | `CMD` | `RW` | A コア → M コア コマンド指示（M コア受理後に `0` クリア） |
| `0x04` | `0x40001004` | `STATUS` | `RW` | M コア状態ビット（Bit 0: `READY`, Bit 1: `BUSY`, Bit 2: `RUNNING`, Bit 3: `SHUTDOWN`, Bit 4: `FIFO_OVERFLOW`） |
| `0x08` | `0x40001008` | `DATA_IN` | `RW` | A コア → M コア 入力データ（演算引数・タイマー周期設定値など） |
| `0x0C` | `0x4000100C` | `DATA_OUT` | `RW` | M コア → A コア 演算結果出力 |
| `0x10` | `0x40001010` | `FRCC_TICKS` | `RW` | `GetFreeRunCounter()` の現在値（`TIMER_HW_CNT` と照合可能） |
| `0x14` | `0x40001014` | `HEARTBEAT_CNT` | `RW` | `TELEM_HB` が `FRCGapCheck` 周期で更新するカウンタ |
| `0x18` | `0x40001018` | `SM_MODE` | `RW` | Matrix 状態機械の現在モード（`0: NORMAL`, `1: DIAGNOSTIC`） |
| `0x1C` | `0x4000101C` | `SM_STATE` | `RW` | Matrix 状態機械の現在状態（`0: IDLE`, `1: ACTIVE`, `2: SUSPENDED`） |
| `0x20` | `0x40001020` | `FIFO_DEPTH` | `RW` | 現在の `FIFO` 滞留件数（`FIFO_TYPE_LONG`、静的容量 `16`） |
| `0x24` | `0x40001024` | `FIFO_PROCESSED` | `RW` | `FIFO` 経由で処理完了した累計件数 |
| `0x28` | `0x40001028` | `LAST_TRANSITION` | `RW` | Ring Buffer（64 バイト静的バッファ、`overwrite_on_full = RB_TRUE`）から回収された最新遷移ログ |
| `0x2C` | `0x4000102C` | `RB_USED_BYTES` | `RW` | Ring Buffer の現在使用バイト数（`rb_get_used_space()`） |
| `0x30` | `0x40001030` | `RB_DRAINED_CNT` | `RW` | Ring Buffer から読み出し完了した遷移イベント累計数 |

> [!NOTE]
> **所有権と属性の設計根拠**: `vfpga_timer` は M コアが排他制御するハードウェア IP であり、A コアは `/dev/uio0` を読み取り監視のみ行います（タイマー周期変更も `amp_shared_mem` の `CMD_SET_TIMER_PERIOD` 経由で M コアへ依頼します）。プロトコル・アサーション有効化のため `vfpga_timer` の読み取り専用／書き込み専用レジスタには `RO` / `WO` 属性を付与し、共有 RAM 領域である `amp_shared_mem` は全フィールドを `RW` としています。

**`CMD` コマンドコード一覧:**

| コード | マクロ名 | 動作 |
| :---: | :--- | :--- |
| `0x01` | `CMD_SM_START` | Matrix へ `EVENT_START` を投入 |
| `0x02` | `CMD_SM_PAUSE` | Matrix へ `EVENT_PAUSE` を投入 |
| `0x03` | `CMD_SM_RESUME` | Matrix へ `EVENT_RESUME` を投入 |
| `0x04` | `CMD_SM_STOP` | Matrix へ `EVENT_STOP` を投入 |
| `0x05` | `CMD_SET_MODE` | `DATA_IN` の値（`0` / `1`）で `SM_setMode()` を切替 |
| `0xA1` | `CMD_ENQUEUE_DATA` | `DATA_IN` を `FIFO`（容量 16）へ投入（満杯時は `STATUS_FIFO_OVERFLOW` をセット） |
| `0xB1` | `CMD_SET_TIMER_PERIOD` | `DATA_IN` の値を M コア経由で `REG_TIMER_PERIOD` へ反映 |
| `0xFF` | `CMD_SHUTDOWN` | タイマー停止・全 SFS タスク終了（`STATUS_SHUTDOWN`） |

### Matrix 状態遷移表（2 次元マトリクス：`g_sm_table`）

[mcore_sfs.c](mcore_sfs.c) の 3 次元状態機械テーブル `g_sm_table[mode][state][event]` における状態遷移表（行：現在状態 × 列：受信イベント → 次状態）です。`MODE_NORMAL` と `MODE_DIAGNOSTIC` で共通の遷移規則を持ち、遷移発生時に `on_sm_transition()` が 4 バイト記録 `(mode, old_state, event, new_state)` を Ring Buffer（64 バイト静的バッファ、`overwrite_on_full = RB_TRUE`）へ書き込みます。

| 現在状態 ＼ イベント | `EVENT_START` (`0`) | `EVENT_STOP` (`1`) | `EVENT_PAUSE` (`2`) | `EVENT_RESUME` (`3`) | `SM_WORKER` の振る舞い |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **`STATE_IDLE` (`0`)** | **`ACTIVE` (`1`)** | `IDLE` (`0`) | `IDLE` (`0`) | `IDLE` (`0`) | 待機（FIFO を消費しない） |
| **`STATE_ACTIVE` (`1`)** | `ACTIVE` (`1`) | **`IDLE` (`0`)** | **`SUSPENDED` (`2`)** | `ACTIVE` (`1`) | FIFO から 1 件取得し 2 ティック待機後に `DATA_OUT` 更新 |
| **`STATE_SUSPENDED` (`2`)** | `SUSPENDED` (`2`) | **`IDLE` (`0`)** | `SUSPENDED` (`2`) | **`ACTIVE` (`1`)** | 一時停止（FIFO への積込は継続、演算処理は停止） |

**動作モード軸（`CMD_SET_MODE` / `0x05`）:**

| モード (`SM_MODE`) | `SM_WORKER` 演算式 | Heartbeat 更新周期 (`TELEM_HB`) |
| :--- | :--- | :--- |
| **`MODE_NORMAL` (`0`)** | `DATA_OUT = val * 3 + 1` | 3 ティックごと |
| **`MODE_DIAGNOSTIC` (`1`)** | `DATA_OUT = val * 10` | 1 ティックごと |

---

## 4. ちょこっと改造チャレンジ！

- **チャレンジ 1（処理待ち時間の変更）**: [mcore_sfs.c](mcore_sfs.c) の `FRCGapCheckStart(&g_work_frc, 2UL);` の `2UL` を `5UL` に変えて、Lab モードで Burst 4x 実行時の階段間隔がゆっくり変化する様子を Tracer で観察してみましょう。
- **チャレンジ 2（Matrix 遷移テーブル拡張）**: [mcore_sfs.c](mcore_sfs.c) の `g_sm_table` に遷移時アクション関数を設定し、状態遷移時のイベント処理を拡張してみてください。
- **チャレンジ 3（演算式・タイマー周期の変更）**: [mcore_sfs.c](mcore_sfs.c) の `task_sm_worker()` 内のモード別演算式や、UART メニューキー `8`（`CMD_SET_TIMER_PERIOD`）の周期を変更し、`DATA_OUT` と `TIMER_HW_CNT` / `FRCC_TICKS` の傾きの変化を Tracer で比較してみてください。

---

## 5. ファイル構成と外部 SFS ビルド仕様

- **主要ファイル構成**:
  - [config.dts](config.dts) / [config.gtr](config.gtr): Linux 標準 DTS（`vfpga_timer` / `amp_shared_mem` / `vfpga_uart`）と仮想レジスタ契約
  - [vfpga_top.v](vfpga_top.v): 純粋な FPGA プログラマブルタイマー IP（`mcore_irq_out` 出力）
  - [main.c](main.c): A コア（Linux）側アプリケーション（自動回帰テスト＋UART 対話モード）
  - [mcore_sfs.c](mcore_sfs.c): M コアファームウェア本体（`SFS_fork` で `CMD_POLL` / `SM_WORKER` / `TELEM_HB` の 3 タスク登録）
  - [mcore_irq_bsp.h](mcore_irq_bsp.h) / [bsp_sim_irq.c](bsp_sim_irq.c): リンク時多態による割り込み抽象化ヘッダとシミュレーション用 BSP
  - [CMakeLists.txt](CMakeLists.txt) / [run.sh](run.sh) / [fbb_layout.json](fbb_layout.json) / [vfpga_device_config.h](vfpga_device_config.h) / [.gitignore](.gitignore): ビルド・実行・レイアウト定義
- **外部ソース取得と上流無改変原則**:
  - [CMakeLists.txt](CMakeLists.txt) にて `git clone --depth 1` で `simple-functions-scheduler`（最新 `master`、SHA 固定なし）を取得し、`sfs.c`, `libs/frcc/frcc.c`, `libs/fifo/fifo.c`, `libs/matrix/state_machine.c`, `libs/ring_buffer/ring_buffer.c` を `mcore_sfs.elf` に組み込みます。
  - 上流 SFS ソースは改変せず、C89 文字列リテラル等の警告抑制は `CMakeLists.txt` 側の `target_compile_options(... PRIVATE -Wno-write-strings)` で吸収しています。
  - 取得された `simple-functions-scheduler/` は Git 管理対象外であり、`./tests/run_tests.sh --clean --cleanall`（または `--distclean`）で一括削除できます。

---

## さらに詳しく知りたい方へ
- `pthread` を使わないタイマー割り込み中継（`has_mcore_irq_out<T>`）、`sigprocmask` による割り込みマスク再現、および `TIMER_INT_ACK` や `CMD` の競合防止設計については **[ADVANCED.md](ADVANCED.md)** を参照してください。
- 関連シナリオ：[01b_uio_irq_interrupt](../01b_uio_irq_interrupt/README.md) / [09_remoteproc_amp](../09_remoteproc_amp/README.md) / [10_amp_mcore_freertos](../10_amp_mcore_freertos/README.md) / [18_amp_mcore_Rust_rtic](../18_amp_mcore_Rust_rtic/README.md)
