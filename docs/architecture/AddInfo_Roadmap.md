# FPGA-BoardlessBench (F-BB) ロードマップ

本ドキュメントは、FPGA-BoardlessBench (F-BB) の今後の進化に向けた開発ロードマップです。  
すでに実現・統合された機能（AXI GPIO, UART, I2C, SPI, SocketCAN, 仮想 SD カード, PPA/DPPA プラグイン, UIO 非同期 IRQ, プロトコル・アサーション, 決定論的カオス障害注入 / AxiStallEngine, Plant-in-the-Loop (`FbbPlantBridge`), GTR 分離, Linux + RTOS/ベアメタル/Rust AMP 等）および `plugins/` 配下の外部エコシステムプラグイン（`RetroCoreTracer-FBB` / `SpaceGuidance-FBB` / `GridAligner-FBB` / `SoundLab-FBB`）については [README.md](../../README.md)、[ARCHITECTURE_MANIFEST.md](../../ARCHITECTURE_MANIFEST.md) および [AddInfo_history.md](./AddInfo_history.md) を参照してください。

---

## 1. SoC ペリフェラル対応状況と未実装テーマ（Zynq 仕様比較）

主要な SoC ペリフェラル（Zynq PS 構成を比較基準としたもの）の実装ステータスと、直近〜中期で取り組む未実装・拡張テーマです。  
なお、F-BB コアは [README.md](../../README.md#アーキテクチャ境界上流汎用基盤と下流ボード別プロジェクトの分離方針) に定める **SoC・ベンダー非依存基盤** に徹するため、特定ベンダー固有のハードウェア機構（PS MIO/EMIO や専用レジスタ仕様）をコアへ組み込まず、Linux 標準インターフェースおよび DTS/GTR 駆動の汎用 MMIO/RTL として統合しています。

| ペリフェラル | 比較基準 (Zynq 仕様) | ステータス | 実装の現状・設計方針・残課題 | 優先度 |
| :--- | :--- | :--- | :--- | :--- |
| **GPIO (汎用 MMIO / PL)** | 最大118本 | **対応済** | RTL 118ch 標準ピン配列 (`l_pins_i/o/t`) ＋ `/dev/uio*` MMIO・Web UI 連携に対応済（DTS の `ngpios` / `xlnx,gpio-width` / `INV_TRI` 等により 1〜118ch を動的表示、未指定時のみ互換既定 16ch）。Zynq PS 固有 MIO/EMIO（`xlnx,zynq-gpio`）をコアに持たないのは実装漏れではなく、**ベンダー非依存原則に基づき特定 SoC 固有 IP を排除しているため** | - |
| **GPIO (`/dev/gpiochip*`)** | Linux 標準 GPIO (`libgpiod`) | **一部対応 (同期 I/O)** | `/dev/gpiochip*` の同期 `ioctl`（`GPIO_GET_CHIPINFO_IOCTL`、ABI v1 `GPIO_GET_LINEHANDLE_IOCTL` / `GPIOHANDLE_*`、ABI v2 `GPIO_V2_GET_LINEINFO_IOCTL` / `GPIO_V2_GET_LINE_IOCTL` / `GPIO_V2_LINE_*`）を共有メモリレジスタへ透過接続済。非同期エッジ検出イベント監視（`GPIO_GET_LINEEVENT_IOCTL` / `EDGE_*`）は未実装（`ENOTSUP` を返却） | 低 |
| **UART** | 2ポート (PS) | **対応済** | PTY リダイレクト、`tcsetattr` ボーレート監視、マルチポート同時監視（`ttyUL*` 含め 3 ポート以上対応）、TCP ブリッジ | - |
| **I2C** | 2ポート | **対応済** | `ioctl(I2C_RDWR)` 横取り・UNIX ソケット中継（AT24C02C, SSD1306, HT16K33 等） | - |
| **SPI** | 2ポート | **対応済** | `ioctl(SPI_IOC_MESSAGE)` マルチスレーブ（W25Q128 Flash / MCP3208 ADC）、PL 物理ピン同期ブリッジ（`PlSpiBridge`） | - |
| **SD/SDIO** | 2ポート | **一部対応 (1ポート)** | `mount()`/`umount()` フックによる **`/dev/mmcblk0`（`mmcblk0p*`）のローカルディレクトリ透過マウントのみ対応済**。第 2 ポート（`/dev/mmcblk1*`）および SDHCI レジスタ/ブロック DMA は未対応 | 低 |
| **CDMA / DMA** | AXI CDMA / AXI DMA (Simple モード) | **一部対応 (Simple モード＋最小 `u-dma-buf` 対応済)** | **AXI CDMA (`20_dma_cdma`)**: PG034 Simple-Mode のレジスタ制御を再現する C++ 機能エミュレーション（`SA`/`DA`/`BTT (0x28)` による `memmove` 転送、`DMAIntErr` bit 4 / `DMADecErr` bit 6 区別、完了 IRQ・`Err_Irq` bit 14・W1C クリア）。**AXI DMA (`20c_axi_dma_stream`)**: PG021 Simple-Mode（`MM2S`/`S2MM`）機能モデルと Verilator 上の AXI4-Stream RTL（`s_axis_*`/`m_axis_*` ハンドシェイク、周期的バックプレッシャー、RGB・回転・歪み・台形・シャープネス・モザイク）の結合検証に対応済。**`u-dma-buf` (`20d_udmabuf_dma_stream`)**: 最小版（静的 DTS 予約 `ikwzm,u-dma-buf`、`/sys/class/u-dma-buf/<name>/*`、境界検証付き `open`/`mmap`）＋軽量なキャッシュ同期検証（状態追跡による `sync_for_device` / `sync_for_cpu` 漏れ・方向誤り・範囲不整合検知、`Transaction Logger` 可視化、`O_SYNC` / `dma-coherent` 抑止）に対応済。二面バッファによる古いデータ参照再現、`udmabuf_mgr` 動的作成、`dma-buf` fd 共有、Scatter-Gather（記述子チェーン）、AXI4-MM フルプロトコル／バースト、およびサイクル精度ストール連動は未実装 | 中 |
| **CAN** | 2ポート | **対応済** | Linux 標準 SocketCAN (`AF_CAN`) 透過エミュレーション（`can0`/`can1`、フィルタ、共有メモリリング監視） | - |
| **QSPI Flash** | 1ポート | **未対応** | `mmap` による仮想 ROM イメージの高速読み出しと実行（XIP: Execute-in-Place） | 高 |
| **Ethernet (GEM)** | 2ポート | **未対応** | ホスト Linux の TAP/TUN デバイスと直結し、仮想 FPGA を LAN 内の独立した IP ノードとして透過通信 | 中 |
| **USB 2.0 (OTG)** | 2ポート | **未対応（入力境界 `evdev` のみ対応済）** | 仮想 USB デバイススタック（USB ホストコントローラ xHCI/EHCI・HID 列挙・USB/IP・V4L2 仮想カメラ・マスストレージ）は未対応 | 低 |
| **Input (`evdev`)** | Linux 標準 `/dev/input/event*` | **一部対応 (最小タッチ入力)** | 市販の USB タッチ付き HDMI モニターおよび I2C/SPI タッチパネルが Linux アプリ層で収束する **`evdev`（`/dev/input/event*`、`24_hdmi_evdev_touch`）** の最小エミュレーション（名前付き FIFO + `EVIOCGVERSION`/`EVIOCGID`/`EVIOCGNAME`/`EVIOCGBIT`/`EVIOCGABS` + `poll()`/`read()`/`O_NONBLOCK`、`HDMI Output` `Touch: ON` からの単一 `input:evdev` 経路、旧 DPPA `hdmiPointer` 廃止）に対応済。マルチタッチ Type-B スロット・キーボード/マウス相対座標（`EV_REL`）は未実装 | 低 |
| **Audio (`ALSA`)** | Linux 標準 `/dev/snd/pcmC*D*p` | **一部対応 (最小再生)** | `<sound/asound.h>` 準拠の再生専用最小境界（**`25_alsa_audio_pcm`**: 固定 `48 kHz / S16_LE / 2ch`、最小 `ioctl` / `write()`、実時間消費ベースの `XRUN (EPIPE)` 検知、WebSocket バイナリ `audio:pcm` → ブラウザ `AudioWorklet`、`HDMI Output` `Audio: OFF / ON` 連動）に対応済。`alsa-lib` 全互換・録音・ミキサー・複数サウンドカードは未実装 | 低 |
| **WDT (Watchdog)** | 3個 | **未対応** | Zynq PS 汎用 WDT（`xscuwdt`）の周期キック監視・タイムアウト制御（※PL ユーザー回路の独自レジスタ実装は対象外） | 低 |
| **TTC (Triple Timer)** | 2個 | **未対応** | Zynq PS 汎用 TTC（`cdns,ttc`）のクロック同期タイマーおよび割り込み発火（※PL ユーザー回路の独自タイマー IP は対象外） | 低 |

---

## 2. 近〜中期ペリフェラル仮想化の設計方針

### QSPI Flash / XIP (Execute-in-Place) エミュレーション
* **目的**: ブートローダー（U-Boot / FSBL）やベアメタルファームウェアが QSPI Flash 上のコードを直接実行する XIP 動作をシミュレート。
* **アーキテクチャ**: ホスト上のバイナリファイルをメモリマップ（`mmap`）し、C-Shim 経由で Flash コントローラのリード要求に対してゼロコピーでデータを供給。

### Ethernet (GEM) TAP/TUN ネットワークブリッジ
* **目的**: 仮想 FPGA 上で動作する組み込み Linux や lwIP スタックに対し、ホスト PC や外部 LAN から実際の IP アドレス（HTTP, SSH, ROS 2 トピックなど）で直接アクセス可能にする。
* **アーキテクチャ**: Linux 標準の TAP/TUN デバイスを作成し、仮想 MAC コントローラとの間で Ethernet フレームを直接送受信。

---

## 3. ここから先は大風呂敷：F-BBが目指す「妄想」の地平

> [!CAUTION] ここから先は大風呂敷を広げています。話半分で読んでください。F-BB の「FWも回路もPC上の軽量プロセス」という極限の自由度を前提とした、将来の規格外の構想・妄想テーマです。

### 妄想 1: 知能を持つ仮想テストベンチ (System 1 意思決定モデル Jev / Kev 統合)
* **概要**:
  従来の波形目視や静的なアサーション（ルール記述）を超え、超軽量・低遅延な意思決定特化型 AI（Kev など）をシミュレーションループ内部に常駐させる構想。
* **獲得する未来**:
  * 回路の異常遷移、モータの脱調、プロトコルのセマンティックな不整合を AI が数ミリ秒で嗅ぎ分け、自律的に安全停止や警告を発行。
  * AMR 自律走行テストの「経路の滑らかさ」や「壁際走行の危険度」を AI がリアルタイム採点し、定性的な挙動評価を CI/CD 内で自動化。
* **現状の到達点**:
  Web ダッシュボードの汎用 Ollama ローカル AI プロキシ（`/api/ai/status`, `/api/ai/chat`）のみ実装済。シミュレーションループ内部に常駐するリアルタイム推論・自動安全停止機能は未実装。

### 妄想 2: 超並列 100ノード仮想クラスタ (群ロボット・車載メッシュのPC内シミュレーション)
* **概要**:
  物理ボードであれば数千万円の予算と体育館規模のスペースが必要となる「100台の搬送ロボット（AMR）」や「複数ECUが連動する車載ネットワーク」。
* **獲得する未来**:
  * F-BB では回路もファームウェアも単なる PC 上の軽量プロセスであるため、ノートPC 1台の中で 100 ノードの仮想 Zynq / 仮想 FPGA を同時に起動。
  * 仮想 SocketCAN や仮想イーサネットでメッシュネットワークを構築し、フリート制御や群制御アルゴリズムの極限負荷テストを机上だけで完結。

### 妄想 3: サイバーフィジカル・デジタルツイン (3D 物理空間との完全ループ)
* **概要**:
  F-BB の Web ダッシュボードや外部物理プラントが、Three.js・WebAssembly・外部 3D 物理エンジン（Gazebo 等）と直結する構想。
* **獲得する未来**:
  * 画面内の 3D 空間でロボットや車両が走行し、その車輪エンコーダパルスや仮想カメラ（V4L2）の物理映像が、PC 内の仮想 FPGA の AXI バスへリアルタイムに逆流。
  * 回路の PWM 制御から物理現象、ソフトウェアの認識・制御ループまで、一切の実機基板なしで完全に閉じたサイバーフィジカル空間を提供。
* **現状の到達点（基盤を一部実装済）**:
  ADR #018 の汎用 Plant-in-the-Loop ブリッジ（`FbbPlantBridge` / `FBP1` ソケット経由の 32ch PWM パルス積算 ⇔ 外部物理プラント同期ループ）、[P02_robot_amr_ros2](../../tests/scenarios/P02_robot_amr_ros2/)（`ros2_control` 閉ループ＋2D マップ）、および DPPA 拡張による 3D ビューア連携はすでに稼働済。外部 Gazebo 直結・V4L2 仮想カメラ入力・WebAssembly 物理統合は未実装。

### 妄想 4: AI 自律回路ファウンドリ (スペックから完全パス回路までの全自動ループ)
* **概要**:
  人間が DTS（レジスタ仕様）とテストシナリオを提示するだけで、コーディングエージェントが自律的に回路とドライバを完成させる「完全自律開発ループ」。
* **獲得する未来**:
  * エージェントが Verilog コードを生成し、F-BB の C++ シミュレーションを数秒で回し、波形（VCD）やログを自己診断。
  * バグがあれば自律的に修正を繰り返し、100% テストをパスする RTL、Linux ドライバ、ドキュメントのセットを全自動納品する。
* **現状の到達点**:
  Verilog HDL からの `config.dts` / `config.gtr` 抽出パイプライン（`fbb import` / `v2gtr`、ADR #016）は実装済。仕様書から Verilog 実装・自動修正までを一気通貫で完結させる無人ループ基盤は未実装。

### 妄想 5: アーキテクチャフリーな「仮想スーパー・マザーボード」
* **概要**:
  単一の物理ベンダーやアーキテクチャの枠を超え、あらゆるプロセッサとアクセラレータが同一バス上で協調する「理想の実験場」。
* **獲得する未来**:
  * ARM（Zynq）と RISC-V（PolarFire SoC）、自作カスタム TPU、レトロプロセッサ（Z80）が、単一の仮想 AXI/NoC バス上に自由に同居。
  * 地球上のどの半導体ベンダーもまだ製造していない「夢の次世代ヘテロジニアス SoC」の先行開発・アーキテクチャ評価を、PC 1台で実現。
