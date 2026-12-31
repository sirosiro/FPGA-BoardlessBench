# ARCHITECTURE_MANIFEST: tests/scenarios (F-BB テストシナリオ)

## Part 1: このマニフェストの取扱説明書 (Guide)

### 1. 目的 (Purpose)
本マニフェストは、`tests/scenarios` 配下におけるテストシナリオ追加・修正時の共通原則、禁止事項、および設計判断を記録する。これにより、テストの追加や改変がF-BBの基本理念（実機透過性、Learner-Centric Purity）から外れることを防ぎ、シナリオの自律性と保守性を担保する。

### 2. 憲章の書き方 (Guidelines)
- 原則として「なぜそうするのか（Why）」を重視して記述する。
- 各シナリオにおけるハードウェア仕様や検証対象（レジスタ、アドレスマップ、期待動作）を具体的に明記する。
- 実機での制約（メモリマップ、コヒーレンシ、コンパイル環境など）に対するシミュレータ側の「割り切り」の理由やトレードオフを明確にする。

### 3. リスクと対策 (Risks and Mitigations)
- **リスク**: テストシナリオ内にF-BBエミュレータ特有の条件分岐や、インフラ・環境依存の操作（ディレクトリ作成など）が混入し、コードの透過性が失われる。
- **対策**: インターセプト（Shim）やコード自動生成（gen_vfpga）を高度化し、インフラ層に処理を隠蔽する。シナリオ内には本質的なFW/RTLコードのみを配置する。

---

## Part 2: マニフェスト本体 (Content)

## Source Analysis Metadata
- **Source Repository**: sirosiro/FPGA-BoardlessBench (tests/scenarios)
- **Detected License**: MIT License
- **Structural Similarity Risk**: Low (テストシナリオ固有のロジック群)
- **Attribution Required**: No

### 1. 核となる原則 (Core Principles)
- **原則 1: 実機透過性の維持 (Hardware Transparency 100%)**
  - アプリケーション側のソースコード（C/C++、ベアメタル/RTOS用のMコアFWを含む）に、シミュレータ専用の条件分岐（`#ifdef SIMULATION` など）を一切持ち込まない。実機と全く同じバイナリおよびソースがホスト環境で透過的に動作することを最優先する。
- **原則 2: Linux標準DTSの完全維持と仮想レジスタ契約GTRの分離 (Pure DTS & GTR Contract Separation)**
  - Linux標準準拠のベースハードウェア定義は `config.dts` に、独自FPGAの仮想レジスタ仕様は `/include/ "config.dts"` を含む `config.gtr` に分離記述し、そこからShimやスケルトンコードを一貫して自動生成する。なお、標準Linuxペリフェラル（I2C/UART/SD/標準GPIO等）のみを使用し独自レジスタを持たないシナリオでは、`config.gtr` を配置せず `config.dts` 単体で動作させる（テンプレートである `07_minimum_template` を除く）。
- **原則 3: シナリオの自律性と可搬性 (Scenario Autonomy & Portability)**
  - 各シナリオフォルダは、単体で「ビルド (`CMakeLists.txt`)」「実行 (`run.sh`)」「解説 (`README.md`)」を完結させる。
  - `CMakeLists.txt` 内では標準的な環境変数・コンパイラ指定を尊重し、実機環境（PetaLinux の SDK 等）へも移行しやすい構成とする。
- **原則 4: 学習者視点の徹底と内部ロジックの隠蔽 (Learner-Centric Purity)**
  - シナリオ配下には、学習の対象となる本質的なファイル（RTLモック、DTS、FW）のみを配置し、F-BB特有の内部ロジックや一時的な `/tmp` のディレクトリ作成ロジック（`mkdir`）といった「ノイズ」となるファイルを配置してはならない。
- **原則 5: 実機メモリモデルを意識したバリア規約 (Memory Barrier Awareness)**
  - x86_64 ホストでは TSO（Total Store Order）によりバリア抜けのバグが隠蔽される構造的死角が存在するため、マルチコア・DMA等の共有メモリアクセスシナリオでは、実機（ARM/RISC-V）移植に耐えうる明示的メモリバリア（またはC11/C++11アトミックフェンス）の使用を推奨・解説すること。

### 2. 禁止事項 (Prohibited Actions)
- **専用マクロの持ち込み禁止**: シミュレーションと実機を分けるマクロや条件分岐をアプリコードに持ち込むこと。
- **自動生成コードへの手動修正の禁止**: DTSから自動生成される Shim ライブラリ（`libfpgashim.c`）や RTL（`vfpga_top.v`）のファイルを直接書き換えて辻褄を合わせること。
- **F-BBインフラロジックの配置禁止**: シミュレータのC++ドライバやPythonの自動生成エンジンなど、F-BBの内部インフラをシナリオ配下に配置すること。
- **エラー隠蔽（False Positive）の禁止**: ビルドやVerilatorシミュレータでエラーが発生した際、それを無視して古いバイナリでテストを継続させること。エラー時は即座に `exit 1` して終了しなければならない。
- **RTL内部レジスタの直接操作の禁止**: `sim_main.cpp` 内でRTLの内部レジスタ（`top->RST` 等）を直接操作すること。必ず汎用バスアクセス（`addr`, `w_data`, `w_en`）を介して通信すること。
- **プラグイン完全隔離原則の遵守**: 外部プラグインや個別シナリオの具象名を F-BB コア（`dashboard/server.js`, `start_lab.sh`, `src/controller/vlogic_controller.py`, `scripts/` 等）へ記述せず、プロセス管理は `/tmp/fbb_app.pid` による PGID 隔離、テレメトリ配信は `/tmp/fbb_scenario_telemetry.json` 等の抽象契約に限定する（`./scripts/verify_plugin_isolation.sh` で常時検証）。

### 3. 各テストシナリオの意図と役割 (Scenarios Intent & Responsibility)

#### シナリオ命名規則と分類体系 (Scenario Taxonomy & Naming Convention)
F-BB のテストシナリオは、将来の拡張性と責務分離（SoC/ベンダー非依存、学習の純粋性）を維持するため、以下の規約に基づいて厳格に分類・命名されます：
- **アルファベットなし連番 (`01`, `02`, ..., `21`, `22`...)**: **基盤技術の最小セット検証 (Minimal Baseline Verification)**  
  単機能・最小構成のハードウェア/ドライバ/同期インターフェースのみを分離検証する軽量シナリオ。上位の重厚なスタックを持たず、接続インターフェースそのものの疎通と決定論的挙動をテストします。
