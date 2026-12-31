# F-BB 組み込み・FPGA技術研修ソリューション提案書
> **〜 実機基板なしで、製品レベルの組み込みLinux・RTOS・FPGA協調設計技術を修得できる完全ソフトウェア環境 〜**

---

## 1. エグゼクティブ・サマリー (Executive Summary)

組込み・FPGA開発を担う企業やエンジニアリング現場において、技術研修の最大の障壁となるのが **「高価な評価ボードや測定器の用意・管理の手間」** と **「受講者ごとのPC環境差異による演習の躓き」** です。 **FPGA-BoardlessBench (F-BB)** は、物理的な基板やハードウェア機器を一切使用することなく、 **DevContainer と Web ブラウザだけ** で、実際の産業用 SoC（Zynq等）・組み込み Linux・RTOS・FPGA 協調設計の実務研修を、どのようなPC環境からでも即座に受講できる **技術研修プラットフォームとして利用** できます。

---

## 2. 組み込み・FPGA研修における「3 大課題」と F-BB による解決

```mermaid
flowchart LR
    A["技術研修の課題"] --> B["高額機材の用意・管理コスト"]
    A --> C["受講者ごとの開発環境差異"]
    A --> D["実機基板の入手・完成タイムラグ"]

    B --> E["F-BB - 物理機材なし・DevContainer/Web UI完結"]
    C --> F["F-BB - DevContainerで完全同一環境"]
    D --> G["F-BB - 実機前開発 Shift-Left 手法体得"]
```

### 課題 1: 高額な評価ボード・測定器の準備と管理リスク
- **現場のリアル** : 研修のために高価な SoC ボード、オシロスコープ、JTAGプローブデバッガを人数分揃えたり持ち運んだりするのは、購入コスト・梱包設定の手間・破損失念リスクが大きい。
- **F-BB の解決策** : **物理機材コスト 0 円（JTAGハードウェア不要）** 。全環境が Docker / DevContainer にカプセル化され、物理 JTAG の代わりに VS Code の標準 GDB/LLDB デバッガ (`AddInfo_GDB.md`) と Web ダッシュボードでデバッグ可能。受講者のブラウザ上で即座に仮想基板環境が立ち上がります。

### 課題 2: 受講者間での「PC環境差異（動かない問題）」の発生
- **現場のリアル** : 受講者ごとにOSバージョン、PCスペック、インストールされているツールの差異があり、従来の実機研修では「USB-JTAGドライバーやシリアル変換が認識しない」「通信ポートが開かない」といった環境トラブルに時間が奪われやすい。
- **F-BB の解決策** : **100% 完全同一の動作環境** 。コンパイラ、シミュレータ、Webダッシュボード、GDBデバッガがコンテナ内で閉じているため、受講者のホストPC環境やJTAGドライバー依存なしに、常に高い再現性で演習が進行します。

### 課題 3: 実機試作基板の完成・入手待ちによるタイムラグ
- **現場のリアル** : 開発・試作されるハードウェア基板は台数が限られ、手元に届くまでにタイムラグが発生するため、エンジニアの技術習得や先行開発が遅れる。
- **F-BB の解決策** : **実機が手元に届く前から実務コードを開発・テストできる（Shift-Left手法）** 。F-BB は実機Linux（`/dev/uio0`, `/dev/spidev`等）と 100% 同一のシステムコール構造を持つため、実機が手元に届く前に仮想基板上で製品レベルのファームウェアやデバイスドライバの技術を完全修得できます。

---

## 3. 技術研修における 6 大導入メリット (Business Value)

### ① 統一された高い技術水準（ナレッジの標準化）を達成
- ばらつきがちだった組込みLinux・デバイスドライバ・SoC開発のスキルセットを、F-BBの統一された 30 以上の標準シナリオにより、 **エンジニア全体で同一の高い技術水準** へ引き上げることができます。

### ② 予備機材購入費・管理費の完全カット
- 受講者ごとの評価ボード購入費や、精密機器の保管・管理コストが **完全 0 円** になります。

