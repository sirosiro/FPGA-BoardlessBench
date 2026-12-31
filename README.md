# FPGA-BoardlessBench (F-BB)

🌐 [English (Google Translate)](https://translate.google.com/translate?sl=ja&tl=en&u=https://github.com/sirosiro/FPGA-BoardlessBench)

**Software-only FPGA Firmware Testing & System Co-Simulation / 物理ボード不要のFPGA×組み込みFW協調開発・テスト環境**

FPGA-BoardlessBench (F-BB)は、FPGAを搭載した実機や評価ボードが無い環境でも、FPGA上に実装された周辺回路（IPデバイス）を操作する**ファームウェア（C/C++、Linux UIO/ドライバ、RTOS、制御アプリ）を先行開発・自動テストするためのソフトウェア完結型テスト環境**（Software-only FPGA testing environment）です。Linuxのシステムコールをインターセプトし、エミュレートしたFPGAのデバイスへリダイレクトすることで、あたかも物理的なFPGAを操作しているかのような開発体験ができます。リファレンス構成として Zynq 7000 / UltraScale+ の主要機能（AXI CDMA Simple-Mode、XPS GPIO、RemoteProc AMP 等）に対応しており、DTS 駆動の汎用 32/64bit SoC エミュレーション環境としてソースコード無改変でのファームウェアテストを支援します。

もし上記の紹介文を読んで、**「SystemVerilogのUVMもRenodeも知らず、AXIバスの複雑さを無視したハリボテ（おもちゃ）だ」** と直感した方は、正しい見解の持ち主です。[こちら](https://github.com/search?q=%22awesome-opensource-hardware%22%20OR%20%22awesome-fpga%22&type=repositories)へどうぞ。

---

### 初めに知っておくべきこと：F-BBの「限界」と「目的」

F-BBは、FPGA開発のすべてを代替する万能ツールではありません。「対象外の領域（物理層）」と「強みが活きる領域（システム結合・論理設計・FW先行開発）」を切り分けています。

#### F-BBが「完全に射程外」な領域（物理層・タイミング・成立条件）
- **メタスタビリティ・非同期乗せ換え（CDC）の実態検証**  
  Verilatorは「0」と「1」しか存在しない2値シミュレータです。物理フロップのSetup/Hold時間違反による中間電位や、クロックドメイン交差（CDC）の物理発振・ジッターは再現できません。
- **静的タイミング解析（STA: Static Timing Analysis）と配置配線（P&R）**  
  「配線遅延でクロック制約（Slack）が守れず、熱や電圧変動で実機だけ落ちる」といったVivado/QuartusのXDC制約や配置配線・STAの世界は、F-BBのスコープ外です。  
  **結論:** Vivadoでタイミングクロージャを達成したいハードウェア専業の物理設計者には筋違いであり、完全に無力です。

#### 検証対象とスコープ外（保証範囲の目安）
| 区分 | 内容 |
| :--- | :--- |
| **再現・検証対象** | ソースコード無改変の MMIO / UIO / I2C / SPI / UART / SocketCAN 主要 API / AXI CDMA Simple-Mode（IRQ・W1C 含む）/ RemoteProc AMP / シード値再現型カオス障害注入 / 論理レベルの RTL 動作 |
| **対象外（実機検証が必要）** | キャッシュコヒーレンシ、CPU メモリ順序（ARM/RISC-V の弱順序）、実時間のバス競合・割り込み遅延、AXI フルプロトコル検証、XDC 制約・配置配線・STA・アナログ電気特性 |

#### 現在の実装成熟度（サマリ）
| 領域 | 現状と補足 |
| :--- | :--- |
| **DTS / GTR 分離** | **実装済み**: 標準 DT 構文の `config.dts` と独自仮想レジスタ契約の `config.gtr` を分離し、`gen_vfpga.py` から C-Shim / RTL / Rust PAC を生成します。 |
| **AXI DMA / CDMA** | **`20_dma_cdma`**: PG034 Simple-Mode のレジスタ制御を再現する C++ 機能エミュレーション（`process_simple_cdma()` / `memmove()` ベース。`DMAIntErr`/`DMADecErr` 区別・完了/エラー IRQ・W1C に対応。AXI4 RTL・SG モードは対象外）。**`20b_mcore_cdma`**: FW 側 `memcpy` を用いる簡易モデル。**`20c_axi_dma_stream`**: PG021 AXI DMA Simple-Mode 機能モデルと Verilator 上の AXI4-Stream RTL（RGB・回転・歪み補正・台形補正・シャープネス・モザイク。RTL 入力側 `s_axis_tready` の 1/4 周期バックプレッシャー付き。S2MM 側 `m_axis_tready` は同期バースト中常時 `1`）を接続した画像検証。**`20d_udmabuf_dma_stream`**: `ikwzm/u-dma-buf` 最小版（静的 DTS 予約・`/sys/class/u-dma-buf/*`・境界検証付き `open`/`mmap`）＋軽量キャッシュ同期検証（`sync_for_device` / `sync_for_cpu` 漏れ・方向誤り・範囲不整合検知、`Transaction Logger` 可視化、`O_SYNC` / `dma-coherent` 抑止）。 |
| **`evdev` タッチ入力** | **`24_hdmi_evdev_touch`**: USB タッチ付き HDMI ディスプレイや I2C/SPI タッチパネルが Linux アプリ層で収束する `/dev/input/event*` の最小エミュレーション（名前付き FIFO + 最小 `ioctl` + `poll()`/`read()`/`O_NONBLOCK`）。`HDMI Output` の `Touch: ON` 入力は単一の `input:evdev` 経路で 24 バイト `struct input_event` へ変換して配送（旧 DPPA `hdmiPointer` / `SYNC_HDMI_POINTER` は廃止）。 |
| **`ALSA` PCM 再生** | **`25_alsa_audio_pcm`**: `<sound/asound.h>` 準拠の再生専用最小境界（`/dev/snd/pcmC0D0p`、固定 `48 kHz / S16_LE / 2ch`、最小 `ioctl` / `write()`、端数累積 `frac_rem` によるドリフト除去済み実時間消費ベースの `XRUN (EPIPE)` 検知、起動/停止時 FIFO ドレイン）。`server.js` のバイナリ `audio:pcm` 配信・FW 再起動検知とブラウザ `AudioWorklet`（`HDMI Output` `Audio: OFF / ON` 連動・`audioPlayerStats` 公開・再起動時自動リセット）により追加パッケージゼロで音声再生を検証。 |
| **回帰テスト / UI 検証 / 隔離** | **実装済み**: `tests/regression_test.py`（バッチ回帰・`--ui`・`--ui-lab`）、`tests/ui_smoke/check_dashboard.py`（`fbb_layout.json` 自動導出＋`README.md` 埋め込み `<!-- fbb-ui-expect -->`）、`scripts/verify_plugin_isolation.sh`（プラグイン隔離リンター）。 |
| **実機比較エビデンス** | **今後の課題**: 現在はホスト上の論理・回帰検証が中心で、同一 FW を実機ボードと F-BB で比較した継続的ベンチマーク／ログ比較データは未整備です。 |

#### F-BBの強みが活きる領域（システム結合・論理・信号の流れ）
一方で、多くの初心者が **「Lチカをやってみたがそれで何？と的を射ない」「複雑な回路になると迷宮に迷い込む」** 等、挫折しやすい原因の一つは、内部状態が見えにくい実機環境だけで学習・デバッグを強いられる点にあります。F-BBはこの課題に対して有効なアプローチを提供します。

- **「孤立したLチカ」から「システムの中での信号の流れ」へ（論理回路・RTL設計の体感）**  
  単なる1bitの点滅ではなく、「CPUがレジスタ `0x14` に書いた値が、クロック同期で並列にPWMデューティ比へ化ける」という**システム全体の信号の流れ（線）** として、Verilog/RTLの論理設計を直感的に理解できます。
- **生きたステートマシン（FSM）とプロトコルの体感**  
  I2C/SPIスレーブ、CANコントローラ、AMR直交エンコーダなど、「ソフトから要求が来たらBUSYへ遷移し、完了したらIRQ線を叩いてIDLEに戻る」という、**現場で本当に使われる回路振る舞い（RTL論理設計）** に直結しています。
- **重いEDAツール不要の超高速波形検証**  
  重いVivadoを起動することなく、C++ネイティブコンパイルによる超高速シミュレーション、GTKWave（VCD出力）、およびWebダッシュボードにより、信号の立ち上がりやFSMの遷移を一瞬で可視化できます。  
- **実機ボード完成前のファームウェア先行開発（FW/ドライバ開発）**  
  実機の到着やハードウェア完成を待つことなく、PC1台でDTS定義と仮想ロジックを相手に、Linux UIOドライバ、RTOSタスク、ハードウェア制御ロジックを先行開発・自動テストできます。

---

**企業・技術研修での活用提案（F-BBのCore Value）**  
評価ボード・オシロスコープ・JTAG機器なしで、実機Linux/RTOS/FPGA協調設計の実務水準の開発技術を修得できる **[組み込み・FPGA技術研修ソリューション提案書](./docs/architecture/AddInfo_Technical_Training_Proposal.md)** を公開しています。

**初学者向けステップアップ学習ロードマップ**  
「まずはレジスタを動かしてみる」から「周辺機器通信」「高速DMA」「マルチコア・RTOS」まで、全42本のテストシナリオを通して無理なく段階的に学べる **[ステップアップ学習プラン](./docs/architecture/AddInfo_Learning_Roadmap.md)** を用意しています。

---
[Scenario S01: C++ LFSR シーケンサー・ショーケース](tests/scenarios/S01_cpp_lfsr_sequencer/)
![FPGA-BoardlessBench Demo](tests/scenarios/S01_cpp_lfsr_sequencer/assets/dashboard.gif)

[P01_frdmIMX: i.MX95 / i.MX 8M Plus HAL シナリオ](tests/scenarios/P01_frdmIMX/)
![FPGA-BoardlessBench Demo](tests/scenarios/P01_frdmIMX/assets/dashboard.gif)

[シナリオ 02e: 多重 I2C ペリフェラル制御 (SSD1306 OLED & Adafruit HT16K33 7セグメントLED)](tests/scenarios/02e_ht16k33_7seg_i2c/)
![FPGA-BoardlessBench Demo](tests/scenarios/02e_ht16k33_7seg_i2c/assets/dashboard.gif)

[シナリオ 06c: HUB75 128x64 Dual-Panel デイジーチェーン RGB LED マトリクス](tests/scenarios/06c_hub75_matrix_daisy_chain/)
![FPGA-BoardlessBench Demo](tests/scenarios/06c_hub75_matrix_daisy_chain/assets/dashboard.gif)

[P02_robot_amr_ros2: 自律移動ロボット (AMR) × ROS 2 統合制御 & Web コックピット](tests/scenarios/P02_robot_amr_ros2/)
![FPGA-BoardlessBench Demo](tests/scenarios/P02_robot_amr_ros2/assets/dashboard.gif)

---

## FPGA-BoardlessBench (F-BB) の位置づけ:一般的な開発手法・公式QEMUとの比較

FPGA開発において、実機検証（Physical Board）やベンダー純正ツール（Vivado / PetaLinux / QEMU）は不可欠ですが、F-BB は「実機ハードウェアへの依存」「PL回路変更に対するQEMUの追従限界」「巨大IDEによる低速なCo-Simulation」という壁を回避するように設計されています。

| 比較項目 | 物理評価ボード (実機) | 公式 QEMU (PetaLinux) | ベンダー純正 Co-Sim (Vivado) | F-BB (BoardlessBench) |
| :--- | :--- | :--- | :--- | :--- |
| **初期コスト** | 数万〜数十万円 / 台 (台数制限) | $0 (無料ライセンス) | $0〜数十万 (Editionによる) | **$0 (完全OSS)** |
| **環境構築時間** | 配線・OS書き込み (数日) | **3〜5日** (100GB+ DL, OS厳格要件, 32GB RAM推奨) | 巨大IDE構築 (数日〜1週間) | **数分 (Docker / Git clone)** |
| **PL回路の追従性** | 配置配線・ビットストリーム生成 (数十分) | **✕ 追従不可** (PSのみ。C言語スタブ作成が必要) | △ 追従可能だが環境維持が極めて難解 | **◎ 完全自動・即時追従 (Verilator直接C++化)** |
| **コード実機透過性** | 100% (実機そのもの) | **△ デバイスモデル依存** (カスタム IP は別途モデル実装が必要) | 100% (シミュレータ経由) | **ソースコード透過 (同一ソース / 物理層は対象外)** |
| **シミュレーション速度**| 実時間 (最速) | 高速 (PSのみのエミュレーション) | 極めて低速 (実時間の数万分の一) | **高速 (C++ネイティブコンパイル実行)** |
| **ハードウェア観測性**| オシロ/ロジアナ必須 (ピン制限) | ✕ ソフトウェアログのみ (PL信号観測不可) | ◎ 波形観測可能 (ただし動作が重い) | **◎ 瞬時に全信号VCD波形出力 & Webダッシュボード** |
| **CI/CD自動テスト** | 物理デバイス・治具が必要で困難 | △ PS単体のみ可能 (PL回路連動テストは不可) | ✕ ライセンス・実行時間の壁で困難 | **◎ GitHub Actions 等で完全自動実行可能** |

## FPGA-BoardlessBench (F-BB) の利用例：実機デバッグ前の「事前論理検証」

実機デバッグで頻繁に問題になるのは、「動かない原因がソフトウェアなのか、ハードウェアなのか、あるいは物理的な接続やタイミングなのか」の切り分けです。F-BB は、実機に臨む前に論理バグをすべて洗い出して取り除く **「事前検証環境」** としての利用も考えられます。

### 1. 「論理バグ」と「物理バグ」の切り分け

- **F-BB（上流）**: ステートマシンの遷移、レジスタアドレス、プロトコル解釈といった「論理的な正しさ」を可能な限り検証します。
- **実機（下流）**: 残るのはピンアサイン、ハンダ不良、セットアップ/ホールド時間不足といった「物理層のトラブル」だけに絞り込まれます。

### 2. 「不毛な待ち時間」を「考察の時間」へ

実機で動かないとき、たとえ原因がソフトウェア（FW）側のバグであっても、「回路がどう応答しているか内部を覗くためだけ」にVivadoでロジックアナライザ（ILA）を回路に埋め込んで再合成（1回30分〜1時間以上）を繰り返す……という事態が頻繁に起きます。  
F-BB はPC上で実機と同一のFWコードと回路を丸ごと結合テストでき、全内部信号が最初から可視化されているため、「バグ調査のためだけの余計な論理合成」を大幅に削減できます。浮いた時間を「なぜこの設計が必要なのか」「エッジケースで破綻しないか」という設計の深掘りに充てることができます。

### 3. FWとFPGAの「責任境界線」の明確化

FWエンジニアは「期待通りの手順でハードが動くこと」を確認済み、FPGAエンジニアは「期待通りのアクセスで回路が動く」を確認済み。この **「共通の正解」** がある状態で実機で動かなければ、疑うべきは「配置配線」か「物理故障」だと即座に断定できます。

### 開発ワークフローの変革：実機を「答え合わせの場」にする

| ステージ | ツール | 役割 | 獲得する価値 |
| :--- | :--- | :--- | :--- |
| **論理検証期** | **F-BB** | `.c` と `.v` を C++ 環境で高速デバッグ | **「論理的確証」の獲得**。手戻りの最小化。 |
| **実装期** | **Vivado** | 検証済みの `.v` を配置配線 | **「道具」としての利用**。試行錯誤の排除。 |
| **答え合わせ** | **実機** | 最終的な動作確認 | **物理層の問題に集中**。実機との差異確認。 |

```mermaid
graph TD
    A["1. FPGA担当者から仕様ヒアリング"] --> B["2. FW担当者が 実機準拠の config.dts と仮想仕様 config.gtr を作成"]
    B --> C["3. F-BB上でファームウェアの先行開発・論理デバッグ"]
    C --> D["4. Yocto/PetaLinux等で実機用の config.dts をそのまま本番ビルドへ投入"]
    D --> E["5. 実機環境とF-BB環境で同一の .dts を完全共有"]
    E --> F["6. F-BB上で最終疎通テストの実施"]
    F --> G["7. 実機でのピンアサイン・タイミングデバッグ開始"]
```

F-BB上で論理バグ（アドレス指定ミスや状態遷移エラー）を上流で可能な限り早期検出した状態で実機検証へ臨むことで、実機デバッグの課題を「物理層（タイミング、ピンアサイン、ハンダ付けなど）」に絞り込み、試行錯誤と手戻りを最小化します。

### アーキテクチャ境界：上流汎用基盤と下流ボード別プロジェクトの分離方針

**FPGA-BoardlessBench（F-BB）本体の設計原則として、上流リポジトリは「SoC・ベンダー・物理評価ボード非依存の拡張基盤」に徹します。**

- **上流（F-BB および各種ボード非依存プラグイン）が担う範囲**: DTS/GTR 契約駆動のレジスタ・割込エミュレーション、Verilator 協調シミュレーション、汎用 `FbbPlantBridge`、PPA/DPPA プラグイン機構など、ターゲット基板を固定せずに共通利用できる基盤機能を提供します。
- **下流（別リポジトリ・個別プロジェクト）へ分離する範囲**: 特定の物理評価ボード（特定型番の Zynq / Kria / i.MX 等）に紐づく Vivado Block Design、`.xdc` ピン／クロック制約、ターゲット固有 OS イメージ（PetaLinux / Yocto）、および実基板上の外部物理ドライバ統合は上流コアへ組み込まず、具体的な実機要件が確定した段階で F-BB（や各汎用プラグイン）を基盤とした**別の下流リポジトリへ分離して拡張する**運用を標準とします。これにより、上流リポジトリの柔軟性と移植性を長期的に維持できます。

### 注意

主要な SoC ペリフェラル（GPIO, I2C, SPI, UART, CAN/SocketCAN, AXI CDMA, SDカード）および汎用 UIO アクセスを網羅しており、多くの組み込み Linux アプリケーションの開発・デバッグに対応可能です。さらなる特殊なハードIPのサポート状況については、[ロードマップ](./docs/architecture/AddInfo_Roadmap.md)を参照してください。

---

## F-BBが提供するコア機能と特徴 (Core Features & Capabilities)

F-BBは、単なる「評価ボードの代用品」に留まらず、ソフトウェア完結型ならではの特性を活かして、実機開発のボトルネックを根本から解消する以下の **4つのコアバリュー** を提供します。

### 1. Linux標準DTSの完全維持と仮想レジスタ定義GTRの分離（実機準拠プロトタイピング）

> **「DTSに独自レジスタを直書きして、本番のLinuxカーネルコミュニティで叱責される」──そんな不幸な誤解を、原理から根絶します。**

Linuxカーネルにおける Device Tree (DTS) は、ハードウェアの接続トポロジやアドレス配置（`compatible`, `reg`, `interrupts` 等）を宣言するための厳格な規約に従って運用されています。F-BBでは「初学者がF-BBでの経験を通じて、本物のLinuxデバイスドライバ開発に通用する正しい知識を身につけること」を至上命題としています。

そのため、F-BBではハードウェア定義を以下の **2層に完全分離** しています：

1. **`config.dts` (Device Tree Source)**:
   - **完全なLinux標準準拠**: `registers` 等のF-BB独自拡張プロパティを一切含まず、本番カーネル（Yocto / PetaLinux）にそのまま投入できる純粋なDTS。
2. **`config.gtr` (General Tree Registers)**:
   - **仮想ハードウェア定義**: `/include/ "config.dts"` で標準DTSを取り込み、ノード参照（`&node_label { registers = ...; };`）によってシミュレーション用のレジスタマップ仕様を結合。

```mermaid
graph TD
    DTS["標準 Device Tree : config.dts\n(標準 DT 構文準拠 / 独自契約は config.gtr へ分離)"]
    GTR["仮想レジスタ契約 : config.gtr\n(/include/ 'config.dts' + 仮想レジスタマッピング)"]
    SIM["F-BB シミュレータ / C-Shim / GDB"]
    PROD["本番 Linux カーネル / 実機ボード"]

    DTS --> PROD
    DTS -->|include| GTR
    GTR --> SIM
```

```devicetree
// 1. config.dts (純粋なLinux標準仕様 - 本番実機と完全同一)
my_timer: timer@40001000 {
    compatible = "fbb,hardware-timer";
    reg = <0x40001000 0x1000>;
    interrupts = <5>;
};

// 2. config.gtr (F-BB仮想レジスタ契約 - シミュレータ用)
/include/ "config.dts"
&my_timer {
    registers = "CR_CTRL @ 0x00", "SR_STATUS @ 0x04";
};
```

* **初学者を守る設計思想**: 初学者は `.gtr` という独立した契約ファイルを用いてアジャイルな仮想ハードウェア開発を行いながら、`.dts` は本物のLinuxカーネルの作法そのままに学ぶことができます。実機移行時にも、`config.dts` を1行も修正することなく本番環境へシームレスに引き渡せます。
  *(※なぜ独自拡張DTSをやめ、SystemRDL等ではなくGTRを採用したのかの詳細は、解説ドキュメント **[なぜ F-BB は GTR を採用したのか (AddInfo_WhyGTR.md)](./docs/architecture/AddInfo_WhyGTR.md)** を参照してください)*

#### ☕ コラム：技術史のエアポケット──Device Tree（DTS）という「不憫な救世主」への供養

組込みエンジニアが触れる技術の中でも、DTS（Device Tree Source）はトップクラスに「損な役回り」を押し付けられている、あまりにも不憫な技術です。その不憫さを分解してみると、現場のエンジニアにとって涙なしには語れないリアルな境遇が浮かび上がってきます。

1. **「救世主」として連れてこられたのに、全方位から嫌われる**  
   もともとは Open Firmware（IEEE 1275）や PowerPC 陣営に端を発する仕組みでしたが、2011 年、ARM SoC の急増によって `arch/arm/` 配下に各社ボード固有の C 言語コード（`board-*.c`）が乱立・肥大化したことに激怒した Linus Torvalds の鶴の一声（*"Guys, this whole ARM thing is a fucking pain in the ass."*）を機に、「ARM カーネルのコード崩壊を救う特効薬」として組込み Linux 全般へ鳴り物入りで導入された歴史を持ちます。  
   ところが現場のエンジニアからすれば、
   - 「これまでは C 言語（`board-*.c`）でマクロや関数を使って柔軟に書けたのに、なんで今さら貧弱な独自構文（テキスト）を書かされなきゃいけないんだ」（※導入当初は `#define` すら使えず、後から C プリプロセッサが継ぎ足される始末でした）
   - 「ちょっとカンマやセミコロン（`};`）が抜けただけで無慈悲にビルドが止まる」
   - 「どこが間違っているのかコンパイラ（`dtc`）のエラーメッセージが不親切すぎる（`FATAL ERROR: Unable to parse input tree` の一言で突き放される）」  
   と、C プログラマたちから総スカンを食らうところからスタートしました。

2. **「自由度」を奪われ、教条主義の牢獄に閉じ込められる**  
   「設定ファイルっぽい見た目なんだから、ついでにドライバの初期化パラメータや動作モードのフラグも書かせてくれよ！」と現場の誰もが一度は思います。  
   しかし、LKML（Linux Kernel Mailing List）のメンテナたちからは、
   - 「ハードウェアの客観的事実以外は絶対に書くな（Describe hardware, not software policy）」
   - 「OS（ソフトウェア）の都合を混ぜるな」
   - 「お前のその独自プロパティは ABI を汚すからリジェクトだ」  
   と厳しく門前払いされます。「設定ファイルのような顔をして目の前にあるのに、自分が本当に設定したい細かい実務パラメータは書かせてもらえない」という、生殺しのような教条主義的制約を課され続けています。

3. **ハード屋からもソフト屋からも「お前がやれ」と押し付けられる**  
   開発現場における DTS の立ち位置は、まさにハードウェアとソフトウェアの「エアポケット（責任の押し付け合いの場）」です。
   - **ソフト屋（Linux担当）：**「回路のベースアドレスやピンアサイン、割り込み番号なんてハードの物理仕様だろ。ハード屋が書いてくれよ」
   - **ハード屋（FPGA/基板担当）：**「Vivado や回路 CAD なら分かるけど、Linux の構文なんて知らん。ソフト側の設定ファイルなんだからソフト屋が書けよ」  
   結果として、両方の知識を中途半端に求められる「プロジェクトで一番損なポジションの人間」に丸投げされる運命を辿ります。

4. **Vivado などの上流 EDA ツールからも「おまけ」扱いされる**  
   EDA ツール側から見ても、DTS は「回路設計の最後に Linux 用としてエクスポート（`.xsa` 等から自動変換）してやる、下流の使い捨てテキスト」くらいの扱いです。自分自身が設計仕様のマスター（Single Source of Truth）として敬われることもなく、常に上流ツールの出力都合に振り回され続けます。

5. **動いて当たり前、ミスれば「画面すら出ない」**  
   苦労して DTS を正しく書き上げても、誰も褒めてはくれません（「Linux が普通にブートしたね」で終わりです）。  
   しかし、アドレスの数値を 1 文字打ち間違えたり、割り込み番号を 1 つ誤れば、カーネルは起動シーケンスの極初期に無言でハングアップし、シリアルコンソールにはプロンプトの 1 文字すら出ません。「成功してゼロ、失敗すれば大減点」という、典型的な報われない縁の下の力持ちです。

---

> **「誰からも愛されないのに、これがないと現代の組込み Linux は 1 ミリも動かない」。**
> 
> その不条理な宿命を背負わされているからこそ、今回のように「じゃあ仮想レジスタの設計やプロトタイピングの都合は `.gtr` にすべて逃がして、お前（DTS）には本来の住所録の仕事だけをやらせてやるよ」と肩の荷を下ろしてあげる F-BB のアプローチは、ある意味で **DTS という技術に対する一番の優しさ（供養）** なのかもしれません。

---

### 2. コード無改変でのホスト開発（ソースコード・レジスタアクセス互換性）

ホストPC上で動作するFWアプリケーションは、実機上で動かすコードと **1行も書き換える必要がありません**。

* **Aコア（Linux）アプリケーション**:
  [LD_PRELOAD](./docs/architecture/AddInfo_LD_PRELOAD.md) により、`/dev/mem` や UIO への `open`/`mmap`/`munmap`/`read`/`write`/`ioctl` や `poll`/`select`/`epoll`・`O_NONBLOCK` 待機、`/sys/class/uio/*` の動的検出、`/dev/gpiochip*`（`linux/gpio.h` v1/v2 同期 `ioctl`）、I2C/SPI 標準 `read`/`write`（`I2C_SLAVE` / 半二重 SPI）、シリアル通信（`tcsetattr`）、SDカード（`mount`/`umount`）を自動インターセプト。仮想FPGAレジスタやI2C、UART、SPI、CANバスへ透過的にルーティングします。型安全な状態管理機構（`FbbDeviceContext`）により、`dup*` 複製やOSのファイル記述子（FD）リサイクル時にも競合を起こさず自動クリーンアップします。
  > **※ `LD_PRELOAD` の適用境界**: フック対象は**動的リンクされた Linux ユーザー空間アプリケーション**です。静的リンクバイナリ、直接発行される `syscall` 命令、および Linux カーネル空間のデバイスドライバ本体は対象外となります（Mコアのベアメタル／RTOS 向けには、リンク時多態 BSP および `MAP_FIXED_NOREPLACE` による別経路を使用します）。
* **Mコア（ベアメタル/RTOS）アプリケーション**:
  起動時に `libfpgashim.so` のコンストラクタが介入し、[MAP_FIXED_NOREPLACE](./docs/architecture/AddInfo_MAP_FIXED_NOREPLACE.md) を使用して共有メモリを **実機と同じ数値のアドレス（例: `0x40001000`）へホスト仮想空間上で固定マッピング**。実機コードで多用されるポインタ直叩き（`*(volatile uint32_t*)(0x40001000) = value`）を、ホストPC上でセグフォを起こさず透過実行します（詳細は [RTOS/ベアメタルFWエミュレーション](./docs/architecture/AddInfo_RTOS.md) を参照）。
* **高い実機可搬性を担保するヘッダー分離設計 (Host-Environment-Independent Portability)**:
  F-BB環境の構成ヘッダーは、シミュレーション内部パラメータを司る `vfpga_system_config.h` (F-BBインフラ用) と、論理デバイスパスを定義する `vfpga_device_config.h` (ファームウェア用) に分離されています。さらに、ビルドマシンの絶対パスなどのホスト環境依存情報はすべてヘッダーから排除され、CMakeのコンパイル定義 `-DPROJECT_ROOT` として動的に注入されます。これにより、F-BB上で開発・デバッグしたファームウェアコードはホスト側の環境汚染から隔離されており、ソースコードを一切変更せずそのまま実機（Yocto/PetaLinux等）のクロスコンパイラに投入し、実機バイナリとして透過的にビルド・動作させることができます。

> [!NOTE]
> **【設計ノート：実機透過性と Transaction Logger トラッキングの仕様について】**  
> 生のポインタ直叩き（`volatile uint32_t*`）は「ソースコード透過性」を最優先し、シミュレータ専用関数を介さずオーバーヘッドゼロでそのまま透過実行されます。一方、Webダッシュボードの **Transaction Logger**（Transaction & Violation Inspector）ペインでミリ秒単位のアクセス履歴追跡および Read-Only レジスタへの不正書き込み等のアサーション警告（`[PROTOCOL_VIOLATION]`）を行いたい場合は、C-Shim トラッカー関数（`fbb_write_reg` / `fbb_read_reg`）または HAL API を介してアクセスします。開発者は用途に応じて「実機向けソースコード」と「デバッグアクセス解析コード」を自由に選択・併用可能です。

### 3. 異言語・異環境マルチコア（AMP）の机上協調デバッグ

近年主流のヘテロジニアスSoC（Zynq, i.MX等）における、Aコア（Linux/C言語）と Mコア（ベアメタル、FreeRTOS / Eclipse ThreadX、Rust）の協調動作をPC上で再現します。

* **単一IDE（VS Code）での同時ステップ実行**:
  実機では複数のJTAGプローブが必要なマルチコアデバッグも、F-BB上では「ホストPC上の複数プロセス」として動作。VS Code等から両コアに同時にデバッガ（GDB/LLDB）をアタッチし、共有メモリ通信（OpenAMP / RPMsg）のハンドシェイクを机上でステップ実行できます。
* **`remoteproc` ライフサイクル管理**:
  AコアからMコアの起動/停止、およびファームウェアの動的差し替え（ホットスワップ）と状態同期シーケンスを実機さながらに検証できます。

### 4. 異常系テストの自動化 ＆ 強力なメモリ保護（堅牢性検証）

物理基板上では再現が極めて困難なハードウェア異常やメモリ破壊を、ホスト環境の特権を活かして確実に検出・検証できます。

* **意図的なハードウェア異常テスト（カオス障害注入）**:
  DTSやCLIフラグ（`--chaos`）により、「I2Cの通信化け」「DMA転送タイムアウト」「レジスタエラー状態固定」などの偶発的障害をシード値ベースで100%決定論的に再現（シナリオ01d）。FWのフォールバック・リトライ処理をCI/CDで網羅的にテストできます。
* **[C-Shimガードページ](docs/architecture/AddInfo_GuardPage.md)による境界外アクセス検知**:
  `/dev/mem` や UIO で割り当てられた領域の外（DTS未定義のアドレス空間）へアクセスが発生した際、C-Shimが設定するガードページ（`PROT_NONE`）によって瞬時に `SIGSEGV` を発生させ、不正アクセスを安全かつ確実にトラップします。
* **[AddressSanitizer (ASan)](docs/architecture/AddInfo_ASan.md)によるメモリ破壊検知**:
  ヒープ/スタックのバッファオーバーフローを瞬時に検出してスタックトレースを出力。検出エラーはWebダッシュボード上にリアルタイム警告（ポップアップ）されます。

---

## Zynq実稼働FW開発への適用性とQEMUに対する優位性 / 使い分け

「Zynqのボードレス開発なら、AMD公式の PetaLinux + QEMU があるのでは？」──組み込みエンジニアなら誰もが一度はこの疑問を抱きます。しかし、現場で実際にQEMUを使った開発を進めると、すぐに**決定的な3つの壁**に直面します。

1. **PL（FPGA独自回路）の変更に動的追従できない（「#ifdef スタブ」の罠）**
   - QEMU が標準でエミュレートするのは主にプロセッサ（PS）と代表的な既存デバイスです。同一の MMIO アドレスとレジスタ仕様を持つデバイスモデルを別途実装すれば FW を無改変で動かせる場合もありますが、変更した独自 FPGA の RTL をそのままシミュレーションに反映する仕組みは標準ではありません。そのため、手元のカスタム IP に対する開発・結合検証ではスタブ実装やモデル維持のコストが生じやすくなります。
   - ※QEMUとVivadoシミュレータを繋ぐ協調シミュレーション（Co-simulation）も存在しますが、環境構築に数日〜1週間を要し、実行速度も実時間の数万分の一に低下するため、日常的なFWデバッグには実用困難です。
2. **過大な環境構築コストとリソース要求**
   - Vivado + PetaLinux はインストーラーだけで100GB超、展開に200〜300GBのSSD容量を消費します。さらに特定バージョン（Ubuntu LTS）の厳格な一致や32bitライブラリ解決、Yocto/BitBakeビルドでのメモリ不足（16GB RAMではOOM多発、32GB推奨）など、**未経験者がネット情報を頼りに独力構築すると現実的に 3〜5日（24〜40時間）** を消費します。
3. **F-BB によるアーキテクチャ的ブレイクスルー**
   - F-BB は、ターゲットの Verilog 回路を **Verilator** で直接 C++ にコンパイルし、Linux システムコールのフック（`LD_PRELOAD` / `MAP_FIXED`）を介してメモリマップに直結します。
   - **Verilog 回路やレジスタの変更はミリ秒で即座にテスト環境へ反映**され、ファームウェア側には **1行のダミーコード（`#ifdef`）も必要ありません**。実機と全く同一のソースコード・ポインタ直叩きが、軽量な Docker 環境上で数分で即座に動き出します。

詳細なアーキテクチャ比較や使い分けの基準については、以下の追加ドキュメントを参照してください：
- [なぜ Zynq をリファレンスアーキテクチャに選んだのか (AddInfo_WhyZynq.md)](./docs/architecture/AddInfo_WhyZynq.md)
- [Zynq実稼働FW開発への適用性とQEMUに対する優位性 (AddInfo_vs_QEMU.md)](./docs/architecture/AddInfo_vs_QEMU.md)

---

## 前提条件

動作には以下のツールが必要です：

- GCC / G++ (C++17対応推奨)
- CMake 3.12+
- Make
- Python 3.10+
- Node.js 20+ (Dashboard)
- Verilator
- (推奨) [GTKWave](https://gtkwave.sourceforge.net/) (波形デバッグ用)
- (推奨) VS Code + [Dev Containers](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers) 拡張機能

## 統一 CLI ツールキット (`fbb-cli` / `fbb`)

F-BB では、テスト実行、DTS アドレスマップ検査、新規シナリオの雛形生成、サードパーティ製 PPA アドオンペリフェラルのコマンド1つでのインストールを単一コマンド `fbb` に集約しています。環境起動時にパスおよび Tab キー補完機能が自動有効化されます。

```bash
# 1. 全自動テストスイートの実行 (全42シナリオの合否一括判定)
fbb test

# 2. 特定シナリオ・複数シナリオのテスト実行 (あいまいプレフィックス 01, 02 対応)
fbb test 01_standard_uio
fbb test 01 01b 02                      # 複数シナリオの一括バッチ実行
fbb test 01 -b                          # ビルドのみ実行 (--build-only)
fbb test 01 -s                          # ビルドをスキップして即座に実行 (--skip-build)
fbb test 01 -c                          # クリーン＆テスト実行 (--clean)

# 3. 決定論的カオス・障害注入モードでの実行 (--chaos, --seed, --chaos-rate, --chaos-targets, --stall-min, --stall-max)
fbb test 01d_chaos_fault_injection --chaos --seed 12345 --chaos-rate 0.05
fbb test 02_multi_i2c --chaos --chaos-targets i2c,spi
fbb test 01e_axi_contention_audio --chaos --chaos-targets axi_stall --stall-min 8 --stall-max 32 --seed 12345

# 4. Plant-in-the-Loop 厳密ステップ同期モード (--plant-sync realtime|commit|lockstep, --plant-sync-reg, --plant-start-gate)
fbb test ./plugins/<plugin-name>/scenario/<stage> --plant-sync commit --plant-sync-reg STEP_COMMIT --plant-start-gate write

# 5. フルスタック対話型Webラボ＆シミュレータ環境のワンショット起動 (別名: fbb start, 停止: fbb stop / fbb lab --stop)
fbb lab 01
fbb lab 02d_oled_i2c
fbb stop

# 6. ビルド成果物・共有メモリ・一時ファイルの一括削除
fbb clean                               # プロジェクト全体のクリーンアップ
fbb clean 01                            # 特定シナリオのクリーンアップ
fbb clean --cleanall                    # 外部RTOSソースを含む完全クリーンアップ

# 7. シナリオの 32-bit MMIO ベースアドレス・IRQ・レジスタ・I2C/SPIスレーブのツリー視覚化
fbb inspect 01_standard_uio
fbb inspect 02b_multi_spi

# 8. 新しいテストシナリオの雛形（DTS / GTR / C / Verilog / CMake）を自動生成
fbb new my_custom_scenario --target zynq7000
fbb new my_imx_scenario --target imx8mp

# 9. 発見された PPA/DPPA プラグイン・UIペイン一覧の確認
fbb plugin list                         # コンパクト一覧表示（左側固定幅整列）
fbb plugin list -v                      # 詳細表示（実配置パス、シンボリックリンク元、マニフェスト位置）

# 10. プラグインの即時実行マニュアル（Quick-Run Card）と用例表示
fbb plugin man <プラグイン名>             # スクロール不要な1画面実行カードの表示（実パス自動補正）
fbb plugin man <プラグイン名> --all       # README.md 全文をリッチ閲覧（glow 優先、less -R フォールバック）

# 11. プラグイン仕様 (v1.0) の静的検証
fbb plugin validate src/peripherals/official_plugins/solomon_ssd1306

# 12. サードパーティ製 PPA プラグインの1コマンドインストール
fbb plugin install https://github.com/vendor/fbb-plugin-st7789

# 13. 独自開発・Git管理下のプラグインをローカルリンク（npm link ライクな開発者モード）
fbb plugin link /workspaces/my-custom-plugin    # ./plugins/ 配下にシンボリックリンク登録＆自動ビルド
fbb plugin remove my-custom-plugin              # リンクのみ安全に解除（元作業ディレクトリは保護）

# 14. 対話型 GDB デバッグ起動 (DTS/GTR駆動 GDB 拡張 fbb_gdb.py 自動ロード)
fbb debug 01_standard_uio               # Debugビルド＆シミュレータ＆対話型GDB起動
fbb debug 01b --no-build                # 既存ビルドを流用してデバッグ起動
fbb debug 01b -c                        # クリーン後に再ビルド＆デバッグ起動
fbb debug 01b --target-bin ./custom_app # 任意の実行バイナリを指定してデバッグ
fbb debug 01b --server-only             # IDEデバッグ用シミュレーションサーバーのみ起動
fbb debug --stop-server                 # バックグラウンドデバッグサーバーの停止
fbb debug --status                      # 起動中のデバッグサーバー状態・PID表示

# 15. 外部ハードウェア仕様（Verilog等）から config.dts / config.gtr を自動抽出・生成
fbb import my_rtl.v                                 # レジスタ空間を解析しテーブル表示
fbb import my_rtl.v --table                         # レジスタ一覧テーブルを明示表示
fbb import my_rtl.v -o tests/scenarios/my_scenario  # シナリオフォルダに config.dts と config.gtr を一括生成
fbb import my_rtl.v --base-addr 0x43C00000          # ベースアドレスを指定して抽出・生成
fbb import my_rtl.v --device-name my_ip             # デバイス名 / ノードラベルを指定して生成
fbb import my_rtl.v --stdout                        # 生成された DTS/GTR を標準出力へダンプ
```

---

## クイックスタート

> [!NOTE] 実行ディレクトリと環境について
> 以下の操作は、**`git clone` した本リポジトリのルートディレクトリ直下（`FPGA-BoardlessBench/`）** をカレントディレクトリとして実行してください。
> 
> - **Docker / Dev Container をご利用の場合**:  
>   コンテナ起動時から自動的に `fbb` コマンドにパスが通っています（`docker compose` や任意のフォルダ名でマウントした場合でもユニバーサルランチャーにより自動解決されます）。
> - **ネイティブ Linux / WSL2 をご利用の場合**:  
>   リポジトリをクローンしたディレクトリ（例: `cd ~/FPGA-BoardlessBench`）へ移動して実行してください。  
>   （※ `fbb` コマンドを直接呼ぶ場合は `export PATH="$PWD/bin:$PATH"` を設定するか、`./bin/fbb` として実行してください。）

### 1. 全テストの一括実行

環境が正しくセットアップされているか、すべてのシナリオを自動で一括テストします：

```bash
fbb test
```

### 2. 代表シナリオのクイック体験

特定の機能や実践的なデモを最速で体験するための推奨シナリオです：

* **基本ペリフェラル・RTL同期テスト（`01_standard_uio`）:**
  標準 UIO を介したレジスタ R/W と Verilator ハードウェアカウンタの同期を検証します。
  ```bash
  fbb test 01_standard_uio
  ```

* **決定論的カオス・障害注入テスト（`01d_chaos_fault_injection`）:**
  PRNG シードによる 100% 再現可能なハードウェア障害（I2C NACK、SPI ビット反転等）に対する FW の耐障害性・復旧シーケンスをテストします。
  ```bash
  fbb test 01d_chaos_fault_injection --chaos --seed 12345
  ```

* **統合 Web ダッシュボード＆対話シェル体験（`S01_cpp_lfsr_sequencer`）:**
  Web UI 上で GPIO（LED）、Register State Tracer、シリアルコンソールが連動するショーケース環境を起動します。
  ```bash
  ./start_lab.sh tests/scenarios/S01_cpp_lfsr_sequencer/
  ```

> **全42シナリオの一覧・技術対応表**  
> Aコア/Mコア AMP 協調動作、車載 SocketCAN、AXI CDMA 高速転送、HUB75 LED パネルなど、すべての検証シナリオの概要と対応表は、後述の **[提供されているテストシナリオ一覧](#提供されているテストシナリオ一覧)** を参照してください。各シナリオディレクトリ内には図解入りの詳細な `README.md` が用意されています。

### 3. 対話モードとダッシュボードの利用

シミュレーションを維持し、Webダッシュボードや外部端末から状態を確認しながら対話デバッグを行う場合：

```bash
# 特定のシナリオでラボを起動（例：S01_cpp_lfsr_sequencer）
./start_lab.sh tests/scenarios/S01_cpp_lfsr_sequencer/
# または fbb コマンドを使用（どのディレクトリからでもシナリオ名で起動可能）
fbb lab S01_cpp_lfsr_sequencer

# シナリオ固有の追加引数・オプション等を指定して起動（パススルー対応）
# （第2引数以降は対象シナリオの run.sh へそのまま透過伝達されます）
# 例: 外部プラグインシナリオのパスと追加オプションを指定する場合
fbb lab ./plugins/<プラグイン名>/scenario/ [オプション...]
# または: ./start_lab.sh ./plugins/<プラグイン名>/scenario/ [オプション...]
```

起動後、以下の方法でシミュレーション環境にアクセスできます：

- **Webダッシュボード**: ブラウザで `http://localhost:8080` にアクセスしてください。複数モニタ環境向けに各ペインのワンクリック別ウィンドウ化（Pop-out）やサブモニタ用プロファイル（`?screen=monitor2`）にも対応しています。通信はネイティブ WebSocket トランスポートに最適化されており、仮想環境（Docker / WSL2等）の多段プロキシ起因のハンドシェイク遅延を排除し、シミュレータ先行起動時でも接続直後に最新テレメトリが即時同期されます。
- **外部UARTコンソール**: ポート **`3000`**（UART1用）/ **`3001`**（UART2用）で待ち受けています（`nc localhost 3000` や Tera Term 等で接続）。Webダッシュボード側と完全に画面同期され、過去ログのリプレイ機能が有効です。  
  *(※内部の Python PTY ブリッジはポート `2000`〜 でローカルバインドされています)*

### 4. 対話型 GDB デバッグ ＆ IDE (VS Code / Antigravity) ワンクリックデバッグ

実機同様のハードウェアレジスタの観察・操作や、C/C++ アプリケーションのステップ実行が可能です。

* **Antigravity IDE / VS Code でのワンクリックデバッグ (F5):**
  デバッグしたいシナリオの `main.c` や `main.cpp` をエディタで開いた状態で **`F5` キー**（または `Ctrl+Shift+D` で「実行とデバッグ」パネルを開いて実行）を押すだけで、自動的にシミュレータがバックグラウンド起動し、`main()` の先頭でブレークします。
* **CLI からの対話型 GDB デバッグ:**
  ```bash
  fbb debug 01_standard_uio
  ```
* **DTS 駆動 GDB 拡張コマンド:**
  デバッガプロンプト（または IDE のデバッグコンソール）から `fbb-regs`（全レジスタ生値表示）、`fbb-write <reg> <val>`（レジスタ直接書き込み＆リードバック確認）、`fbb-fds`（仮想デバイスFD状態）、`fbb-info`（ボード情報）が即座に利用可能です。
  *(詳細は [GDB / IDE デバッグ活用ガイド](./docs/architecture/AddInfo_GDB.md) を参照)*

### 5. クリーンアップ

ビルド成果物やログを削除して環境をリセットします：

```bash
# 通常のビルド成果物とログのクリーン
./tests/run_tests.sh --clean

# 動的ロードされた外部RTOSソース（FreeRTOS, ThreadX等）も含めた完全クリーン
./tests/run_tests.sh --clean --cleanall
```

## Dockerでの実行

Dockerを使用して動作確認を行うには、以下の2つの方法があります。

### 方法1：使い捨てコンテナで個別のテストを実行する（推奨）
テストを実行するたびに新しく一時的なコンテナを起動する方法です。実行終了後にコンテナが自動削除されます。

```bash
docker compose run --rm --service-ports lab ./start_lab.sh tests/scenarios/01_standard_uio/
```
※ `01_standard_uio/` の部分を実行したいテストシナリオのディレクトリパスに置き換えてください。
※ `--service-ports` オプションにより、Webダッシュボード用のポート（`8080`）および外部UARTクライアント接続用のポート（`3000`（UART1用）, `3001`（UART2用））がホストに転送されます。これにより、ホストPC側のTera Termや `nc` コマンド等から `localhost:3000` や `localhost:3001` に接続して、エミュレートされたファームウェアと直接通信できます。
※ **（注意）初回実行時は、ダッシュボードの自動ビルド（npmパッケージのインストールとビルド）が走るため、起動までに少し時間がかかります。**

### 方法2：常駐コンテナに入ってテストを実行する
コンテナを常に起動しておき、コンテナ内に入って任意のテストスクリプトを繰り返し実行する方法です。

#### 1. 環境の起動
プロジェクトのルートディレクトリで以下のコマンドを実行します。コンテナはバックグラウンドで起動し続けます。これにより、自動的にポート `8080`, `3000`, `3001` がホストにマッピングされます。

```bash
# 初回、または git pull 後に .devcontainer/Dockerfile が更新された場合は --build を付与
docker compose up -d --build
```

> [!TIP] **過去の Docker イメージが残っている場合の注意**
> すでにビルド済みの古いイメージがローカルに残っていると、通常の `docker compose up -d` や `docker compose run` では新しい依存パッケージ（Rust ツールチェーンや `libegl1-mesa-dev` 等）が反映されません。`git pull` 後にテストがツール未検出・ヘッダ未検出で失敗する場合は、`docker compose down && docker compose build --no-cache && docker compose up -d`（VS Code Dev Containers の場合は **`Dev Containers: Rebuild Container`**）でコンテナイメージを再構築してください。

#### 2. コンテナ内でのコマンド実行
コンテナ内に入り、任意のテストシナリオを実行します。

```bash
docker compose exec lab bash
# コンテナ内で実行（例：S01_cpp_lfsr_sequencer）
./start_lab.sh tests/scenarios/S01_cpp_lfsr_sequencer/
```

#### 3. ダッシュボードへのアクセス
ブラウザで `http://127.0.0.1:8080` にアクセスしてください。

#### 4. 終了
以下のコマンドを実行してコンテナを停止・削除します。

```bash
docker compose down
```

### 外部UARTクライアント（Tera Term等）からの接続方法

Node.jsプロキシ経由で外部の端末エミュレータ（Tera Termなど）からコンテナ内のファームウェアと直接通信することができます。

#### 1. ポート転送の準備
* **Docker コマンド（`docker compose up` / `docker compose run`）で起動した場合**:
  自動的にポート `3000`（UART1用）および `3001`（UART2用）がホストPCにマッピングされます。
* **VS Code Dev Containers 内で直接 `./start_lab.sh` を起動した場合**:
  VS Code 画面下部の「Ports (ポート)」タブを開き、「Forward a Port (ポートを転送)」をクリックして手動でポート `3000` と `3001` を登録してください。

#### 2. Tera Term での接続設定
Tera Term を起動し、「新規接続 (New Connection)」ダイアログで以下のように設定します。

* **TCP/IP を選択**
* **Host**: `localhost` (※ `localhost:3000` のようにコロンやポート番号を含めないでください)
* **TCP port#**: **`3000`** (UART1用) または **`3001`** (UART2用)
* **Service**: **`Other`** (※ `SSH` や `Telnet` ではなく、Raw TCPデータを受け付ける `Other` を選択します)

設定後、「OK」をクリックして接続すると、これまでのUARTログが瞬時にリプレイされ、Webダッシュボード側と完全に画面同期された状態で双方向に対話通信が可能になります。

## 提供されているテストシナリオ一覧
F-BB環境には、基本的なペリフェラル操作から高度なマルチコアRTOS協調動作、車載・ロボティクスまで、実際の開発に役立つ様々な検証シナリオが標準で用意されています。各シナリオディレクトリには詳細なドキュメントも含まれています。

### シナリオ命名規則と分類体系 (Scenario Taxonomy & Naming Convention)
F-BB のテストシナリオは、将来の拡張性と責務分離（SoC/ベンダー非依存、学習の純粋性）を維持するため、以下の規約に基づいて厳格に分類・命名されています：
- **アルファベットなし連番 (`01`, `02`, ..., `25`)**: **基盤技術の最小セット検証 (Minimal Baseline Verification)**  
  単機能・最小構成のハードウェア/ドライバ/同期インターフェースのみを分離検証する軽量シナリオ。上位の重厚なスタックを持たず、接続インターフェースそのものの疎通と決定論的挙動をテストします。
- **`P` プレフィックス (`P01`, `P02`...)**: **本格的な実践プロジェクト構成 (Practical Project Integration)**  
  実製品相当の複合スタック（例: `P01_frdmIMX` = 車載4カメラ/Mesa OpenGL ES、`P02_robot_amr_ros2` = 自律移動ロボット/ROS 2/URDF/DiffDrive 等）を統合し、実務で直面する高度なハードウェア/ソフトウェア協調デバッグを検証します。
- **`S` プレフィックス (`S01`, `S02`...)**: **統合機能展示ショーケース (Showcase & Interactive Demo)**  
  Web UI（React 19 / Dockview）、CLI、ダッシュボード等の全機能を網羅した動作デモおよびユーザー体験展示です。
- **特定技術固有プレフィックス（`R` 等）の新設禁止**:  
  特定の技術領域（ROS等）ごとに独自のプレフィックス（`R01`等）を設けることは、カテゴリの乱立を招き拡張性を損なうため禁止としています。あらゆる新技術はまず「基盤技術の最小セット検証（連番）」から着手し、その後「実践プロジェクト（`P`）」へと段階的に昇格させます。

### 1. 基盤技術の最小セット検証（連番: Minimal Baseline Verification）

| シナリオフォルダ | 概要 | 検証対象技術 |
| :--- | :--- | :--- |
| [01_standard_uio](tests/scenarios/01_standard_uio/) | 標準 UIO を介した基本レジスタ R/W とシミュレータ同期の検証 | UIO, `mmap`, Verilator 同期 |
| [01b_uio_irq_interrupt](tests/scenarios/01b_uio_irq_interrupt/) | `/sys/class/uio` 動的検出、`O_NONBLOCK`（`EAGAIN`）、`poll()` + `read()` による UIO 非同期割り込み（IRQ）待機・解除シーケンスの検証 | UIO, IRQ, `eventfd`, `poll`, `O_NONBLOCK`, `/sys/class/uio`, `uio_unmask` |
| [01c_protocol_assertion](tests/scenarios/01c_protocol_assertion/) | C-Shim アクセストラッカーによる Read-Only レジスタへの誤アクセス検知・アサーションログと Transaction Logger のリアルタイム検証 | プロトコル・アサーション, Transaction Logger, `: RO`/`: WO`/`: RW` 属性 |
| [01d_chaos_fault_injection](tests/scenarios/01d_chaos_fault_injection/) | 決定論的シード（PRNG）再現型カオス・障害注入エンジンによる I2C NACK/タイムアウト、SPI ビット反転、UIO タイムアウト、CDMA DecErr、SocketCAN パケットドロップの耐障害性・自動復旧検証 | カオス・障害注入, PRNG 決定論的シード再現, ゼロオーバーヘッド, 耐障害性, 自動復旧 |
| [01e_axi_contention_audio](tests/scenarios/01e_axi_contention_audio/) | AXI バス帯域競合 ＆ PS側 DRAM 可変レイテンシ・カオス注入によるオーディオ FIFO アンダーラン（0.5μs デッドライン違反）の決定論的再現・検証 | AXI4 Master, DRAM ストール, FIFO アンダーラン, デッドライン検証, シード再現 |
| [02_multi_i2c](tests/scenarios/02_multi_i2c/) | 複数 I2C バスへのアクセスと個別デバイスの識別 | I2C バスエミュレーション, `ioctl` |
| [02b_multi_spi](tests/scenarios/02b_multi_spi/) | 同一 SPI バス上に NOR Flash と ADC を混在させたマルチデバイス検証。ダッシュボードからのスライダー操作と仮想 FPGA レジスタへの自動流し込みによる Register State Tracer 連携。 | SPI バスエミュレーション, 全二重 `ioctl`, マルチスレーブ, UIOレジスタマップ, Register State Tracer 連動 |
| [02c_pl_spi](tests/scenarios/02c_pl_spi/) | PL側（RTL）に実装された SPI マスタコントローラピンをシミュレータ経由で仮想 ADC とブリッジ同期させ、ダッシュボードの GPIO (LED) と連動する検証。 | PL-side SPI エミュレーション, UNIXドメインソケット物理ピン変換, GPIO/Pin Array リアルタイム連動 |
| [02d_oled_i2c](tests/scenarios/02d_oled_i2c/) | I2C バス経由での SSD1306 仮想 OLED ディスプレイ（128x64ドット）の追加、および自作の物理基板風 UI とお天気ダッシュボードパターンによる検証。 | I2C バスエミュレーション, `ioctl`, 仮想 OLED (SSD1306), スケーラブル UI, 簡易ビットマップフォントレンダラー |
| [02e_ht16k33_7seg_i2c](tests/scenarios/02e_ht16k33_7seg_i2c/) | 同一 I2C バス上に SSD1306 OLED と Adafruit HT16K33 0.56" 4桁7セグメントLEDを混在配置し、独立 Dockview ペイン・実基板ベクター基板での並列リアルタイム制御および LED 表示カラー切り替え（Red/Green/Yellow/Blue/White）の検証。 | 多重 I2C ペリフェラル, PPA 独立 Dockview ペイン, 7セグメント LED (HT16K33), イタリック傾斜コロン, 動的カラーマッチング |
| [03_uart_console](tests/scenarios/03_uart_console/) | `/dev/ttyPS1` を用いた対話型シリアル通信とエコーバック | UART PTY リダイレクト, termios |
| [04_dev_mem_legacy](tests/scenarios/04_dev_mem_legacy/) | レガシーな `/dev/mem` とマクロ/ポインタを用いた物理メモリ直接アクセス | `/dev/mem` エミュレーション, レガシーコード互換 |
| [04b_dev_mem_violation_legacy](tests/scenarios/04b_dev_mem_violation_legacy/) | レガシーな物理メモリ直叩きにおける境界外アクセスのトラップ（ガードページ/AddressSanitizer）および対話型UARTメニュー選択機能の検証 | /dev/mem エミュレーション, C-Shim ガードページ (PROT_NONE), AddressSanitizer, UART PTY ブリッジ |
| [05_multi_v_files](tests/scenarios/05_multi_v_files/) | 複数ファイルの Verilog モジュールを結合した回路シミュレーション | 複数 Verilog リンク, サブモジュール同期 |
| [06_gpio](tests/scenarios/06_gpio/) | AXI GPIO 互換レジスタによる多チャンネル・双方向の入出力制御および `/dev/gpiochip0`（ABI v1/v2 同期 `ioctl`）検証 | GPIO エミュレーション, チャンネル切替, `/dev/gpiochip*`, `ioctl` |
| [06b_hub75_matrix_64x64](tests/scenarios/06b_hub75_matrix_64x64/) | HUB75E インターフェース経由での 64x64 RGB LED マトリクスパネル（24-bit 12,288バイト共有メモリ）制御、並びに PPA 独立ペイン・アスペクト比固定全画面 / 基板一体化表示切替の検証。 | HUB75 インターフェース, PPA 独立ペイン, 64x64 RGB LED Matrix, 24-bit カラー, シームレスレスポンシブ画面 |
| [06c_hub75_matrix_daisy_chain](tests/scenarios/06c_hub75_matrix_daisy_chain/) | 2枚の HUB75 パネルを横方向に数珠繋ぎ（デイジーチェーン 128x64 解像度・24,576バイト）接続し、複数パネルにまたがる物理シミュレーションやウルトラワイド横スクロールテキストの検証。 | HUB75 デイジーチェーン, 128x64 ウルトラワイド LED ビジョン, クロスパネル描画, トポロジー配線表示 |
| [07_minimum_template](tests/scenarios/07_minimum_template/) | 波形ファイル（vfpga.vcd）出力確認用の最小構成テンプレート | 最軽量シミュレータ設定, VCD 出力 |
| [08_multi_uart](tests/scenarios/08_multi_uart/) | 同時に複数UARTポートを開く `select()` 制御の対話型デモ | 多重 I/O, UART PTY ブリッジ |
| [09_remoteproc_amp](tests/scenarios/09_remoteproc_amp/) | Aコア（Linux）からMコアの起動/停止と FW 動的ロード（ホットスワップ） | `remoteproc`, ホットスワップ, 状態同期 |
| [10_amp_mcore_freertos](tests/scenarios/10_amp_mcore_freertos/) | Mコア側で FreeRTOS を動作させ、タスク間キューによるデータ同期 | FreeRTOS, AMP 協調動作, 共有メモリ |
| [11_amp_mcore_threadx](tests/scenarios/11_amp_mcore_threadx/) | Mコア側で Eclipse ThreadX を動作させ、スレッド間メッセージキュー同期 | ThreadX, AMP 協調動作, 共有メモリ |
| [12_amp_mcore_cmsis-rtos2-freertos](tests/scenarios/12_amp_mcore_cmsis-rtos2-freertos/) | Mコア側で CMSIS-RTOS2 (FreeRTOS実装) を用いた協調デモ | CMSIS-RTOS2, FreeRTOS, AMP |
| [13_amp_mcore_cmsis-rtos2-threadx](tests/scenarios/13_amp_mcore_cmsis-rtos2-threadx/) | Mコア側で CMSIS-RTOS2 (ThreadX実装) を用いた協調デモ | CMSIS-RTOS2, ThreadX, AMP |
| [14_amp_mcore_OpenAMP_baremetal](tests/scenarios/14_amp_mcore_OpenAMP_baremetal/) | ベアメタルでのOpenAMPおよびRPMsg協調動作の検証 | OpenAMP, RPMsg, `libmetal`, 共有メモリ, 仮想IPI |
| [15_amp_mcore_OpenAMP_freertos](tests/scenarios/15_amp_mcore_OpenAMP_freertos/) | Mコア側で FreeRTOS を動作させ、タスク管理下で OpenAMP (RPMsg) を駆動し非同期応答する検証 | FreeRTOS, OpenAMP, RPMsg, `libmetal`, 共有メモリ |
| [16_amp_mcore_Rust_baremetal](tests/scenarios/16_amp_mcore_Rust_baremetal/) | Rustを用いたベアメタルMコアとAコア（Linux）間のレジスタベースAMP協調動作の検証 | Rust (`no_std`), リンク時多態, 共有メモリ, AMP |
| [17_amp_mcore_Rust_embassy](tests/scenarios/17_amp_mcore_Rust_embassy/) | Rust を用いた Embassy 非同期駆動型OSエミュレーションと RTL タイマーポーリングの検証 | Embassy, Rust, `async/await`, RTLタイマー |
| [18_amp_mcore_Rust_rtic](tests/scenarios/18_amp_mcore_Rust_rtic/) | Rust を用いた RTIC リアルタイム割り込み駆動タスクディスパッチの検証（対称設計） | RTIC, Rust, 仮想割り込み (SIGUSR1), 対称設計 |
| [19_acore_sd](tests/scenarios/19_acore_sd/) | Aコア（Linux環境）アプリケーションにおける仮想SDカードマウント・読み書き検証 | システムコールフックエミュレーション, `mount`/`umount` フック, 対話型UARTメニュー, 512MB仮想容量, Text/HEXプレビューア |
| [20_dma_cdma](tests/scenarios/20_dma_cdma/) | Xilinx AXI CDMA IP (`xlnx,axi-cdma-1.00.a`, PG034 Simple-Mode) のレジスタ動作を再現する C++ 機能エミュレーション・エラー検知・完了/エラー IRQ・W1C クリアの検証（FW `memcpy` 不使用） | AXI CDMA, Simple-Mode, C++機能モデル, 自動転送 (`BTT`), 完了/エラー IRQ/W1C, `DMADecErr`/`DMAIntErr`, 部分転送 |
| [20b_mcore_cdma](tests/scenarios/20b_mcore_cdma/) | AMP Mコア (Cortex-M / ベアメタル) から AXI CDMA レジスタ構成を扱う簡易モデル（FW 側 `memcpy` 使用）と `remoteproc` 連携の検証 | AMP, Mコアベアメタル, AXI CDMA 簡易モデル, ゼロコピー DRAM 共有, `remoteproc` 連携 |
| [20c_axi_dma_stream](tests/scenarios/20c_axi_dma_stream/) | PG021 AXI DMA Simple-Mode 機能モデルと Verilator AXI4-Stream RTL（RGB・回転・歪み補正・台形補正・シャープネス・モザイク。RTL 入力側 `s_axis_tready` 1/4 周期ストール付き）を接続し、MCP3208 全8chスライダーリアルタイム連動・IRQ・エラー検知・HDMI Before/After 表示を検証 | AXI DMA (PG021), AXI4-Stream RTL, 入力側バックプレッシャー, 幾何変換・フィルタ RTL, MCP3208 8ch 連動, UIO 完了 IRQ, HDMI Output |
| [20d_udmabuf_dma_stream](tests/scenarios/20d_udmabuf_dma_stream/) | Linux `u-dma-buf` 最小版（静的 DTS 予約 `ikwzm,u-dma-buf`・`/sys/class/u-dma-buf/*`・境界検証付き `open`/`mmap`）＋軽量キャッシュ同期検証（`sync_for_device` / `sync_for_cpu` 漏れ・方向誤り・範囲不整合検知、誤検知ゼロ検証、`Transaction Logger` ライブ可視化、`O_SYNC` / `dma-coherent` 抑止）および対話型ラボ（`GPIO B0〜B7` / UART `1〜8`）を検証 | `u-dma-buf`, 仮想 sysfs, 軽量キャッシュ同期検証, `CACHE VIOLATION` 可視化, AXI DMA (PG021), 対話型ラボ |
| [21_can_socketcan_ecu](tests/scenarios/21_can_socketcan_ecu/) | Linux SocketCAN (`AF_CAN`) 主要 API の透過エミュレーション、車載 ECU テレメトリ配信、および OBD-II 診断プロトコル (PID 0D / 0C) 応答検証 | SocketCAN, 車載 ECU ゲートウェイ, OBD-II / UDS 診断, `0x7DF`/`0x7E8`, CAN Bus Analyzer ペイン |
| [22_ros2_control_minimal](tests/scenarios/22_ros2_control_minimal/) | ロボット制御フレームワーク `ros2_control` の UIO ハードウェア境界および決定論的 1kHz リアルタイム制御ループ（ジッター計測、差動二輪対称閉ループ、E-STOP 即時遮断、プロトコル違反検知、32-bit ラップアラウンド耐性）のゼロインストール検証 | ros2_control, `SystemInterface`, UIO MMIO, 1kHz タイマ割込待機, 双輪エンコーダ, ハードウェア E-STOP, プロトコル・アサーション |
| [23_amp_mcore_sfs](tests/scenarios/23_amp_mcore_sfs/) | Mコア側で協調型スケジューラ SFS 全 5 コンポーネント（SFS / FRCC / FIFO / Matrix / Ring Buffer）を RTL ハードウェアタイマー割り込み（`mcore_irq_out` → `SIGUSR1`）駆動で実行し、Aコア UART 対話コンソールおよび Time-Travel 波形と連動させる検証 | SFS, FRCC, FIFO, Matrix SM, Ring Buffer, RTL ハードウェアタイマー IRQ, AMP 共有メモリ, UART 対話コンソール |
| [24_hdmi_evdev_touch](tests/scenarios/24_hdmi_evdev_touch/) | USB タッチ付き HDMI ディスプレイを想定し、Linux `evdev`（`/dev/input/event0`）最小エミュレーション（`access`/`stat`、最小 `ioctl`、`EAGAIN`、`down`→`move`→`up` の `poll`/`read` 復号、`dup`/`close`）および対話ラボ（`HDMI Output` `Touch: ON` → `/dev/input/event0` → `touch_ctrl0`・クロスヘア BMP 更新）を検証 | `evdev`, `/dev/input/event0`, `struct input_event`, `HDMI Output` `Touch: ON`, 対話型ラボ |
| [25_alsa_audio_pcm](tests/scenarios/25_alsa_audio_pcm/) | HDMI 音声・I2S DAC・USB オーディオを想定し、Linux `ALSA`（`/dev/snd/pcmC0D0p`、`<sound/asound.h>`）再生専用最小エミュレーション（`PVERSION`/`INFO`、`HW_PARAMS` 受理/拒否、`WRITEI_FRAMES`、`write()`、`DELAY`/`STATUS`、`XRUN (EPIPE)` 復旧、`DRAIN`/`DROP`/`dup`/`close`）および対話ラボ（`HDMI Output` `Audio: ON` + `AudioWorklet` 48kHz 再生）を検証 | `ALSA`, `/dev/snd/pcmC0D0p`, `XRUN (EPIPE)`, `AudioWorklet`, `HDMI Output` `Audio: ON`, 対話型ラボ |

### 2. 本格的な実践プロジェクト構成（P プレフィックス: Practical Project Integration）

| シナリオフォルダ | 概要 | 検証対象技術 |
| :--- | :--- | :--- |
| [P01_frdmIMX](tests/scenarios/P01_frdmIMX/) | i.MX95/8MP HAL C++ を使用したOpenGL ES 4カメラ入力と車載マルチカメラ統合検証 | OpenGL ES, HDMIエミュレーション, C++ HAL, 車載4カメラ |
| [P02_robot_amr_ros2](tests/scenarios/P02_robot_amr_ros2/) | 自律移動ロボット (AMR) 向け `ros2_control` ハードウェア境界、双輪差動運動学・2Dオドメトリ、1kHz リアルタイム制御ループ、および 4画面特化型 Web コックピット統合検証 | ros2_control, `SystemInterface`, DiffDriveController, AMR 運動学・オドメトリ, 4画面特化型コックピット, ハードウェア E-STOP |

### 3. 統合機能展示ショーケース（S プレフィックス: Showcase & Interactive Demo）

| シナリオフォルダ | 概要 | 検証対象技術 |
| :--- | :--- | :--- |
| [S01_cpp_lfsr_sequencer](tests/scenarios/S01_cpp_lfsr_sequencer/) | CLI シェルと Web ダッシュボードを統合したショーケースデモ | 統合 Web UI, Dockview, Recharts, CLI |

---

## テストの追加方法

基本的な考え方や各ファイルの役割については、[tests/README.md](tests/README.md) を参照してください。

新しい機能をテストしたい場合は、`fbb new <scenario_name>`（または `tests/scenarios/` 内にディレクトリを作成）を実行し、`config.dts`、`config.gtr`、`CMakeLists.txt`、`run.sh`、`main.c`（必要に応じて `vfpga_top.v` / `rtl.f`）を配置してください。`fbb test` を実行すると全42シナリオ（`01`〜`25`, `P01`, `P02`, `S01`）が自動的に検出・実行されます（※`./tests/run_tests.sh` は `[0-9]*` シナリオを対象とします）。

## 自動回帰テスト・GUI スモークテスト・CI/CD ガイド

F-BB は、通常利用の軽量さ（`dashboard/` や `.devcontainer/Dockerfile` にブラウザ依存を含めない方針）を維持したまま、必要な開発者・CI/CD 環境でのみヘッドレス Chromium（Playwright）による GUI スモークテストを追加実行できます。

### 1. 通常の回帰テスト（ブラウザ不要）
```bash
# 全シナリオ一括回帰テスト
python3 tests/regression_test.py

# 特定シナリオのみ実行
python3 tests/regression_test.py 01_standard_uio 02d_oled_i2c

# Python コード生成器・パーサー等の単体テスト
python3 -m unittest discover -s scripts/tests -v

# F-BB コアのプラグイン隔離検証
./scripts/verify_plugin_isolation.sh
```

### 2. オプショナル GUI スモークテストの導入（初回 1 回のみ）
Playwright は `tests/ui_smoke/requirements-ui.txt` に分離されており、未導入環境では自動スキップされます。また、Docker コンテナ内で一時的にヘッドレス実行するだけのため、**ホスト側（macOS 等）の Chrome から `fbb lab`（`http://localhost:8080`）を開く通常操作には一切影響しません。**

```bash
# Python パッケージと Chromium のインストール（任意・初回のみ）
pip install -r tests/ui_smoke/requirements-ui.txt
python3 -m playwright install chromium

# Linux / CI サーバーで不足ライブラリも同時に入れる場合
python3 -m playwright install --with-deps chromium
```

### 3. GUI スモークテストの実行方法
```bash
# 回帰テスト後にダッシュボード描画チェックも実施（未導入時は自動スキップ）
python3 tests/regression_test.py --ui

# 起動済みまたは一時起動したダッシュボードの描画確認のみ実施
python3 tests/regression_test.py --ui-only

# 単体スクリプトを直接実行（Canvas 更新監視・スクリーンショット保存付き）
python3 tests/ui_smoke/check_dashboard.py \
  --url http://localhost:8080 \
  --watch-frames-ms 1500 \
  --screenshot logs/ui_smoke.png

# シナリオの既存 fbb_layout.json から期待ペイン・待機ファイル・禁止文言を自動導出して検証
python3 tests/ui_smoke/check_dashboard.py \
  --scenario tests/scenarios/P01_frdmIMX \
  --url http://localhost:8080 \
  --strict
```

`check_dashboard.py` は、`Dashboard Render Exception`・`[DPPA Plugin Error]`・未処理 `pageerror`・`console.error` が 0 件であることを検証します（`--watch-frames-ms` 指定時は可視 `<canvas>` 内容の変化も確認）。  
`--scenario` 指定時は、シナリオ配下の `fbb_layout.json` から以下を自動導出して検証します（追加設定ファイルは不要）。
- `● LIVE` 接続状態およびヘッダーのボード名表示（`Loading...` 残留禁止）
- `fbb_layout.json` に定義された各タブの表示
- `hdmiOutput` がアクティブな場合: `/tmp/hdmi_output.bmp` 生成待機、`NO HDMI SIGNAL` 禁止、および HDMI 画像要素の描画確認
- `<canvas>` を持つペリフェラルペインがアクティブな場合: 対象 `/dev/shm/<shm_name>` の待機および非単色（描画済み）確認

対話入力や追加待機が必要な例外シナリオに限り、該当シナリオの `README.md` 内に HTML コメント形式で最小差分を記述できます（GitHub 上では非表示）。
```markdown
<!-- fbb-ui-expect
{
  "uart_send": "2",
  "uart_port": 3000,
  "watch_frames_ms": 3000,
  "expect_text": ["Enter choice"]
}
-->
```
また、`regression_test.py` 側からも `--ui-scenario <dir>` を併用して同じ検証を呼び出せます。  
さらに、通常回帰の速度を維持したまま対話モード・ビルドオプション別ケース（例: `04b` のガードページ警告モーダルと ASan 検出画面）を検証したい場合は、オプトインの `--ui-lab` を使用できます（`README.md` の `<!-- fbb-ui-expect {"cases": [...]} -->` を自動実行します）。
```bash
# 対象シナリオのみ start_lab.sh を自動起動・検証・停止（全ケース実行）
python3 tests/regression_test.py --ui-lab --ui-only --ui-strict 04b_dev_mem_violation_legacy
```

### 4. CI/CD 構築時の注意点
- **環境セットアップ**: 依存インストール後に `python3 -m playwright install --with-deps chromium` を実行してください（`~/.cache/ms-playwright` をキャッシュすると実行時間を短縮できます）。
- **`--ui-strict` を必ず指定**: 既定では Playwright / Chromium 未導入時に自動スキップ（終了コード `0`）となるため、CI/CD で検証漏れを防ぐには `python3 tests/regression_test.py --ui --ui-strict` または `check_dashboard.py --strict`（未導入時に終了コード `2`）を使用してください。
- **共有メモリ（`/dev/shm`）確保**: Docker 上で実行する場合は `--shm-size=512m` 等の十分な共有メモリを確保してください（`.devcontainer/devcontainer.json` は設定済み）。`check_dashboard.py` 側でも `--disable-dev-shm-usage` を付与しています。
- **ARM64（`aarch64`）環境**: `google-chrome` ではなく Playwright 管理の `chromium` を使用してください。
- **GPU なし環境での WebGL**: ソフトウェアレンダリング（SwiftShader）用フラグは `check_dashboard.py` に組み込み済みです。
- **失敗時の切り分け**: `--screenshot` で保存した PNG や `logs/dashboard_ui_smoke.log` を CI アーティファクトとしてアップロードすると、表示崩れや初期化エラーの調査が容易になります。
- **外部 ESM ペインの静的検証併用**: 動的ロードされる外部ペイン（`panes/*/index.js`）を変更した際は、`node --check` に加えて ESLint `no-undef` 検証を併用してください。

## F-BBにおけるデバイスツリー（config.dts）とGTR（config.gtr）の立ち位置と仕様

### Linux標準DTSの完全維持と仮想レジスタ定義GTRの分離
F-BBでは、ハードウェアトポロジーを定義する `config.dts` と、仮想ハードウェア・シミュレータ設定を定義する `config.gtr` を明確に二層分離（ADR #015）しています。
- **`config.dts` は標準 Device Tree 構文に準拠**: 独自拡張プロパティを含まず（仮想レジスタ契約は `config.gtr` へ分離）、実機（Yocto / PetaLinux / Vivado）向け DTS との共有・差分管理が容易です。
- **`config.gtr` でシミュレータに必要な仮想レジスタ契約を定義**: `/include/ "config.dts"` およびノード参照構文（`&label { registers = ...; };`）を用いて、DTS と同一の文法（Overlay セマンティクス）のままレジスタマップ仕様を結合します。
- 独自DTSをやめてGTRを採用したアーキテクチャ上の必然性や、SystemRDL等の既存業界標準規格とのドメイン比較・トレードオフの詳細については、**[なぜ F-BB は GTR を採用したのか (AddInfo_WhyGTR.md)](./docs/architecture/AddInfo_WhyGTR.md)** を参照してください。

## デバッグ支援・GUI・拡張機能コンポーネント

F-BBは、コアとなる透過エミュレーション層に加えて、開発効率を最大化する多彩な可視化・デバッグコンポーネントを標準搭載しています。

- **マルチデバイス・マルチバス対応**: 複数のI2Cバスの個別識別や、UART通信のPTYリダイレクト（TCPブリッジ経由でのコンソール対話）、SoC規模（最大118本、DTS の `ngpios` / `xlnx,gpio-width` 指定に応じた動的 UI 表示対応）の双方向GPIOエミュレーション、および車載 SocketCAN 透過通信をサポートします。
- **RTL統合シミュレーション**: [Verilator](./docs/architecture/AddInfo_verilator.md) を用いた高速なRTLシミュレーション（`rtl.f` ファイルリスト対応、`: WO` ストローブ自動クリア、非ゼロRTLリセット同期）をサポートし、共有メモリ経由でレジスタ値を同期します。さらに汎用 **Plant-in-the-Loop ブリッジ**（`FbbPlantBridge` / `/tmp/fbb_plant_io.sock`、`plant_pwm_o` / `plant_out_bus` / `plant_in_bus` ポートの SFINAE 自動検出）および C-Shim の `mmap64` インターセプトにより、外部物理プラントプロセスとサイクル同期して動作します。
- **Webダッシュボード**: Webベースのインターフェース（ポート 8080）を介して、レジスタやGPIOの入出力状態をリアルタイムで監視・操作できます（他レジスタと競合しないアトミックな4バイト局所書き込みにより、ファームウェア実行中も非侵襲にGPIO入力注入が可能。また `mmio:write` による外部プラグイン・シミュレータからの汎用MMIO書き込みブリッジを完備）。VS Codeライクなドッキングレイアウト（Dockview）を採用し、閉じたペインの復元や外部プラグインペインの選択ができる **2 階層アコーディオン型 `+ Add Pane` メニュー（`Built-in` / `Local / Scenario` / `Plugins`、フィルタ検索・`ACTIVE` バッジ・`Save Layout` 展開状態永続化対応）** や、ペリフェラル未接続時の **`Virtual Peripheral View` スタンバイ画面**、レジスタの変化履歴を可視化する **Register State Tracer**、GTRサブグループ定義（`/* Control */`, `/* Registers */`）に基づく論理カード分割と二重スクロールを排除したレスポンシブな **Register Monitor**、車載通信を可視化・操作する **CAN Bus Analyzer**、および `fbb-plugin.json` / `board.svg` に基づく **汎用ペリフェラルビュー (`GenericPeripheralPane`)** を備えています。デフォルトで 1:1 実基板ベクター画像 (`[PCB Board]`) を表示し、50%〜400% のズーム操作時にマウスのクリック＆ドラッグによる自由な視点移動（パンニング）に対応しています。（※提供される全15種類のペインの詳細な機能・操作方法・キーボードショートカットは、[dashboard/README.md](dashboard/README.md#デフォルトペイン一覧操作リファレンス-built-in-panes-reference) を参照してください）。
  さらに最新の **DPPA (Dashboard Pane Plugin Architecture)** と **ハイブリッド・マルチスクリーン構成** により、以下の高度なマルチモニタコックピット機能を提供します：
  * **ワンクリック・ポップアウト (Pop-out to separate window)**: 各タブ右上の切り離しアイコンから、React 19 `createPortal` を介して子ウィンドウへ瞬時にペインを切り離し可能。親画面のステートやダークテーマスタイルを完全維持したまま別モニタへ配置できます。
  * **マルチモニタ別レイアウト永続化 (`?screen=<id>`)**: サブモニタ専用 URL（例: `http://localhost:8080/?screen=monitor2`）により、モニタごとに独立したペイン配置（`fbb_layout_<screen>.json`）を保存・自動復元。
  * **単体全画面表示 (`?pane=<id>`)**: プロジェクター投影や専用ディスプレイ用に枠のない単一ペイン全画面モード（例: `?pane=peripheral_ssd1306`）を提供。
  * **画面間ゼロオーバーヘッド同期 (`BroadcastChannel`)**: サーバー負荷ゼロで、複数画面間でUI状態（Tracer非表示キー等）をリアルタイムに相互同期。
  * **標準レジスタ/GPIO監視画面 (例: `S01_cpp_lfsr_sequencer` シナリオ)**
    ![FPGA-BoardlessBench (F-BB) Dashboard](docs/assets/dashboard.png)
- **HDMI プレビュー出力エミュレーション**: DRM/KMS 経由での物理モニターへの出力と、ダンプファイル（`/tmp/hdmi_output.bmp`）を介したダッシュボード上へのリアルタイムプレビューに対応しています。ホスト環境と実機評価ボード環境を同一コードで透過的にサポートし、ダッシュボード上でピクセル等倍〜1600%のズーム・スクロール操作が可能です。
- **波形デバッグサポート**: シミュレーション中の全信号を VCD 形式で出力。GTKWave 等の波形ビューアを用いて、ハードウェア内部のタイミング詳細をデバッグ可能です。
  ![GTKWave Waveform](docs/assets/gtkwave.png)

## 関連プラグイン一覧 (Ecosystem Plugins)

F-BB 本体を改変することなく、`fbb plugin install`（またはローカル開発時は `fbb plugin link`）と PPA / DPPA 機構で接続できる独立プラグイン群です。

| プラグイン | 概要 | 主な利用境界 / 特徴 |
| :--- | :--- | :--- |
| **[SoundLab-FBB](https://github.com/sirosiro/SoundLab-FBB)** | Verilog RTL で実装した 48 kHz ステレオ固定小数点 Audio DSP フィルタ（Drive / 1 次 IIR LPF / Bitcrusher / Delay / 非破壊 Bypass）を実機透過 FW から制御し、定量・聴感の両面で評価するプラグイン。 | `u-dma-buf`, PG021 AXI DMA, 最小 `ALSA` → `AudioWorklet`, Bode 線図 / スイープ / SQNR・THD 計測, Ollama 解析 |
| **[GridAligner-FBB](https://github.com/sirosiro/GridAligner-FBB)** | レンズ補正先行（Brown-Conrady `k1/k2/k3`）・キーストーン・`9×9` メッシュ・双線形補間・非破壊バイパスを `256×256` Verilator RTL 上で実行する画像幾何補正プラグイン。 | `u-dma-buf`, PG021 AXI DMA, `evdev` タッチ入力, メッシュエディタ DPPA ペイン |
| **[SpaceGuidance-FBB](https://github.com/sirosiro/SpaceGuidance-FBB)** | 2D / 3D 軌道追従から 6-DoF ドッキング・外乱復帰までを扱う自律宇宙探査・軌道ガイダンス制御プラグイン（全 5 ステージ＋FDIR スコアカード）。 | `FbbPlantBridge`, 3D WebGL Orbit Viewer（Three.js）, コードエディタ & Ollama 連携 |
| **[RetroCoreTracer-FBB](https://github.com/sirosiro/RetroCoreTracer-FBB)** | Z80 CPU RTL の命令実行をバックステップ付きで可視化するビジュアルトレーサー・プラグイン（バス活動強調、レジスタ / スタック / メモリ / ブレークポイント監視）。 | `raw_pins` PPA デーモン, 複数 DPPA デバッグペイン（`Bus Glow` / ステップ実行） |

```bash
# 例: GitHub から導入して一覧確認
fbb plugin install https://github.com/sirosiro/SoundLab-FBB
fbb plugin list
```

## プラグイン開発ガイド (PPA & DPPA Plugin Guide)

F-BB は、ハードウェア側（ペリフェラルエミュレータ）と UI 側（Web ダッシュボードペイン）の双方において、**既存コードを1行も改変せず、ダッシュボードの再ビルド（`npm run build`）も一切行わずに機能拡張できる「完全なプラグ＆プレイ（Zero-Touch / リビルド不要）」** アーキテクチャを標準搭載しています。

### 1. PPA (Peripheral Plugin Architecture) の開発手順

物理・仮想ペリフェラル（I2C, SPI, UART 等のセンサー、ディスプレイ、メモリ）は、Python 実行系や C-Shim を書き換えることなく誰でも追加・流通させることができます。

#### ディレクトリ構成
プラグインリポジトリまたはローカルフォルダを作成します：
```text
my_sensor_plugin/
├── fbb-plugin.json      # プラグインマニフェスト（必須）
├── my_sensor.cpp        # C++ エミュレータソース（または my_sensor.py）
├── board.svg            # [任意] 基板ベクター外形図（ダッシュボード実寸表示用）
└── panes/               # [任意] 専用の DPPA 動的ペイン（legacy 単一ペイン pane/ も互換サポート）
    └── MySensorPane.js
```

#### ① マニフェスト (`fbb-plugin.json`) の定義
マニフェストにはプラグイン情報に加え、PPA 仕様バージョン（`schema_version: 1`）を明記します（コントローラが自動検証し、スキーマ違反や未サポートのバージョンをフェイルファーストに検出します。なお、外部 PPA デーモンを持たない **DPPA 専用ペイン／シナリオ型プラグイン** は `peripherals` を省略し、`panes` または `commands` のみを定義する形式にも対応しています）：
```json
{
  "schema_version": 1,
  "name": "fbb-plugin-my-sensor",
  "vendor": "Acme Corp",
  "version": "1.0.0",
  "commands": [
    {
      "desc": "Launch Interactive Sensor Demo Lab",
      "cmd": "fbb lab {PLUGIN_DIR}/scenario/"
    }
  ],
  "peripherals": [
    {
      "bus": "i2c",
      "compatible": "acme,my-sensor",
      "binary": "fbb_my_sensor",
      "default_args": ["--socket", "{socket_path}"],
      "ui_widget": {
        "title": "Acme 3-Axis Accel Sensor",
        "board_svg": "board.svg",
        "controls": [
          { "type": "slider", "name": "accel_x", "label": "X-Axis (g)", "min": -2.0, "max": 2.0, "default": 0.0 }
        ]
      }
    }
  ]
}
```

#### ② C++ エミュレータの実装
`src/peripherals/common/` に配置された共通基底クラス（`I2cSlave`, `SpiSlave`, `UartDevice`）および CLI パーサー（`fbb::PluginCLI`）をインクルードして実装します。
```cpp
#include "i2c_slave.hpp"
#include "cli_helper.hpp"

class MySensor : public I2cSlave {
public:
    MySensor(uint8_t addr) : I2cSlave(addr) {}
protected:
    void onWrite(const std::vector<uint8_t>& data) override { /* マスターからの書込処理 */ }
    std::vector<uint8_t> onRead(size_t length) override { return { 0x12, 0x34 }; }
};

int main(int argc, char* argv[]) {
    fbb::PluginCLI cli("My Sensor", "Acme Accelerometer Emulator");
    auto opt = cli.parse(argc, argv);
    if (opt.show_help || opt.socket_path.empty()) return opt.show_help ? 0 : 1;
    MySensor dev(0x68);
    return dev.start(opt.socket_path) ? 0 : 1;
}
```

#### ③ ワンコマンド導入（Zero-Touch Auto-Builder）と利用フロー

外部の PPA / DPPA プラグインは、以下の標準手順で導入・確認・起動できます（URL やプラグイン名は対象のリポジトリに合わせて任意に読み替えてください）：

```bash
# 1. リポジトリへのアクセス疎通確認
curl -s -I <プラグインのGitリポジトリURL>

# 2. プラグインのインストール（自動クローン & Zero-Touch 自動コンパイル）
fbb plugin install <プラグインのGitリポジトリURL>
# （例: fbb plugin install https://github.com/vendor/fbb-plugin-my-sensor）

# 3. インストール済みプラグイン & UI ペインの認識確認
fbb plugin list

# 4. プラグイン同梱のシナリオを起動（シナリオが含まれる場合）
fbb lab ./plugins/<プラグイン名>/scenario/
# （例: fbb lab ./plugins/fbb-plugin-my-sensor/scenario/）
```
**出力例：**
```text
🔌 Scanning F-BB Plug-and-Play Architecture (PPA 5.1 & DPPA v1.0) Plugins & Panes...
------------------------------------------------------------------------------------------------------------------------------
Type   | Schema | Bus    | Status          | Plugin Name                  | Compatible / Target      | UI Title / Details        
------------------------------------------------------------------------------------------------------------------------------
Hybrid | v1     | i2c    | Ready (Binary)  | fbb-plugin-adafruit-ht16k33  | adafruit,ht16k33-red     | Adafruit 4-Digit 7-Segment
Hybrid | v1     | i2c    | Ready (Binary)  | fbb-plugin-generic-hub75-mat | generic,hub75-matrix64x6 | HUB75 64x64 RGB LED Matrix
Hybrid | v1     | uart   | Ready (Binary)  | fbb-plugin-generic-uart-loop | uart_loopback            | UART Loopback Diagnostic D
Hybrid | v1     | i2c    | Ready (Binary)  | fbb-plugin-microchip-at24c02 | atmel,24c02              | AT24C02C I2C EEPROM       
Hybrid | v1     | spi    | Ready (Binary)  | fbb-plugin-microchip-mcp3208 | microchip,mcp3208        | MCP3208 12-Bit SPI ADC    
Hybrid | v1     | i2c    | Ready (Binary)  | fbb-plugin-solomon-ssd1306   | solomon,ssd1306          | SSD1306 OLED Display (128x
Hybrid | v1     | spi    | Ready (Binary)  | fbb-plugin-winbond-w25q128   | winbond,w25q128          | Winbond W25Q128 SPI Flash 
------------------------------------------------------------------------------------------------------------------------------
Total discovered plugins: 7 (PPA: 0, DPPA: 0, Hybrid: 7)
```
※ Python スクリプト（`binary: "my_sensor.py"`）で実装した場合は、コンパイル不要で直接実行されます。

#### ④ プラグイン実行マニュアル（`fbb plugin man`）の仕様と表示ルール

プラグインを導入した開発者やユーザーが、GitHub の README を確認しに行ったり環境差異によるパスの書き換えに迷うことなく、ターミナルから即座にシナリオやツールを実行できるようにするため、`fbb` CLI にはマニュアル閲覧機能（`fbb plugin man`）が統合されています。

```bash
# 1. プラグインの即時実行カード（Quick-Run Card）を表示
fbb plugin man <プラグイン名>
# （例: fbb plugin man space, fbb plugin man rct）

# 2. プラグインの全ドキュメント（README.md）を安全に閲覧（glow 優先、less フォールバック）
fbb plugin man <プラグイン名> --all
```

##### 1. Quick-Run Card（1画面チートシート）の設計思想
* **画面外スクロールの防止**: 長大な `README.md` で重要なコマンドがターミナル画面外へ流れてしまうのを防ぎ、1画面（15〜20行程度）に収まる即時実行カードとして出力します。
* **動的パス補正（Path Interpolation）**: コマンド内の `{PLUGIN_DIR}` や相対パスは、現在の実行環境（`/workspaces` や `~/.fbb/plugins`）の物理絶対パスへ自動置換されます。ユーザーは表示されたコマンドをそのままコピー＆ペースト（またはクリック）するだけで実行できます。
* **ターミナル Markdown ビューアー（`glow`）の優先統合**:
  Docker 環境に統合された `glow` コマンドを最優先で使用し、Markdown の見出し、コードブロックのシンタックスハイライト、表組、引用ブロックを美しく整形して内蔵ページャー（`glow -p`）で表示します。`glow` が未導入の環境では自動的に `less -R` へフォールバックし、端末を乱さず安全に閲覧できます。

##### 2. コマンド情報の自動探索ルール（4段階カスケード）
特定のプラグイン固有の処理を設けることなく（プラグイン完全隔離原則の遵守）、以下の優先順位で汎用的にコマンド情報を解決します：

| 優先度 | 取得ソース | 仕様と動作 |
| :---: | :--- | :--- |
| **優先度 1**<br>*(推奨規格)* | `fbb-plugin.json` の<br>`"commands"` 配列 | マニフェストに定義されたラベルと実行コマンドを展開します。<br>`{PLUGIN_DIR}` を記述することで、環境に合わせた実パスへ自動展開されます。 |
| **優先度 2** | `USAGE.md` / `MANUAL.md` | プラグイン直下に軽量マニュアルが存在する場合、その中の ````bash ```` ブロックからコマンドと直前コメント（説明文）を自動抽出します。 |
| **優先度 3** | `scenario/` フォルダ自動検出 | プラグイン内に `scenario/` または `scenarios/` が存在する場合、含まれる各テストシナリオ用の `fbb test` や `fbb lab` コマンドを自動生成します。 |
| **優先度 4** | `README.md` 自動抽出 | 上記が存在しない場合、`README.md` 内のコードブロックから `fbb` や `start_lab.sh` コマンドを自動抽出し、環境パスに合わせて整形します。 |
| **フォールバック** | ハードウェア・DTS情報 | シナリオを持たない単体ペリフェラル（I2C/SPIセンサ等）の場合は、DTS `compatible` や接続バス規格を表示し、`--all` による詳細閲覧を案内します。 |

##### 3. `fbb-plugin.json` への `"commands"` の記述フォーマット
プラグイン作者は、`fbb-plugin.json` に以下のように `"commands"` を定義することで、ユーザーに最適な実行コマンドを案内できます：

```json
{
  "schema_version": 1,
  "name": "fbb-plugin-my-game",
  "version": "1.0.0",
  "commands": [
    {
      "desc": "Stage 1: Basic Line Tracking Tutorial",
      "cmd": "fbb lab {PLUGIN_DIR}/scenario/01_line_trace"
    },
    {
      "desc": "Run Automated RTL End-to-End Test",
      "cmd": "fbb test {PLUGIN_DIR}/scenario/"
    }
  ],
  "peripherals": [ ... ]
}
```

##### 4. 開発者・学習者向けの段階別サポート（Light User vs Heavy User）

プラグインの利用形態は、「スクリプトを微調整してアルゴリズム学習や制御を楽しみたいライトユーザー（学習者）」から、「Verilog RTL や Device Tree、C++ デーモンを細部までカスタマイズしたいヘビーユーザー（組み込み・FPGAエンジニア）」まで多岐にわたります。F-BB ではどちらのユーザー層に対しても一貫した開発体験（DX）を提供します：

* **ライトユーザー（学習者）向け体験**:
  - `fbb plugin install` で導入したプラグインであっても、`fbb plugin man <名前>` を実行すれば、シナリオ内の制御スクリプト（Python や C 言語）を自動検出し、`$ code <スクリプトの絶対パス>` の形式で直接案内します。
  - VS Code のターミナルからワンクリック（またはコピペ）するだけで即座にスクリプトがエディタで開き、隠しディレクトリ（`~/.fbb`）を探し回る手間がなくなります。
* **ヘビーユーザー（RTL / C++ 開発者）向け体験**:
  - 自身のリポジトリ作業ディレクトリ（例: `/workspaces/my-custom-plugin`）で Git バージョン管理を行いながら開発できるよう、`fbb plugin link <パス>` を提供します（`npm link` ライクなシンボリックリンク登録機構）。
  - リンク時に自動ビルド（PPA Auto-Builder）が走り、すぐに F-BB のエコシステムに組み込まれます。
  - 開発終了時やリンク解除時の `fbb plugin remove <名前>` は、シンボリックリンクのみを安全に解除し、作成したオリジナルのソースコードや Git 履歴を 100% 確実に保護します。

---

### 2. DPPA (Dashboard Pane Plugin Architecture) の開発手順

ダッシュボードに専用の計測器や操作卓（例: 3Dビュー、専用波形、カスタムコンソール）を追加する場合、**ダッシュボードを一切リビルド（`npm run build`）することなく、ブラウザのリロード（F5）だけで即座に反映** できます。

#### ① シナリオ配下にペイン（`.js`）を配置
テストシナリオフォルダ配下の `panes/` に単一の JavaScript ファイルを配置します：
```text
tests/scenarios/my_scenario/
├── config.dts
├── main.c
└── panes/
    └── CustomMonitorPane.js    # 置くだけで即有効化！
```

#### ② ペインの実装 (Native ES Module)
ホストが提供する `window.FBB`（`apiVersion: 1`）から React やフックを参照してコンポーネントを記述します。`minApiVersion` をエクスポートすることで、互換性のない環境での読み込みを未然に防止（フェイルファースト検査）できます（npm install もビルドツールも不要です）：
```javascript
// tests/scenarios/my_scenario/panes/CustomMonitorPane.js
export const minApiVersion = 1; // DPPA API v1 準拠宣言

const { React, hooks: { useState, useEffect }, useDashboard } = window.FBB;

export default function CustomMonitorPane() {
  const { connected } = useDashboard();
  const [val, setVal] = useState(0);

  return React.createElement(
    'div',
    { style: { padding: '16px', background: '#0b0f19', color: '#38bdf8', height: '100%' } },
    React.createElement('h3', { style: { color: '#4ade80' } }, '🚀 Custom Live Monitor'),
    React.createElement('p', null, `Status: ${connected ? 'Connected' : 'Offline'}`),
    React.createElement('button', {
      onClick: () => setVal(v => v + 1),
      style: { background: '#2563eb', color: '#fff', border: 'none', padding: '6px 12px', borderRadius: '4px', cursor: 'pointer' }
    }, `Value: ${val}`)
  );
}
```

#### ③ 動作確認
ブラウザでダッシュボード（`http://localhost:8080`）を開いてリロードするだけで、「+ Add Pane」メニューの `Plugins`（または `Local / Scenario`）セクションに `Custom Monitor Pane` が自動出現します。
※ Dockview のマルチ画面ポップアウト（`createPortal`）や別モニタへの子ウィンドウ切り離しも自動でサポートされます。

---

## プロジェクト構成

- `bin/`: 統合 CLI エントリポイント (`fbb`)
- `src/include/`: 共通ヘッダー・統一 CLI パーサー (`cli_helper.hpp`)
- `src/shim/`: システムコールインターセプト層（自動生成）
- `src/rtl/`: Verilogソースファイル（スケルトンは自動生成）
- `src/sim/`: Verilator用C++シミュレーションラッパー
- `src/controller/`: Pythonバックエンド管理（共有メモリ初期化、RTL同期、UARTブリッジ制御、PPAプラグイン自動検出）
- `src/peripherals/`: 周辺デバイス共通基底クラス（`common/`）および公式プラグイン群（`official_plugins/`）
- `dashboard/`: Webダッシュボードサーバー (Node.js) および React 19 UI (`client/`)
- `docs/`: アーキテクチャ設計書、ADR 補足、各種ガイド (`architecture/`), 過去の仕様書 (`history/`)
- `tests/scenarios/`: 各プロジェクト（シナリオ）ごとのテスト一式
  - `config.gtr`: 仮想レジスタ仕様契約 (General Tree Registers)
  - `config.dts`: Linux標準デバイスツリー定義 (Device Tree Source)
  - `vfpga_top.v`: 回路実装（任意。ない場合は自動生成スケルトンを使用）
  - `rtl.f`: 追加 RTL ソース／インクルードパス指定ファイルリスト（任意）
  - `main.c` / `main.cpp`: テスト用ファームウェア (C/C++両対応)
- `scripts/`: 生成スクリプトおよびユーティリティ
  - `gen_vfpga.py`: コード自動生成 CLI エントリポイント
  - `vfpga/`: 生成エンジンコアパッケージ（データモデル、GTR/DTSパーサー、各種ジェネレータ、Cテンプレート）
  - `fbb_ollama.py` / `ollama_chat_mcp.mjs`: ローカル Ollama 純正 `/api/chat` クライアントおよび軽量 MCP ブリッジ
- `.agents/` / `.antigravity/`: エージェント開発規約・ローカル MCP 設定テンプレート

## 言語統計とフルスタック構造

F-BBは、ハードウェア記述言語（RTL）から、低レイヤーのシステムコール割り込み（Shim/C言語）、シミュレータコア（C++）、制御ロジック（Python）、最上層のWebダッシュボード（JavaScript/React）、そしてMコア向けの組み込み言語（C言語/Rust）にいたるまで、極めて広範なレイヤーを網羅した「フルスタック」な設計となっています。

### 言語別統計とコード規模（`cloc` 計測結果）

ビルド成果物（`build`, `dist`, `obj_dir`）、外部パッケージ（`node_modules`）、自動生成ファイル（`src/rtl`, `src/shim`, `src/sim`）、および一時ファイルを除外し、`./tests/run_tests.sh --clean --cleanall` によって動的取得される外部 RTOS・スケジューラ（FreeRTOS, ThreadX, CMSIS_5, simple-functions-scheduler 等）を除外したリポジトリ全体の静的ソースコードを `cloc` (Count Lines of Code v1.90) にて計測した結果です。

F-BB 独自のプロジェクトコードのみ（`--cleanall` 時）で**実プログラムステップ数（Pure Code） 64,921 行 (約 64.9k LOC)**、総行数 **80,887 行**（全 471 ファイル）で構成されています。

> **Project Scale Summary (`cloc` 計測値):**
> - **Pure F-BB Code (F-BB独自コードのみ / `--cleanall`・生成物 `src/{rtl,shim,sim}` 除外時):** **64,921 Lines of Code** *(総行数 80,887行 / 471ファイル / コメント 5,297行 / 空行 10,669行)*
> - **主要言語構成:** *(Markdown/Doc: ~15.4k LOC, C/C++: ~14.5k LOC (全シナリオFW/PPA/シミュレータ基盤), JSX: ~10.5k LOC, JSON: ~8.4k LOC, Python: ~7.5k LOC, JavaScript: ~3.9k LOC, Verilog: ~1.6k LOC)*

| 言語分類 (cloc) | 拡張子 | ファイル数 | 空行 (Blank) | コメント (Comment) | 実コード (Pure LOC) | 総行数 (Total Lines) | 主な構成要素と役割 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **Markdown** | `.md` | 143 | 5,415 | 0 | **15,432行** | **20,847行** | システム仕様書、ADR、初学者学習ロードマップ、全42シナリオREADME/ADVANCED仕様書、PPA 開発ガイド |
| **JSX** | `.jsx` | 23 | 789 | 330 | **10,456行** | **11,575行** | Vite + React 19 UI（Dockview, DPPA `paneRegistry.jsx` 階層化 `+ Add Pane`, `PersistentPanelHost.jsx`, `PopoutWindow.jsx`, `DockHeaderActions.jsx` 同一ウィンドウ最大化, Recharts, AMR 4特化型コックピットペイン, `TransactionLoggerPane.jsx` 各種診断ペイン, HDMI `evdev` Touch 入力・`AudioWorklet` 再生トグル＆`lastRenderedAudioRef` / `audioPlayerStats` レイテンシ計測公開） |
| **JSON / Manifest** | `.json` | 40 | 0 | 0 | **8,412行** | **8,412行** | PPAペリフェラルマニフェスト (`fbb-plugin.json`)、ボード構造メタデータ、AMR ロボット定義 (`amr_manifest.json`)、全シナリオレイアウト契約 |
| **Python** | `.py` / CLI | 28 | 1,188 | 2,182 | **7,473行** | **10,843行** | 統合 CLI (`bin/fbb`), GTR/DTSパース・診断エンジン (`DTSParserError`)、Verilog逆生成 (`importer_verilog.py` / `emitter_gtr.py`)、コード自動生成（`u-dma-buf`・`evdev`・`ALSA` 対応含む）、GDB 拡張自動生成、PPA プラグイン自動起動、ローカル LLM 連携 (`fbb_ollama.py`)、Playwright UI 検証 |
| **C** | `.c` | 42 | 1,038 | 658 | **6,813行** | **8,509行** | 全シナリオ FW（SFS 連携 M コア・`20c`・`20d`・`24`・`25` 含む）、エミュレータデーモン |
| **C++** | `.cpp` | 24 | 939 | 976 | **5,909行** | **7,824行** | PPA ペリフェラルプラグイン実装、Scenario 22 & P02 AMR ros2_control ハードウェア層・運動学エンジン |
| **JavaScript** | `.js` / `.mjs` | 5 | 359 | 144 | **3,855行** | **4,358行** | ダッシュボード WebSocket サーバー（`dashboard/server.js`）、汎用MMIO・SHM バイナリ I/O (`GET /api/shm/read`, `POST /api/shm/write`)・`input:evdev` 入力中継・`audio:pcm`/`audio:stats` 配信（FW 再起動検知含む）・プラグインメタデータ配信・トレース履歴 API、マルチコア/RTLライフサイクル管理、マルチスクリーンレイアウト永続化 API、Ollama MCP ブリッジ (`scripts/ollama_chat_mcp.mjs`) |
| **C/C++ Header** | `.h` / `.hpp` | 46 | 241 | 350 | **1,776行** | **2,367行** | 統一 CLI パーサー (`cli_helper.hpp`)、デバイス共通ヘッダー、レジスタ定義、SFINAE特性 (`sim_traits.h`)、Shimマクロ、Mコア BSP、hardware_interface 互換層 |
| **Verilog** | `.v` / `.sv` | 26 | 176 | 257 | **1,583行** | **2,016行** | シミュレーション対象の FPGA ハードウェア記述 (RTL: ハードウェアタイマーIP, AXI オーディオDMA, AXI4-Stream 画像フィルタ/幾何変換・XOR IP, タッチ/音声状態レジスタ IP, PWM/QEI/E-STOP回路含む) |
| **Bourne Shell** | `.sh` | 45 | 223 | 212 | **1,280行** | **1,715行** | 自動検証ランナー（`run_tests.sh`）、シナリオ単体ランナー（`scenario_runner.sh`）、ラボ起動スクリプト（`start_lab.sh`）、プラグイン隔離検証 |
| **CMake** | `CMakeLists.txt` / `.cmake` | 27 | 135 | 70 | **913行** | **1,118行** | マルチターゲットビルド設定（シナリオ・PPA・カーネル・ハードウェア抽象化層） |
| **Other / Rust** | `.rs` / `.css` / 他 | 22 | 166 | 118 | **1,019行** | **1,303行** | UIスタイルシート (CSS), Mコア Rust FW, SVGアイコン, Dockerfile, 設定メタデータ |
| **合計 (SUM Total)** | **-** | **471** | **10,669** | **5,297** | **64,921行** | **80,887行** | **F-BB プラットフォーム全体の静的ソースコード総行数** |


> **コード生成エンジンによる動的コード**
> 上記の静的コードに加えて、GTR/DTSを読み込んだ際に Python スクリプトが、外部テンプレート `libfpgashim.c.template`（`u-dma-buf`・`evdev`・`ALSA` 含む約 3,890 行）を基にして **C言語 Shim (`src/shim/libfpgashim.c` / 約 3,890 行)** を動的生成するほか、**C++ シミュレーションラッパー (`src/sim/sim_main.cpp` / 約 1,470 行)**、**Verilog スケルトン (`src/rtl/vfpga_top.v` / シナリオ構成に応じ約 40〜150 行)**、**Rust PAC (`fbb_pac.rs` / 約 80 行)**、**GDB 拡張スクリプト (`fbb_gdb.py` / 約 250 行)** および **`.gdbinit`** などをビルド・デバッグ時に自動生成します。

### アーキテクチャにおける各言語の役割
- **Verilog (RTL)**: テスト対象となるFPGA内の回路ロジック。
- **C/C++**: `LD_PRELOAD` によるシステムコールの横取り（`open`/`mmap`/`ioctl`等のリダイレクト）、Verilator シミュレーション実行エンジン（`sim_main.cpp`）、および統一 CLI パーサー（`fbb::PluginCLI`）を備えた公式・サードパーティ製 PPA ペリフェラルデーモン群。
- **Python**: GTR/DTS仕様を読み取ってShimやRTLスケルトンを自動出力するコード生成器、行番号・スニペット・修正Tip付きの親切な構文エラー診断機能（`DTSParserError`）、PPAプラグイン自動起動エンジン、および共有メモリ初期化やシリアル（UART PTY）中継を担うバックエンドコントローラ。
- **JavaScript (Node.js & React 19)**: 共有メモリのデータをネイティブ WebSocket（HTTP Polling アップグレード遅延を完全排除）でリアルタイム受信・配信するダッシュボードサーバー（`server.js`）、接続時の最新テレメトリ即時リプレイ、開放閉鎖原則（OCP）に準拠しペイン定義を完全疎結合化したプラグインレジストリ（DPPA: `paneRegistry.jsx`）、VS Codeライクなドラッグ分割レイアウト（Dockview）、ワンクリックで別ウィンドウへ切り離すマルチモニタPop-out機能、閉じたペインを動的復元する `+ Add Pane` ドロップダウン、および `fbb-plugin.json` の UI スキーマを動的レンダリングする共通ペイン規格 (`GenericPeripheralPane`)。

## Antigravity IDE とローカル Ollama の連携 (任意)

本プロジェクトの開発において、AIコーディングアシスタント **Antigravity IDE** を使用する場合、ホストPC側のローカルで実行している **Ollama** を純 HTTP 通信の純正 `/api/chat` クライアント（`scripts/fbb_ollama.py`）または軽量 MCP サーバー（`scripts/ollama_chat_mcp.mjs`）経由で呼び出し、コミットメッセージ生成・長文ログ要約・ファイル単位翻訳などのコンテキスト負荷をローカルへオフロードできます。

※ 旧パッケージ `@iflow-mcp/ollama-mcp` は `/api/generate` + `raw: true` 送信のためチャットテンプレート・`think: false`・`num_ctx`・`keep_alive` に非対応であり、使用しません。

この機能はオプトイン（任意）であり、実際のローカル設定ファイルは Git 管理から除外されています。利用したい開発者は、以下の手順でローカル環境を設定してください。

### 設定手順

1. **Ollama にモデルをプルする**  
   ホストPC（Dockerコンテナの外）のターミナル等で、既定モデル `qwen3:8b`（高精度分析用には `qwen3.8:27b` 等）をあらかじめダウンロードしておきます。
   ```bash
   ollama pull qwen3:8b
   ```

2. **設定ファイルをコピーして適用する**  
   プロジェクトルートのテンプレートファイル（`scripts/ollama_chat_mcp.mjs` を直接 `node` 起動する設定）からローカル設定を作成し、IDEのグローバル設定ディレクトリへコピーします。
   ```bash
   cp .antigravity/mcp_config.json.template .antigravity/mcp_config.json
   mkdir -p /root/.gemini/config && cp .antigravity/mcp_config.json /root/.gemini/config/mcp_config.json
   ```
   ※ コンテナ内からホストPC側の Ollama へ接続するため、`OLLAMA_HOST` は既定で `http://host.docker.internal:11434`、`FBB_OLLAMA_MODEL` は `qwen3:8b` に設定されています。また、`scripts/ollama_chat_mcp.mjs` および `scripts/fbb_ollama.py` は純 HTTP（Node.js / Python 標準ライブラリ）で通信するため、**コンテナ内への Ollama CLI インストールは不要**です。

3. **CLI からの直接利用（任意）**  
   MCP を経由せずターミナルから直接利用することも可能です。
   ```bash
   python3 scripts/fbb_ollama.py commit --staged
   python3 scripts/fbb_ollama.py summarize --file path/to/build.log
   ```

4. **優先ルールをカスタマイズする (任意)**  
   `.agents/AGENTS.md` には開発規約・モデルルーティング規則・純正 `/api/chat` 統一ルールが定義済みです。別環境向けの最小構成が必要な場合は `.agents/AGENTS.md.template` をベースに調整してください。

5. **IDEを再読み込み / 再起動する**  
   Antigravity IDE をリロードまたは再起動することで、`ollama-mcp`（`scripts/ollama_chat_mcp.mjs`）が自動認識されます。

## 詳細ドキュメント

プロジェクトの設計思想や技術仕様の詳細については、以下のドキュメントを参照してください。

- **[機能一覧・ロードマップ (AddInfo_Roadmap.md)](./docs/architecture/AddInfo_Roadmap.md)**: ペリフェラル・バス・RTOS・デバッグ機能別の実装対応表と未対応機能の位置づけ（なお、開発初期 Phase 1 の仕様書は [spec_v1_initial.md](./docs/history/spec_v1_initial.md) にアーカイブしています）。
- **[アーキテクチャ・マニフェスト](ARCHITECTURE_MANIFEST.md)**: プロジェクトの設計原則、主要な決定事項（ADR）、および構造的トレードオフ・非対象スコープ（Wall-clock time拘束、ARMメモリバリア規約、カーネル空間の除外等）の公式記録。
- **[なぜ Zynq をリファレンスアーキテクチャに選んだのか](./docs/architecture/AddInfo_WhyZynq.md)**: 認知的アンカーとしての Zynq 選定理由と、NXP 等の他社 SoC・オリジナル仮想 SoC への汎用性解説。
- **[なぜ F-BB は GTR を採用したのか](./docs/architecture/AddInfo_WhyGTR.md)**: 独自DTSの廃止理由、SystemRDL等の既存業界標準規格とのドメイン比較、およびDTS文法準拠による教育的純度・プロトタイピング速度のトレードオフ解説。
- **[組み込み・FPGA技術研修ソリューション提案書](./docs/architecture/AddInfo_Technical_Training_Proposal.md)**: 実機基板なしで実務水準の組み込みLinux・RTOS・FPGA協調設計技術を修得できる技術研修提案ソリューション。
- **[F-BBにおけるGDBデバッグ活用ガイド](./docs/architecture/AddInfo_GDB.md)**: 物理JTAG機器なしでAコアLinux・MコアRTOS・VerilatorシミュレーションをGDB/VS Codeでデバッグする活用ガイド。

## ライセンス

本プロジェクトは、[LICENSE](LICENSE) ファイルに記載された条件の下でライセンスされています。

依存ツールとの整合性や商用利用に関する詳細は、[ライセンス・コンプライアンス報告書](./docs/architecture/AddInfo_LicenseComplianceReport.md) を参照してください。

## Attribution

This project was created with the assistance of
[`CIP`](https://github.com/sirosiro/cip) (Core-Intent Prompting Framework),
a CC BY 4.0 licensed prompt framework for generative AI.

## COLUMN: Why F-BB?

*The Origin of F-BB Development*

>It all started with a project utilizing the Zynq platform. The development environment was challenging from the start, as both the FPGA and firmware (FW) engineers were completely new to Zynq. As the project reached its critical phase, the team ran into a severe bottleneck: a shortage of Zynq boards. Engineers had to take turns using the available hardware, leading to significant downtime and stalling overall progress.
>
>I joined the project as a helper to assist with desktop FW debugging. Upon reviewing the source code, however, I discovered that it was essentially just a standard Linux application relying on legacy volatile pointer operations. As it turned out, the root causes of the frequent bugs were basic logic errors—such as memory overflows and missing UART port initializations—that had absolutely nothing to do with the Zynq hardware itself. The team was caught in a highly inefficient development loop, unable to proceed simply because they believed they needed the physical board.
>
>At the time, I was also completely new to Zynq and only possessed a basic understanding from helping with the desktop debugging. Nevertheless, I realized that this level of logic verification could easily be done via simulation without the actual hardware. Driven by the need to learn Zynq myself and the desire to create a simulation environment for logic debugging, I decided to kick off the development of F-BB.
>
>A Special Thanks and Unexpected Evolution
What started as a personal sandbox for learning Zynq soon evolved into something much larger. I would like to express my special thanks to a 19-year-old software engineer, [ddroid](https://github.com/ddroid), who starred this repository. His deep passion for Rust, C, and Elixir in his profile deeply inspired me. It was this cross-generational, open-source connection that triggered the idea to integrate modern Rust (Embassy/RTIC) into F-BB’s M-core emulation, completely transforming the trajectory of this project. This is the true magic of the open-source community!