- **`P` プレフィックス (`P01`, `P02`...)**: **本格的な実践プロジェクト構成 (Practical Project Integration)**  
  実製品相当の複合スタック（例: `P01_frdmIMX` = 車載4カメラ/Mesa OpenGL ES、`P02_robot_amr_ros2` = 自律移動ロボット/ROS 2/URDF/DiffDrive）を統合し、実務で直面する高度なハードウェア/ソフトウェア協調デバッグを検証する。
- **`S` プレフィックス (`S01`, `S02`...)**: **統合機能展示ショーケース (Showcase & Interactive Demo)**  
  Web UI（React 19 / Dockview）、CLI、ダッシュボード等の全機能を網羅した動作デモおよびユーザー体験展示。
- **特定技術固有プレフィックス（`R` 等）の新設禁止**:  
  特定の技術領域（ROS等）ごとに独自のプレフィックス（`R01`等）を設けることは、カテゴリの乱立を招き拡張性を損なうため禁止とする。あらゆる新技術はまず「基盤技術の最小セット検証（連番）」から着手し、その後「実践プロジェクト（`P`）」へと段階的に昇格させる。
- **`P` プレフィックス（`P01` / `P02`）の内蔵維持方針とオンボーディング導線（ADR-SCN #003）**:  
  別 SoC 向け HAL や専用コックピットペインを伴う大規模応用は、本来は独立リポジトリの外部プラグイン（PPA / DPPA）として切り出すのが原則である。ただし `P01_frdmIMX` および `P02_robot_amr_ros2` はプラグイン機構確立前の過渡期に F-BB 本体へ組み込まれた経緯に加え、**プラグイン未導入のユーザーが `git clone` 直後の状態で「連番（要素技術）→ `S01`（純粋ショーケース）→ `P02` / `P01`（専用 UI・異種 SoC の完成イメージ）→ 外部プラグイン導入」へと段階的に価値を体感できるオンボーディング導線**として機能するため、意図的に本体テストシナリオとして維持する。

各シナリオは、段階的に低レイヤーMMIOからヘテロジニアス・マルチコア協調動作（AMP）、画像処理までの検証技術を習得および検証できるように構成されています。

* **`01_standard_uio`**
  - **意図**: 最も基礎的なMMIOアクセスの学習。
  - **役割**: 標準UIOを介した基本的なレジスタR/Wとシミュレータ同期の検証。
* **`01b_uio_irq_interrupt`**
  - **意図**: UIOドライバの非同期割り込み（IRQ）駆動動作の学習。
  - **役割**: FW側の `read()` / `poll()` ブロック待機、`uio_unmask` 割り込み許可、および RTL/eventfd からの割り込み待機解除（Wakeup）シーケンスの実機透過検証。
* **`01c_protocol_assertion`**
  - **意図**: レジスタアクセス属性（RO/WO/RW）違反のリアルタイム検知とプロトコル・アサーションの検証。
  - **役割**: C-Shim トラッカーによる Read-Only レジスタへの誤書き込み捕捉、および `/tmp/fbb_protocol_violations.log` への自動記録と Transaction Logger 連動検証。
* **`01d_chaos_fault_injection`**
  - **意図**: 決定論的疑似乱数（`xorshift128+` / SplitMix64）を用いた通信障害・ペリフェラル異常注入に対するファームウェアのレジリエンス（再試行・復旧）検証。
  - **役割**: I2C（NACK・タイムアウト）、SPI（ビット反転）、UIO（タイムアウト）、SocketCAN（パケットドロップ）、CDMA（デコードエラー）に対するシード値駆動の再現可能なカオス障害注入および Web ダッシュボード / CLI 連動の検証。
* **`01e_axi_contention_audio`**
  - **意図**: 実機（Pynq-Z2等）特有の AXI バス帯域競合および PS側 DRAM 可変レイテンシによるオーディオ FIFO アンダーラン（0.5μs デッドライン違反）の決定論的再現と検証。
  - **役割**: 理想 Verilator 環境（遅延ゼロ）によって隠蔽されるタイミングバグ（FIFO 枯渇ゼロ）に対し、`AxiStallEngine` による突発的 AXI バスストール（8〜32サイクル）をシード値ベースで決定論的に注入し、ハードウェア FIFO アンダーランと音歪み・音飛びを PC 上で完全再現・検証。
* **`02_multi_i2c`**
  - **意図**: I2Cペリフェラルアクセスの検証。
  - **役割**: 複数I2Cバスへのアクセスと個別デバイスの識別（`ioctl`エミュレーション）。
* **`02b_multi_spi`**
  - **意図**: SPIバス上のマルチデバイス制御の学習。
  - **役割**: 単一SPIバス上でのマルチスレーブ（Flash/ADC）同時制御と全二重シリアル通信エミュレーションの検証。
* **`02c_pl_spi`**
  - **意図**: PL (RTL) 側のカスタムSPIコントローラと外部デバイス協調動作の検証。
  - **役割**: 自作AXI-Lite SPIマスタ回路をVerilator上で動作させ、ピンのトグルをUNIXドメインソケット通信に変換（`PlSpiBridge`）して仮想ADCと連携する高度なピンレベル・シミュレーションの検証。
* **`02d_oled_i2c`**
  - **意図**: I2Cバスを介した画像・グラフィックス表示デバイス制御の検証。
  - **役割**: モノクロOLEDディスプレイ（SSD1306）の仮想I2Cエミュレーション、およびフレームバッファ同期（WebSocket）とWebダッシュボード上へのリアルタイム描画の検証。
* **`02e_ht16k33_7seg_i2c`**
  - **意図**: I2Cバスを介した多桁7セグメントLEDディスプレイコントローラ（Adafruit/Holtek HT16K33）の制御検証。
  - **役割**: I2Cペリフェラルプラグイン（`fbb_i2c_ht16k33`）との連携、16進数値およびコロン表示のデータ駆動レンダリング、およびWebダッシュボード上でのリアルタイム7セグメント表示の検証。