### ③ Webダッシュボードによる直感的でリアルタイムなハードウェア可視化
- 1:1 実基板ベクター描画 (`[PCB Board]` モード) や、50%〜400% 拡大パンニング、レジスタ波形描画 (`RegisterTracer`) により、物理基板がなくても実物の基板を目の前で操作している感覚で、波形や信号の変化をリアルタイムに体感学習できます。

### ④ 重厚な FPGA ツール不要の高速 Verilog RTL 学習・検証環境
- 通常、Verilog RTL の学習には数十 GB 規模の巨大な FPGA 開発ツール (Vivado / Quartus) と長時間の論理合成が必要ですが、F-BB では **Verilator と GCC** を連携させることで、数秒で C++ シミュレーション化。FW 開発者だけでなく Verilog 初学者にとっても、環境構築ストレスなしに RTL 回路記述・バス IP 化・波形解析 (GTKWave) を即座に実践・修得できます。

### ⑤ 業界標準 Device Tree (DTS) 駆動開発手法の修得
- F-BB のコア軸である Device Tree (`config.dts` + レジスタ契約 `config.gtr`) を通じて、単一の情報源 (Single Source of Truth) から C-Shim (`libfpgashim.c`)、Verilog スケルトン、Rust PAC を自動生成する現代的な組み込み Linux / SoC 開発手法を修得。DTS 構文、レジスタ基底アドレスマップ (`reg`)、割り込み定義 (`interrupts`)、`DTS Visualizer & AI` によるアドレス空間視覚化など、実務で不可欠な仕様記述力を身につけられます。

### ⑥ 物理 JTAG 不要の本格 GDB / VS Code デバッグ技法の習得
- 高価な JTAG プローブ機器や不安定な USB ドライバー設定を行うことなく、Linux 標準の **GDB/LLDB および VS Code のグラフィカルデバッガ ([AddInfo_GDB.md](AddInfo_GDB.md))** を用いた本格的なブレークポイント設定・ステップ実行・メモリダンプ観測をストレスフリーに修得できます。

---

## 4. 技術研修の運用イメージ (Operation Model)

```text
【技術管理・研修配信部門】
  ├─ 研修カリキュラム・F-BBシナリオの統一定義
  └─ 共通開発環境・テストシミュレータの一元配信
       │
       │ (DevContainer / Git リポジトリ経由で受講者へ即時配信)
       ▼
【受講者環境 (VS Code / Webブラウザ)】
  ├─ 基礎コース: DTS 駆動開発 & Linux UIO / SPI センサ・GDBデバッグ研修
  ├─ 応用コース: Verilog RTL IP 作成 & AXI DMA 高速転送研修
  └─ 先進コース: SoC 異種マルチコア (AMP) & RTOS 通信研修
```

---

## 5. ステップ別実践研修カリキュラム案

### 5.1 F-BBで修得できるスキルと実機確認が必要な項目 (Scope & Boundaries)

研修の導入にあたり、ソフトウェアシミュレーション（F-BB）上で事前修得・検証を完了できる範囲と、実機試作基板の完成後に現場で最終確認を行うべき項目を以下のように明確に区別します。

| 区分 | 評価・学習項目 | F-BB上でのシミュレーション・修得範囲 | 実機環境での最終確認が必要な項目 |
| :--- | :--- | :--- | :--- |
| **ソフトウェア / FW** | - C/C++ / Rust ファームウェア<br>- Linux デバイスドライバ (UIO/SPI/I2C)<br>- POSIX システムコール & GDB/LLDB デバッグ ([AddInfo_GDB.md](AddInfo_GDB.md)) | **100% 仮想環境上で修得・動作検証可能**<br>実機と完全同一のシステムコール・ドライバコードを作成・ビルド・GDBステップ実行。 | 実装したアプリケーションの長期連続稼働・耐久試験。 |
| **ハードウェア / RTL** | - Verilog RTL 回路記述 & AXI バス IP 化<br>- カスタム Verilog IP 動作<br>- DMA メモリ間高速転送 | **Verilator を通じて 100% 高速シミュレーション可能**<br>重厚な FPGA ツール不要で数秒でビルド＆テスト。波形出力 (GTKWave/FST) によるクロック単位のデバッグ。 | 物理層 (PHY) 電気規格コンプライアンス試験、クロックジッタ、熱設計、電源投入シーケンス (Power Sequencing)。 |
| **システム / デバッグ** | - Device Tree (`config.dts` / `config.gtr`) 駆動開発<br>- 異種マルチコア (AMP) 通信<br>- RTOS 協調 & レジスタ状態可視化 | **Web UI と連携し 100% 視覚的トレース可能**<br>DTS/GTR レジスタマップ編集、`DTS Visualizer & AI` によるアドレス空間把握、共有メモリ排他制御、レジスタ変化グラフ (`RegisterTracer`) による先手デバッグ。 | 物理ボタンスイッチの機械的チャタリング (Bouncing)、実際のモーター・アクチュエータ等の物理的応答遅延。 |