* **`03_uart_console`**
  - **意図**: 対話型シリアル通信の検証。
  - **役割**: `/dev/ttyPS1` を用いた対話型シリアル通信とPTYリダイレクト、termios制御の検証。
* **`04_dev_mem_legacy`**
  - **意図**: レガシーな物理メモリ直叩きコードの救済・検証。
  - **役割**: `/dev/mem` とポインタによる物理メモリ直接アクセスのエミュレーション。
* **`04b_dev_mem_violation_legacy`**
  - **意図**: レガシーな `/dev/mem` マッピングにおける境界外アクセスのトラップ検証。
  - **役割**: C-Shimのガードページ（`PROT_NONE`）によるMMIO番地外アクセスの強制検知、AddressSanitizer（ASan）によるヒープオーバーフローの検知、およびダッシュボード上での英語警告ダイアログ・対話型UART選択メニューの検証。
* **`05_multi_v_files`**
  - **意図**: 現実的な大規模設計に向けた回路分割の検証。
  - **役割**: 複数ファイルのVerilogモジュールを結合した回路シミュレーション。
* **`06_gpio`**
  - **意図**: 双方向のデジタルI/O制御の検証。
  - **役割**: AXI GPIO互換レジスタによる多チャンネル・双方向の入出力制御。
* **`06b_hub75_matrix_64x64`**
  - **意図**: HUB75プロトコルを用いた単一64x64フルカラーRGB LEDマトリクスパネルのハードウェア高速リフレッシュ・描画検証。
  - **役割**: 共有メモリ/ソケット経由での64x64 RGBピクセルバッファ同期、PPAプラグイン（`fbb_hub75_matrix`）による動的レンダリング、およびWebダッシュボード上でのリアルタイム表示検証。
* **`06c_hub75_matrix_daisy_chain`**
  - **意図**: HUB75パネルのデイジーチェーン接続による解像度拡張（128x64 Dual-Panel）のハードウェア協調検証。
  - **役割**: 複数パネル連結時の横方向ピクセルマッピング、ストライプ転送シーケンス、およびダッシュボード上での連結パネル表示の検証。
* **`07_minimum_template`**
  - **意図**: 最小限の構成での動作確認。
  - **役割**: 波形ファイル（`vfpga.vcd`）出力確認用の最軽量テンプレート。
* **`08_multi_uart`**
  - **意図**: 複数シリアルコンソールの同時ハンドリングの検証。
  - **役割**: 同時に複数UARTポートを開く `select()` 制御の対話型デモ。
* **`09_remoteproc_amp`**
  - **意図**: 非対称マルチコア（AMP）環境での動的ロード・ホットスワップシーケンスの検証。
  - **役割**: AコアからMコアの起動/停止制御、およびファームウェア動的差し替え（ホットスワップ）とレースコンディションのない状態同期。
* **`10_amp_mcore_freertos`**
  - **意図**: RTOSを用いたコプロセッサのマルチタスク協調動作の検証。
  - **役割**: Mコア側でFreeRTOSを動作させ、タスク間キューによる非同期通信、Aコア（Linux）からのコマンド要求に対する同期処理の検証。
* **`11_amp_mcore_threadx`**
  - **意図**: 産業界で多用されるThreadXを用いたAMP動作の検証。
  - **役割**: Mコア側でEclipse ThreadXを動作させ、メッセージキューを用いたスレッド同期の検証。
* **`12_amp_mcore_cmsis-rtos2-freertos`**
  - **意図**: OS抽象化API（CMSIS-RTOS2）を用いた、RTOS非依存ファームウェアの検証（FreeRTOS版）。
  - **役割**: CMSIS-RTOS2 APIを介したコプロセッサ制御とAコア間の協調検証。
* **`13_amp_mcore_cmsis-rtos2-threadx`**
  - **意図**: 同一のCMSIS-RTOS2ファームウェアで背後のカーネルを切り替えた動作の検証（ThreadX版）。
  - **役割**: コプロセッサファームウェアを一切変更せず、背後のRTOSをCMSIS-RTOS2経由でThreadXに切り替えて行う協調検証。
* **`14_amp_mcore_OpenAMP_baremetal`**
  - **意図**: ベアメタル環境でのOpenAMPを用いた非対称マルチコア（AMP）間メッセージ通信の検証。
  - **役割**: ホスト依存コードのないMコアFWと、Aコア（Linux）の間でRPMsgチャネルを確立し、エコーバック通信を行う検証。
* **`15_amp_mcore_OpenAMP_freertos`**
  - **意図**: RTOS環境でのOpenAMPを用いたAMP間メッセージ通信の検証。
  - **役割**: Mコア側でFreeRTOSタスクとしてOpenAMPメッセージポーリングを行い、Aコア（Linux）との間でRPMsgによる双方向通信を行う協調検証。
* **`16_amp_mcore_Rust_baremetal`**
  - **意図**: Rust言語を用いたMコアのベアメタルファームウェア開発およびリンク時多態の有効性の検証。
  - **役割**: Rust (`no_std` / ベアメタル) で書かれたMコアファームウェアとAコア（Linux）間のレジスタベースAMP協調動作の検証。
* **`17_amp_mcore_Rust_embassy`**
  - **意図**: 非同期駆動型組み込みRustランタイムである Embassy を用いたAMP協調動作の検証。
  - **役割**: Mコア側でEmbassy非同期エグゼキュータを動作させ、Aコアからのコマンド要求に対する非同期I/O・時間処理（`async/await`）の整合性の検証。
* **`18_amp_mcore_Rust_rtic`**
  - **意図**: リアルタイム割り込み駆動型組み込みRustフレームワーク RTIC を用いたAMP協調動作の検証。
  - **役割**: Aコアからの通知による仮想IPI割り込み（`SIGUSR1`）をトリガーとし、Mコア側でRTICスケジューラを稼働させてタスクを優先度制御するリアルタイム割り込み応答シーケンスの検証。
* **`19_acore_sd`**
  - **意図**: Aコア（Linux環境）アプリケーションにおける仮想SDカード（ブロックデバイス）マウントおよびファイルアクセス検証。
  - **役割**: システムコールフック（`mount`/`umount`）を用いた仮想SDの透過的リダイレクト、およびダッシュボード上でのマウント状態・ファイルツリー探索・Text/HEXプレビュー切り替え機能の検証。
* **`20_dma_cdma`**
  - **意図**: Zynq AXI CDMA (`xlnx,axi-cdma-1.00.a`) の PG034 Simple-Mode 機能エミュレーションと、メモリ間高速転送・境界エラー・割り込み（`IOC_Irq` / `Err_Irq`）の検証。
  - **役割**: 全 6 テスト（`Test 1〜6`）で `sim_main.cpp` 側の `process_simple_cdma()` ハードウェア機能モデル（`BTT` 書込みトリガー）を使用し、通常転送・未マップアドレスエラー（`DMADecErr` bit 6）・ソフトリセット・非アライメントエラー（`DMAIntErr` bit 4）・完了 IRQ (`IOC_IrqEn`/`IOC_Irq` W1C)・エラー IRQ (`Err_IrqEn`/`Err_Irq` W1C) を検証するとともに、Web ダッシュボード（`GpioPanel` / `Register Monitor` / `UartConsole`）での対話テストと一括バッチ回帰テストを両立する。
* **`20b_mcore_cdma`**
  - **意図**: AMP 構成において Mコア（RTOS/ベアメタル）から Zynq AXI CDMA IP をオフロード駆動する検証。
  - **役割**: Aコアからの `remoteproc` ライフサイクル管理のもと、Mコアファームウェア（`mcore_cdma.c`）が `0x40002000` の CDMA レジスタを直接 MMIO 制御し、共有 DRAM メモリ間の DMA 転送・境界エラー検証（GPIO 対話およびバッチ回帰）を実行する。
* **`20c_axi_dma_stream`**
  - **意図**: Zynq で代表的な **PL 上の AXI DMA（PG021 Simple-Mode）+ AXI4-Stream 自作回路** の構成を検証する。
  - **役割**: PG021 レジスタ制御（`MM2S_*` / `S2MM_*`）の C++ 機能モデルと、Verilator 上の Verilog AXI4-Stream 画像フィルタ・幾何変換回路（RGB・回転・歪み補正・台形補正・シャープネス・モザイク、入力側 `s_axis_tready` 1/4 周期バックプレッシャー付き）を接続し、64×64 画像の全ピクセル一致、完了 IRQ と W1C、エラー検知（`DMADecErr` / `DMAIntErr`）、MCP3208 8ch スライダー連動、および `/tmp/hdmi_output.bmp` を介した HDMI Before/After 並列表示を検証する。
* **`20d_udmabuf_dma_stream`**
  - **意図**: 実機 Zynq Linux で広く使われる **`ikwzm/u-dma-buf`**（`/dev/udmabuf*` + `/sys/class/u-dma-buf/<name>/*`）API の透過エミュレーションと、DMA 前後の軽量なキャッシュ同期検証を最小構成で評価する。
  - **役割**: `u-dma-buf` 3 領域（`udmabuf0` / `udmabuf1`、および DTS `dma-coherent` 属性付き `udmabuf2`）と PG021 AXI DMA + AXI4-Stream 32-bit XOR RTL を接続し、`sysfs` による `phys_addr` / `size` 取得、範囲外 `mmap` 拒否、正常キャッシュ同期でのビット完全一致（違反 0 件）、同期ミス検知（`missing_sync_for_device` / `wrong_direction` / `range_not_covered` / `sync_range_overflow` / `missing_sync_for_cpu`）・誤検知ゼロ確認（`Test 9〜13`: `mmap()` 直後 `close(fd)`、`DMA_BIDIRECTIONAL`、非ゼロオフセット部分同期、3 連続ラウンドトリップ、正常 `munmap()`）・`dma-coherent` 抑止（`Test 14`）の全 15 テスト（`Test 7b` 含む）、および対話モード（`B0〜B7` / UART `1〜8`）を検証する。
* **`21_can_socketcan_ecu`**
  - **意図**: 車載 ECU ゲートウェイおよび Linux 標準 SocketCAN (`AF_CAN`) API の完全透過エミュレーションと OBD-II / UDS 診断応答の検証。
  - **役割**: C-Shim における `socket(AF_CAN, SOCK_RAW, CAN_RAW)`, `bind()`, `setsockopt(CAN_RAW_FILTER)`, `ioctl(SIOCGIFINDEX)` のインターセプト、仲介デーモン不要のマルチキャスト通信、ロックフリー共有メモリリングバッファ、Web ダッシュボード CAN Bus Analyzer ペイン連携、および対話型 UART コンソールメニューと自動回帰テストの両立検証。
* **`22_ros2_control_minimal`**
  - **意図**: ロボット制御フレームワーク `ros2_control` の UIO ハードウェア境界および決定論的制御ループの最小セット検証。
  - **役割**: 上位 ROS 2 スタックを要求しないゼロインストール C++17 互換レイヤーによる `hardware_interface::SystemInterface` 実装、UIO MMIO 経由の 1kHz リアルタイムジッター計測、差動二輪（左右輪）閉ループ速度・位置制御、ハードウェア E-STOP 即時遮断、プロトコル・アサーション検知、および 32-bit カウンタ折り返し（Wrap-around）耐性の網羅的検証。
* **`23_amp_mcore_sfs`**
  - **意図**: 単一ループのベアメタル（`09`）とプリエンプティブ RTOS（`10`/`11`）の中間を埋める、Zynq 実務向けの依存ゼロ C89 協調型スケジューラ（`simple-functions-scheduler`）統合およびハードウェアタイマー割り込み駆動の検証。
  - **役割**: `vfpga_timer@40000000`（純粋な FPGA タイマー IP、`mcore_irq_out` 出力）と `amp_shared_mem@40001000`（OCM/AXI BRAM 相当の AMP 共有メモリ）の 2 ノード分離、リンク時多態 BSP（`sigaction` / `sigprocmask`）による `pthread` 不使用の実機透過タイマー割り込み（`FRCC` 駆動）、SFS 全 5 コンポーネント（SFS / FRCC / FIFO / Matrix 状態機械 / Ring Buffer）の協調動作、および UART 対話コンソール＋ `Register State Tracer` による Time-Travel Debugging 観察の両立検証。