---

### 5.2 カリキュラムステップ一覧

全 42 シナリオのうち、主要な 26 シナリオには初学者向けチュートリアル（`README.md`）に加えて企業研修・実務開発用の詳細設計・アーキテクチャ仕様書（**`ADVANCED.md`**）が用意されており、受講者のレベルに応じた多角的な研修教材として活用できます。（以下は全 42 シナリオからの代表抜粋。全体のステップ一覧は **[AddInfo_Learning_Roadmap.md](AddInfo_Learning_Roadmap.md)** を参照）

| フェーズ | 研修テーマ | 具体的な演習内容 (F-BBシナリオ) | 習得できる実務スキル |
| :--- | :--- | :--- | :--- |
| **Phase 1<br>(基礎編)** | **Device Tree (DTS) 駆動開発・組み込みLinux & メモリ安全デバッグ** | - [01_standard_uio](../../tests/scenarios/01_standard_uio/ADVANCED.md) (MMIO / UIO)<br>- [01b_uio_irq_interrupt](../../tests/scenarios/01b_uio_irq_interrupt/ADVANCED.md) (非同期割り込み)<br>- [06_gpio](../../tests/scenarios/06_gpio/ADVANCED.md) (AXI GPIO / LED / スイッチ)<br>- [05_multi_v_files](../../tests/scenarios/05_multi_v_files/ADVANCED.md) (Verilogモジュール分割)<br>- [02_multi_i2c](../../tests/scenarios/02_multi_i2c/ADVANCED.md) (I2C バス制御)<br>- [02b_multi_spi](../../tests/scenarios/02b_multi_spi/ADVANCED.md) (SPI 全二重通信)<br>- [03_uart_console](../../tests/scenarios/03_uart_console/ADVANCED.md) (UART シリアル制御)<br>- **AddressSanitizer (ASan) & Guard Page デバッグ** (`AddInfo_ASan.md`, `AddInfo_GuardPage.md`) | **Device Tree (DTS) レジスタアドレスマップ・割り込みノード記述**、C言語 MMIO、Linux UIOドライバ構造、SPI/I2Cレジスタアクセス、**GDB / VS Code による本格デバッグ** ([AddInfo_GDB.md](AddInfo_GDB.md))、**ASan によるバッファオーバーフロー検知・Guard Page (`mmap/PROT_NONE`) による不正アクセス遮断デバッグ** |
| **Phase 2<br>(応用編)** | **Verilog RTL 回路設計・HW/SW 協調 & AXI DMA / 車載通信** | - [02e_ht16k33_7seg](../../tests/scenarios/02e_ht16k33_7seg_i2c/ADVANCED.md) (7セグ & OLED)<br>- [06b_hub75_matrix](../../tests/scenarios/06b_hub75_matrix_64x64/ADVANCED.md) (RGB LED マトリクス)<br>- [01c_protocol_assertion](../../tests/scenarios/01c_protocol_assertion/ADVANCED.md) (プロトコル自動検証)<br>- [01d_chaos_fault_injection](../../tests/scenarios/01d_chaos_fault_injection/README.md) / [01e_axi_contention_audio](../../tests/scenarios/01e_axi_contention_audio/README.md) (カオス耐性・AXI競合)<br>- [20_dma_cdma](../../tests/scenarios/20_dma_cdma/ADVANCED.md) (Zynq AXI CDMA 高速転送)<br>- [21_can_socketcan_ecu](../../tests/scenarios/21_can_socketcan_ecu/ADVANCED.md) (SocketCAN & OBD-II 診断)<br>- [S01_cpp_lfsr_sequencer](../../tests/scenarios/S01_cpp_lfsr_sequencer/ADVANCED.md) (C++ システム統合) | **Verilog RTL モジュール記述・AXI-Lite レジスタ結合**、Verilator による RTL/FW 共同シミュレーション、**GTKWave によるクロック単位の波形デバッグ**、**AXI CDMA レジスタ解析**、**車載 CAN ネットワークプロトコル制御** |
| **Phase 3<br>(先進編)** | **異種マルチコア (AMP) & RTOS / 組み込みRust・ロボティクス実装** | - [09_remoteproc_amp](../../tests/scenarios/09_remoteproc_amp/ADVANCED.md) (remoteproc ライフサイクル)<br>- [10_amp_mcore_freertos](../../tests/scenarios/10_amp_mcore_freertos/ADVANCED.md) (FreeRTOS 協調)<br>- [11_amp_mcore_threadx](../../tests/scenarios/11_amp_mcore_threadx/ADVANCED.md) (ThreadX 共有メモリ)<br>- [14_amp_mcore_OpenAMP](../../tests/scenarios/14_amp_mcore_OpenAMP_baremetal/ADVANCED.md) (OpenAMP / RPMsg)<br>- [20b_mcore_cdma](../../tests/scenarios/20b_mcore_cdma/ADVANCED.md) (Mコア DMA オフロード)<br>- [23_amp_mcore_sfs](../../tests/scenarios/23_amp_mcore_sfs/ADVANCED.md) (協調型スケジューラ SFS)<br>- [16_amp_mcore_Rust_baremetal](../../tests/scenarios/16_amp_mcore_Rust_baremetal/ADVANCED.md) (Embedded Rust PAC)<br>- [17_amp_mcore_Rust_embassy](../../tests/scenarios/17_amp_mcore_Rust_embassy/ADVANCED.md) (非同期 Embassy)<br>- [18_amp_mcore_Rust_rtic](../../tests/scenarios/18_amp_mcore_Rust_rtic/ADVANCED.md) (ハードリアルタイム RTIC)<br>- [22_ros2_control_minimal](../../tests/scenarios/22_ros2_control_minimal/ADVANCED.md) / [P02_robot_amr_ros2](../../tests/scenarios/P02_robot_amr_ros2/README.md) (ロボティクス制御)<br>- [P01_frdmIMX](../../tests/scenarios/P01_frdmIMX/README.md) (i.MX HAL & 4カメラ合成) | Linux(Aコア) ＋ RTOS(Mコア) の異種多重処理、共有メモリ排他制御、OpenAMP / RPMsg コア間通信、**Embedded Rust (PAC / Embassy / RTIC) 組み込み開発**、**`ros2_control` 1kHz 制御ループ・異種 SoC HAL 設計** |

---

## 6. 経営・技術幹部へのキラーフレーズ集

- **「高価な基板を用意する必要はありません。DevContainer環境とブラウザだけで、誰でも実機と同等の環境で学べます」**
- **「『PC環境が違って動かない』トラブルを完全排除。開発コンテナで100%同一の演習環境を提供します」**
- **「実機基板が届くタイムラグを解消。届く前から仮想基板で製品レベルのコードを開発・修得させます」**
- **「物理JTAG機器や不安定なドライバー設定は不要。VS CodeやGDBで実機以上の視覚的デバッグ・ステップ実行技術が身につきます」**
- **「単なるC言語の勉強にとどまらず、現代の組み込みLinux開発の核であるDevice Tree (DTS) 駆動開発手法を体感・マスターできます」**
- **「FW開発者だけでなく、Verilogの学習者にとってもVivadoなしで数秒でシミュレーション・波形デバッグできる理想的なハード・ソフト協調学習環境です」**
- **「社内研修にとどまらず、将来的な大学・高専等との産学連携や採用候補者向け体験教材としても有効活用できる高い汎用性を備えています」**