* **`24_hdmi_evdev_touch`**
  - **意図**: USB タッチ付き HDMI モニターや I2C/SPI タッチパネルが Linux アプリ層で収束する **`evdev`（`/dev/input/event0`）** API の最小エミュレーションを検証する。
  - **役割**: `access()` / `stat()`、`EVIOCGVERSION` / `EVIOCGID` / `EVIOCGNAME` / `EVIOCGBIT` / `EVIOCGABS`、空キューでの `O_NONBLOCK` `EAGAIN`、`down` → `move` → `up` の `poll()` / `read()` 復号、`dup()` / `close()` ライフサイクル（バッチ 8 項目）、および対話モードでの `HDMI Output (Touch: ON)` → `/dev/input/event0` → `touch_ctrl0` レジスタ・クロスヘア BMP 更新を検証する。
* **`25_alsa_audio_pcm`**
  - **意図**: HDMI 音声・I2S DAC・USB オーディオが Linux アプリ層で収束する **`ALSA` PCM 再生（`/dev/snd/pcmC0D0p`）** API の最小エミュレーションを検証する。
  - **役割**: `<sound/asound.h>` 直接利用による `access()` / `stat()`、`PVERSION` / `INFO`、`HW_PARAMS`（`48 kHz / S16_LE / 2ch` 受理 & 不正レート `EINVAL` 拒否）、`SW_PARAMS` / `PREPARE`、`WRITEI_FRAMES`、`write()` 互換、`DELAY` / `STATUS` と実時間消費による `XRUN (EPIPE)` 発生・復旧、`DRAIN` / `DROP` / `dup()` / `close()`（バッチ 8 項目）、および対話モードでの `HDMI Output (Audio: ON)` + `AudioWorklet` 連続再生を検証する。
* **`P01_frdmIMX`**
  - **意図**: 車載画像処理SoC（i.MX95/8MP）を模擬した高度なハードウェア/ソフトウェア協調デバッグ。
  - **役割**: Mesa OpenGL ESを使用した4カメラ歪み補正・バードアイ合成、およびSoCモデル自動検知（compatible/model）、極性反転設計（TRI = ~GDIR）の検証。
* **`P02_robot_amr_ros2`**
  - **意図**: 自律移動ロボット（AMR）向け `ros2_control` ハードウェア境界、双輪差動運動学（Differential Drive Kinematics）、2D オドメトリ、1kHz リアルタイムジッター制御、および Web ダッシュボード特化型コックピット（DPPA/PPA Tier 2 連動）の実践的検証。
  - **役割**: Zynq-7000 UIO を介した双輪 PWM 生成・QEI エンコーダ直交パルス・ハードウェア E-STOP と、`hardware_interface::SystemInterface`、`DiffDriveController`、ルンゲクッタ2次積分オドメトリ計算、および Web ダッシュボードの4つの特化型ペイン（`ros2ControlStatus`, `ros2JointWaveform`, `ros2TeleopConsole`, `ros2PoseMap2D`）との統合検証。
* **`S01_cpp_lfsr_sequencer`**
  - **意図**: 総合的な機能展示（ショーケース）。
  - **役割**: CLIシェル、ダッシュボードでのRecharts/Dockview統合などの全エミュレーション機能を網羅した動作デモ。

### 4. 主要なアーキテクチャ決定の記録 (Key Architectural Decisions)
- **2026-06-14: `libfpgashim.c` へのディレクトリ自動生成 (`mkdir`) の統合**
  - **Decision**: 仮想 Sysfs および `/tmp/fbb/...` の作成ロジックをテストシナリオのスクリプト（`run.sh`）から完全に排除し、自動生成される `libfpgashim.c` の初期化プロセス（コンストラクタ）に統合した。
  - **Rationale**: テストシナリオフォルダ（`tests/scenarios`）にF-BBのインフラ依存コード（ディレクトリ作成等）が混入して原則が破壊されるのを防ぎ、シナリオのシンプルさ（本質的なコードのみの構成）を維持するため。
- **2026-06-14: FreeRTOS POSIX Simulator Portのクローン運用の切り分け**
  - **Decision**: MコアRTOSファームウェアで使用する FreeRTOS-Kernel ソースコードはリポジトリ内に直接保持せず、ビルド時に自動クローンする。通常ビルド用 `clean` と外部コード除去用の `distclean` ターゲットを切り分け、`.gitignore` で無視する。
  - **Rationale**: リポジトリのクリーン性を保ちつつ、不要なファイルI/O負荷やリポジトリの肥大化を防ぐため。
- **2026-06-16: CMSIS-RTOS2 Mコアの64bitホストビルド用CMakeコンパイルオプションの導入**
  - **Decision**: 64bitホスト環境（Linux/WSL2）への適応において、上流公式コードを変更せず、CMakeのコンパイルオプション（`-Wno-pointer-to-int-cast` など）で解決する。
  - **Rationale**: 透過性を最優先し、公式RTOSカーネルコードの改変を排除するため。
- **2026-06-21: Mコアの仮想IPIレジスタによるシミュレータ中継とホスト依存コード排除**
  - **Decision**: Mコアファームウェア（`mcore_baremetal.c` / `mcore_rtos.c`）内に露出していたホスト依存の `/tmp` のオープンや `kill` システムコールの呼び出しを完全に排除した。代わりに DTS に仮想 IPI コントローラノードを追加し、ファームウェアからは単にレジスタアクセスを行うように変更した。シミュレータ側（`sim_main.cpp`）がこのレジスタ書き換えを検知してAコアへシグナル（`SIGUSR2`）を送信し、自動でレジスタをクリアするよう中継する。
  - **Rationale**: 「原則1：実機透過性の維持」および「原則4：学習者視点の徹底と内部ロジックの隠蔽」をより高いレベルで達成するため。
- **2026-06-24: RustによるベアメタルMコアエミュレーションとリンク時多態の導入**
  - **Decision**: MコアファームウェアをRust（`no_std` ベアメタル）で記述し、ホスト環境とのリンク時にシミュレーション用・実機用のBSPを差し替える「リンク時多態」を導入した。また、開発環境（`.devcontainer`）へのRustツールチェーンと `rust-analyzer` の統合を行った。
  - **Rationale**: 言語に依存しないエミュレーション能力の証明、およびソースコードを一切変更せず実機との透過性を100%保つため。
- **2026-07-18: システムコールフック（mount/umount）による仮想SDカード透過的マウントとダッシュボード統合**
  - **Decision**: C-Shimにおいて、`/dev/mmcblk0*` に対する `mount`, `umount`, `umount2` システムコールをフックし、ホスト側のシナリオ固有ディレクトリ（`sd_card/`）との間でシンボリックリンクを動的生成・削除することでマウント状態を仮想化。さらにダッシュボードとREST APIを介してマウント状況や容量の動的監視、ファイルの中身をText/HEXでプレビュー・ダンプできる機能を統合した。
  - **Rationale**: ファームウェア内のマウント処理およびファイルシステム操作に対し、実機同様のコード実行（透過性）を担保しつつ、ホスト環境からダッシュボード経由でリアルタイムにファイルの状態変更を観察可能とするため。

- **2026-07-19: 全シナリオ網羅自動回帰テストランナーの導入 (Unified Full-Scenario Regression Test Runner)**
  - **Decision**: `tests/regression_test.py` を正式にリポジトリへ導入。`tests/scenarios` 配下を動的にスキャンし、すべての実行可能なシナリオを順次自動ビルド・検証するスクリプトを公式テストインフラとして採用した。
  - **Rationale**: `run_tests.sh` がカバーする一部のAMP統合テストシナリオのみでは、SDカード（`19_acore_sd`）や画像処理（`P01_frdmIMX`）などの特殊な機能におけるリグレッション（機能退行）の検知漏れが生じるため、異なるAIエージェントや他の開発者が改修した際にも、全ての機能を均一に安全にチェックできる回帰テスト基盤を保証するため。
- **2026-07-20: `04b_dev_mem_violation_legacy` シナリオへの対話型UARTメニュー追加とダッシュボード英語警告統合**
  - **Decision**: `04b` シナリオに `/dev/ttyPS1` を介した対話型UARTメニューを導入し、ガードページによる `SIGSEGV` テストと ASan によるヒープオーバーフローテスト（要ビルドオプション）を選択可能にした。また、ダッシュボードの警告ダイアログのラベル・内容を英語へ統一した。
  - **Rationale**: レガシーなコードを実装するエンジニアが興味を持ちやすいよう対話性を向上させ、かつ多国籍な開発チームの利用を想定して視覚的なフィードバックを英語に標準化したため。
- **2026-07-20: クリーンアップおよび起動フェーズにおけるゾンビプロセスの自動強制終了の統合**
  - **Decision**: `tests/run_tests.sh` の `--clean` ターゲットおよび `start_lab.sh` のスタートアップ処理の最初に、`build/bin/` または `/tmp/fbb_build/bin/` で動作中のすべてのゾンビ周辺エミュレータプロセス（`fbb_*`）、`test_bin`、`vlogic_controller` などを `ps` および `pkill` により自動で強制終了（`kill -9`）する処理を統合した。
  - **Rationale**: ユーザーがテストを途中終了したり回帰テストを実行した際にバックグラウンドプロセスがゾンビ化してポートや共有メモリ資源が衝突し、再実行時に不正なメモリアクセスの誤検知などの異常な挙動を引き起こすリスクを未然に排除するため。
- **2026-08-22: ADR #008 UIO 非同期割り込み（IRQ）エミュレーションと `eventfd` 透過ブロッキング機構の導入**
  - **Decision**: C-Shim において `/dev/uio*` に対する `read()` システムコールを横取りし、Linux ネイティブの `eventfd` を用いて割込発生まで FW プロセスを安全にブロック待機させる `FbbDeviceContext` 拡張機能を導入した。また `01_standard_uio` の直系派生シナリオとして `01b_uio_irq_interrupt` を新設した。
  - **Rationale**: 実機ファームウェアのコードに条件分岐（`#ifdef`）を一切書き込まず、製品開発で採用されている実務標準の UIO 割り込み駆動ドライバ（`mmap` ➔ `uio_unmask` ➔ `read` 待機 ➔ INT ACK）を 100% 無修正（透過的）で動作させるため。
- **2026-08-29: ADR-SCN #001（旧 #009） Linux SocketCAN (`AF_CAN`) API の完全透過エミュレーションと車載 ECU 診断環境の導入**
  - **採番方針**: 横断的 ADR はルート `ARCHITECTURE_MANIFEST.md` の `ADR #NNN` と番号を共有し、シナリオ領域固有の決定はルート番号との衝突を避けるため `ADR-SCN #NNN` を用いる。
  - **Decision**: C-Shim に `socket(AF_CAN, SOCK_RAW, CAN_RAW)`, `bind()`, `setsockopt(CAN_RAW_FILTER)`, `ioctl(SIOCGIFINDEX)` のインターセプトを実装。外部ブローカーデーモンを排した仲介デーモン不要のマルチキャスト通信（`/tmp/fbb_can_p{bus_id}/`）とロックフリー共有メモリリングバッファ（`/dev/shm/fbb_can_ring{bus_id}`）による低オーバーヘッド通信、および Web ダッシュボード用 `CanAnalyzerPane`（リアルタイムパケットテーブル & OBD-II パケットインジェクター）を導入した。また、`start_lab.sh` 起動時の対話型 UART コンソールメニュー（`/dev/ttyPS1`）と自動回帰テストモードの切り替え機構を `21_can_socketcan_ecu` に統合した。
  - **Rationale**: 物理 CAN トランシーバやカーネル `vcan` モジュールを必要とせず、実機の車載 ECU ファームウェアや診断ツール（OBD-II / UDS）をホスト PC 上で 100% 透過的に開発・検証できるようにするため。
- **2026-08-30: ADR #010 トランザクション・ロガー＆プロトコル・アサーション・エンジンの導入**
  - **Decision**: DTS レジスタ定義に `: RO`, `: WO`, `: RW` 属性を拡張し、C-Shim にて不正な Read/Write 試行をリアルタイム検知してログ記録するプロトコル・アサーション機構と Web ダッシュボード `TransactionLoggerPane` を導入した。
  - **Rationale**: ハードウェアでの暗黙の書き込み無視（Silent Failure）によるバグ調査コストを排除し、ファームウェア開発者がテキスト・UI レベルで違反を即座に切り分けられるようにするため。
- **2026-09-06: ADR #011 決定論的シード再現型カオス・障害注入エンジンと Web ダッシュボード統合マルチコア・ライフサイクル管理の導入**
  - **Decision**: C-Shim に `xorshift128+` PRNG と SplitMix64 によるシード初期化を組み込み、I2C（NACK/タイムアウト）、SPI（データ化け）、UIO（タイムアウト）、SocketCAN（パケット喪失）、CDMA（DecErr）を確率的に注入するカオスエンジンを導入。無効時は実質ゼロオーバーヘッド（条件分岐1回）を保証。さらに Web ダッシュボードに `ChaosPanel` を追加し、シード指定（Off/Random/Fixed）、CLI 再現コマンドコピー、障害率スライダー、およびマルチコア（Aコア/各Mコア）のコア単位での選択的再起動（`/api/scenario/restart`）を統合した。
  - **Rationale**: 宇宙線、ノイズ、断線などの現実世界のハードウェア障害に対するファームウェアのリトライ処理および耐障害性（フォールトトレランス）を、同一シードによる 100% の決定論的再現性をもってホスト環境で検証可能にするため。
- **2026-09-19: ADR #012 ros2_control ハードウェア境界の最小セット検証 (Scenario 22) とゼロインストール互換レイヤーの導入**
  - **Decision**: ROS 2 実践プロジェクト (`P02_robot_amr_ros2`) に先立ち、巨大な ROS 2 ディストリビューション (Humble/Jazzy等) のインストールを一切要求せず、純粋な C++17 と Linux 標準ツールのみで動作する「基盤技術の最小セット検証シナリオ」として `22_ros2_control_minimal` を新設した。`hardware_interface::SystemInterface` の主要 API (`on_init`, `on_activate`, `read`, `write`, `export_state_interfaces`, `export_command_interfaces`) を完全互換でヘッダー内提供し、UIO MMIO / 1kHz リアルタイム制御ループ / 双輪エンコーダ / ハードウェア E-STOP / プロトコル・アサーション / 32-bit カウンタ折り返し（Wrap-around）耐性を検証する。
  - **Rationale**: F-BB の基本理念である「大型SDKインストール不要」「Learner-Centric Purity」「高い可搬性と高速なCI実行」を維持しつつ、ROS 2 連携における最も重要かつ障害の多発するハードウェア/ソフトウェア境界（UIO MMIO と 1kHz 決定論的ジッター）を隔離して確実に事前保証するため。
- **2026-09-20: ADR #013 自律移動ロボット (AMR) 向け `ros2_control` 実践シナリオ (`P02_robot_amr_ros2`) と 2-Tier DPPA/PPA コックピットの導入**
  - **Decision**: `22_ros2_control_minimal` の基盤技術を受け継ぎ、実製品相当の差動2輪 AMR スタックを統合した `P02_robot_amr_ros2` を導入した。また Web ダッシュボードには、単一巨大ペインへの押し込みを排除し、DPPA（Dashboard Pane Plugin Architecture）のマルチモニター Pop-out（`createPortal`）および Dockview グリッド機能を最大限に活かせる「4つの特化型ペイン構成」を採用した。さらに汎用性とロボット特化 UX を両立するため、Tier 1（汎用コア: Lifecycle, Multi-joint Waveform, Teleop/E-STOP）と Tier 2（PPA データ駆動アドオン: `amr_manifest.json` に基づく 2D Pose & Map）の 2-Tier アーキテクチャを確立した。
  - **Rationale**: 巨大な ROS 2 インストールを要求せず、純粋な C++20 / Verilog / Linux UIO のみで数秒でビルド・実行可能な軽量設計を貫徹しつつ、実機 ROS 2 エコシステム（`DiffDriveController`, `/cmd_vel`, `/odom`）と 100% 透過的に相互運用可能とし、かつダッシュボード側の拡張性と可搬性を担保するため。
- **2026-10-17: ADR #014 シナリオ別 UI レイアウト契約 (`fbb_layout.json`) と DTS 整合性の標準化**
  - **Decision**: 各テストシナリオに配置される `fbb_layout.json`（およびマルチスクリーン用 `fbb_layout_${screen}.json`）について、DTS を唯一の仕様（SSoT）とする厳格なノード名一致、必須メタデータ `params._componentName` の付与、およびダッシュボード本体側での対症療法的名前リマップの禁止を定めた。
  - **Rationale**: `S01_cpp_lfsr_sequencer` 等でレガシーな `vfpga_uart_1` 命名や `_componentName` 欠落が残り、ダッシュボード側のリファクタリング時に Dockview の `Loading ...` ハングや波形描画消失を引き起こした。シナリオごとに異なる非標準実装が放置される構造的要因を断ち、DTS と UI レイアウトの厳格な結合契約を明文化するため。
- **2026-11-27: ADR-SCN #002（旧 #015） 外部スケジューラ SFS 統合と汎用 M コアハードウェア割り込みリレー (`has_mcore_irq_out`) の導入**
  - **Decision**: `23_amp_mcore_sfs` において、`vfpga_timer@40000000`（純粋な RTL タイマー IP）と `amp_shared_mem@40001000`（RTL 記述ゼロの OCM/AXI BRAM 相当共有メモリ）の 2 ノードに責務分離した。あわせて `sim_traits.h` / `generator_rtl.py` に SFINAE トレイト `has_mcore_irq_out<T>` を追加し、RTL の `mcore_irq_out` 立ち上がりエッジを `remoteproc0/pid` への `SIGUSR1` 通知として中継する仕組みを導入した。また `simple-functions-scheduler` ソースは `10_amp_mcore_freertos` 等と同様にビルド時クローン（最新 `master`、`--depth 1`）＋ `.gitignore` / `--cleanall` 除外対象とした。
  - **Rationale**: FW 内部状態のレジスタを FPGA RTL に混入させず実機準拠の HW/SW 境界を保つとともに、ホスト疑似タイマースレッド（`pthread`）や FW 内の `/tmp/fbb/...` 依存を排除した 100% 実機透過なタイマー割り込み駆動（リンク時多態 BSP：`sigaction` / `sigprocmask`）を実現するため。
- **2026-12-15: ADR-SCN #003（旧 #016） `P01` / `P02` の内蔵シナリオ維持方針と外部プラグインへのオンボーディング導線位置づけ**
  - **Decision**: 専用コックピットペイン（`ros2*`）や異種 SoC HAL を含む `P01_frdmIMX` および `P02_robot_amr_ros2` について、外部プラグインリポジトリへ切り出さず `tests/scenarios/` 配下のビルトイン実践シナリオとして維持することを明文化した。ただし今後の新規ドメイン特化型アプリ（専用 UI ペイン群や独自外部プラントを伴う大型プロジェクト）は、原則として PPA / 外部 ESM DPPA を用いた独立プラグインリポジトリとして開発・配布する。
  - **Rationale**: 歴史的には外部 ESM DPPA 確立前の過渡期に F-BB コア側へ組み込まれた経緯があるものの、外部プラグインを一つも導入していない初期ユーザーにとって「要素技術 (`01`〜`25`) → 純粋ショーケース (`S01`) → 内蔵応用体験 (`P02` / `P01`) → 外部プラグイン導入」という明確な体験導線となり、プラグイン拡張の価値を直感的に伝える役割を果たしているため。

### 5. シナリオ別 UI レイアウト規約 (fbb_layout.json Specification & Invariants)

各テストシナリオ配下に配置される `fbb_layout.json`（および `fbb_layout_${screen}.json`）は、そのシナリオのハードウェア構成や検証目的に最適化された Web ダッシュボードのペイン配置を決定論的に復元するための設定ファイルである。シナリオ毎の実装のバラつきを防ぐため、以下の不変条件（Invariants）を厳格に順守すること。

#### 5.1 DTS を唯一の真実とするペリフェラル紐付け (DTS SSoT Binding)
- **ノード名の完全一致**:
  - `fbb_layout.json` 内でペリフェラルペイン（UART, GPIO, I2C, SPI 等）を指定する際、`id` および `params.id` / `params.name` に指定するデバイス名は、シナリオの `config.dts` に定義されたノード名（`vfpga_uart`, `vfpga_gpio` 等）と文字列として完全に一致しなければならない。
  - 根拠のない連番サフィックス（例: `vfpga_uart_1`）やハードコードされた別名の使用は厳禁とする。
- **複数同一ペリフェラルが存在する場合の規則**:
  - `config.dts` 側で `vfpga_uart0`, `vfpga_uart1` のように正式なノード名として命名されている場合のみ、その名称をそのまま使用する。

#### 5.2 ペイン定義とパラメータの必須規約 (Mandatory `_componentName` & ID Invariants)
- **`params._componentName` の必須付与**:
  - Dockview のシリアライズデータ内の全パネルにおいて、`params` オブジェクトには必ず対応するペイン識別子 `_componentName`（例: `"registerTracer"`, `"registerMonitor"`, `"dtsVisualizer"`, `"uartTerminal"`, `"chaosEngine"` 等）を含めなければならない。
  - これは、Dockview の別ウィンドウ切り離し（`PopoutWindow.jsx`）、タブヘッダーアクション（`DockHeaderActions.jsx`）、および動的レイアウト復元時において、コンポーネントの実体を一意に特定・解決するために必須の契約である。
- **標準ペイン ID 規則**:
  - コアペイン（正規 ID）: `registerMonitor`, `registerTracer` (互換エイリアス: `tracerPanel`, `tracer`), `dtsVisualizer` (互換エイリアス: `dtsPanel`), `gpioPanel`, `chaosEngine` (互換エイリアス: `chaosPanel`), `canAnalyzer` (互換エイリアス: `canPanel`), `transactionLogger`, `genericPeripheralPane`, `sdCard`, `hdmiOutput`
  - UART ペイン: `uartTerminal_<dts_node_name>` (例: `uartTerminal_vfpga_uart`, `multiInstance: true`, `params._componentName = "uartTerminal"`)
  - アドオン/外部ペイン: `plugin_<id>` または `panes/` で登録された正式な識別子

#### 5.3 標準マルチペイン構成の推奨構成 (Standard Layout Configuration)
組み込み検証シナリオにおける標準レイアウトは、以下の 4 分割構成を基本とする：
1. **左ペイン (Left)**: `registerMonitor`（レジスタ R/W および Trace チェックボックス操作）
2. **中央上ペイン (Center Top)**: `registerTracer`（レジスタ値の時系列波形グラフ、微小変化トラッキング）
3. **中央下ペイン (Center Bottom)**: `dtsVisualizer`（32-bit メモリマップ図 & AI Smart DTS Check）
4. **右ペイン (Right)**: `uartTerminal_<node_name>`（シリアル対話コンソール）
※ シナリオの特性に応じて `chaosEngine`、`canAnalyzer`、または DPPA アドオンペインを適宜追加・配置する。

#### 5.4 対症療法的マッピングの禁止とフェイルファースト (Strict Ban on Ad-Hoc Mapping)
- ダッシュボード本体（`App.jsx` や `server.js`）に、特定シナリオのレイアウトのズレを吸収するための局所的な名前変換（例: `dev === 'vfpga_uart_1' ? 'vfpga_uart' : dev` 等）を書き込んではならない。
- 不整合が存在する場合は、必ずシナリオ側の `fbb_layout.json` を修正し、常に DTS を「唯一の正解」として整合させること。

### 6. AIとの協調に関する指針 (AI Collaboration Policy)
- **マニフェスト優先の維持**: テストシナリオの構成を変更するようなタスクがある場合、必ずこのマニフェストの更新が人間に承認される前にコード修正に着手してはならない。
- **インテント・コメントの付与**: テストコード（`main.c`等）に機能追加する際は、ポインタの所有権や前提条件、意図を記述した `@intent` コメントを必ず付与する。
- **テスト自動検証の義務**: シナリオの変更時、AIは自律的に `scenario_runner.sh` または `run_tests.sh` に加え、必要に応じて全体のリグレッション確認のために `tests/regression_test.py` を実行し、変更後の動作確認と、他のシナリオへの影響がないことを自己検証しなければならない。
