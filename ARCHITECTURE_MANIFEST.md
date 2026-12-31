# ARCHITECTURE_MANIFEST: FPGA-BoardlessBench (F-BB)

これは、FPGA-BoardlessBench (F-BB)プロジェクト全体の運用・開発インフラに関わるポリシーである.

---

## Part 1: このマニフェストの取扱説明書 (Guide)

### 1. 目的 (Purpose)
本マニフェストは、Linux上でのFPGAエミュレーション環境構築における「北極星」として、開発者とAIが共有する普遍的な原則と設計判断を記録する。これにより、場当たり的な実装を防ぎ、長期的な保守性と実機との高い互換性を担保する。

### 2. 憲章の書き方 (Guidelines)
- **原則:** 「なぜ（Why）」を記述する。トレードオフの判断背景を明記すること。
- **具体性:** 抽象的な表現を避け、検証可能な目標や境界条件を定義する。
- **優先順位:** 常にこのマニフェストを実装コードよりも優先する。

### 3. リスクと対策 (Risks and Mitigations)
- **リスク:** 実機ドライバの複雑な挙動を再現しきれない。
- **対策:** 実機でのパケットログをキャプチャし、エミュレータ側で「リプレイ」できるテスト機構を設計に含める。

### 4. サブ・マニフェスト (Sub-Manifests)
- **[Scripts Generator](./scripts/ARCHITECTURE_MANIFEST.md)**: DTS から環境を自動生成するコア・ロジックの設計。
- **[Dashboard Interface](./dashboard/ARCHITECTURE_MANIFEST.md)**: 診断ダッシュボードと可視化レイヤーの設計。
- **[Test Scenarios](./tests/scenarios/ARCHITECTURE_MANIFEST.md)**: 各テストシナリオの共通原則、禁止事項、および個別シナリオの役割定義。
- **[i.MX HAL Scenario](./tests/scenarios/P01_frdmIMX/hal/ARCHITECTURE_MANIFEST.md)**: 実機とシミュレータ環境における UART/GPIO の差異を吸収し、コードの透過性を担保する i.MX HAL の設計。
- **[AMR ros2_control Scenario](./tests/scenarios/P02_robot_amr_ros2/ARCHITECTURE_MANIFEST.md)**: 自律移動ロボット（AMR）の差動二輪運動学、UIO 1kHz リアルタイム制御ループ、および Web コックピットの統合設計。

---

## Part 2: マニフェスト本体 (Content)

### 1. 核となる原則 (Core Principles)
- **原則 1: 実機透過性の維持 (Hardware Transparency)**
  - **内容:** アプリケーション側のソースコードに「エミュレーション用の条件分岐」を一切持ち込まない。
  - **理由:** 実機環境とエミュレーション環境で同一のバイナリを動かすことで、環境依存のバグ混入を構造的に排除するため。
- **原則 2: 意図駆動エミュレーション (Intent-Driven Emulation)**
  - **内容:** RTLを100%完璧に再現することよりも、アプリケーションが期待する「レジスタの応答」や「プロトコルの振る舞い」を正しく返すことを優先する。
  - **理由:** FW開発のスピードを最大化するため。詳細なタイミング検証は[Verilator](./docs/architecture/AddInfo_verilator.md)等に責務を分離する。
- **原則 3: 単一の情報源 (Single Source of Truth) としての Linux DTS と GTR 仮想レジスタ契約の分離**
  - **内容:** ハードウェアの物理構成（ベースアドレス、バス構成、割込み、クロック等）は Linux カーネル完全準拠の純粋な `config.dts` のみを唯一の情報源とする。一方、仮想ハードウェアプロトタイピングのためのレジスタマップ定義は、DTS に独自属性を直書きせず `config.gtr` (General Tree Registers) としてノード参照結合（`&node { registers = ...; };`）により分離記述する。Shim（Cコード）、RTLスケルトン、GDB スクリプト等は `config.gtr`（またはフォールバックとして `config.dts`）から自動生成する。
  - **理由:** Linux デバイスツリーの標準規約に反する独自拡張（DTSへのレジスタ直書き等）を排除し、初学者が本物のLinuxカーネル開発に通用する正しい知識を身につけられるようにするとともに、実機 Linux 環境へ `config.dts` を無修正で 100% 透過移行可能にするため。
- **原則 4: ビルド責務の分離 (Separation of Build Responsibilities)**
  - **内容:** プロジェクトルートの `CMakeLists.txt` は、FPGA-BoardlessBench (F-BB)自体の「コアコンポーネント（Shimや仮想ロジックエンジン本体）のコンパイル」および対象シナリオの統合ビルドに専念する。DTS/GTRからのコード自動生成は `scripts/gen_vfpga.py` へ、全テストシナリオの順次実行制御は `fbb test` / `tests/regression_test.py` / `tests/run_tests.sh` 側に委譲する。
  - **理由:** 共通基盤であるシミュレータのビルドと、各テストシナリオの実行・検証サイクルを明確に分離することで、インフラ設定の肥大化・複雑化を防ぐため。
- **原則 5: フェイルファーストとクリーンログの義務 (Fail-Fast and Clean Logs)**
  - **内容:** テストランナーやビルドスクリプトは、CコンパイラやVerilatorでエラーが発生した時点で即座に実行を停止（`exit 1`）しなければならない。「ビルドに失敗しているのに、古いバイナリを使ってテストが無理やり成功してしまう（False Positive）」状態を許容しない。また、学習者の混乱を防ぐため、コンパイラのWarning（警告）も極力ゼロに保つ。
  - **理由:** エラーの隠蔽による誤った学習やデバッグの長期化を防ぎ、学習者が自身のコードの問題点に即座に気づける健全なフィードバックループを維持するため。
- **原則 6: シナリオの自律性と可搬性 (Scenario Autonomy & Portability)**
  - **内容:** 各テストシナリオは、単体で「ビルド (`CMakeLists.txt`)」「実行 (`run.sh`)」「解説 (`README.md`)」を完結させなければならない。また、ビルド環境は特定のOSやツールに依存させず、標準的な環境変数を尊重する。
  - **理由:** 学習者が特定の課題に集中して取り組めるようにするとともに、FPGA-BoardlessBench (F-BB) で作成したソースコード一式を、そのまま PetaLinux 等の実機プロジェクトへ移行可能にするため。
- **原則 7: 学習者視点の徹底と内部ロジックの隠蔽 (Learner-Centric Purity)**
  - **内容:** `tests/`（およびその配下の `scenarios/`）ディレクトリには、学習の対象となるファイル（`config.dts`, `vfpga_top.v`, `main.c` 等）のみを配置し、FPGA-BoardlessBench (F-BB)特有の内部事情に関するファイル（例：シミュレータのC++ドライバなど）は絶対に配置しない。内部ロジックは `src/` や `scripts/` で隠蔽、または自動生成によって解決する。
  - **理由:** 学習者が「どこまでが一般的なFPGA/Linux開発の知識で、どこからがFPGA-BoardlessBench (F-BB)特有の仕組みなのか」を混同して混乱するのを防ぐため。学習のノイズとなる情報は裏側に隠し、本来の学習対象（Verilog, DTS, FW）に100%集中できるピュアな学習環境を維持する。

### 2. 主要なアーキテクチャ決定の記録 (Key Architectural Decisions)

本プラットフォームのこれまでの進化における主要な設計合意と決定（Decision）、およびその設計根拠（Rationale）の記録です。

> [!NOTE]
> **【設計決定（ADR）の参照と位置づけ】**
> 本節では、上記の「核となる原則」を具現化する過程で下された、特に重要な設計合意（ADR #004〜#019）を抜粋して記録しています。
> 各決定は、F-BBの進化に伴う技術的課題の解決策と将来への影響を明確に定義したものです。過去のすべての詳細な意思決定履歴や議論の推移については、**[AddInfo_history.md](./docs/architecture/AddInfo_history.md)** を参照してください。

#### **ADR #004: マジックナンバーによる暫定ルーティングから、型安全な構造体コンテキスト管理（`FbbDeviceContext`）への移行**
* **背景と課題**: 
  当初、C-Shim (`libfpgashim.c`) では仮想ファイル記述子 (FD) の判定として `-100` や `-200` といったマジックナンバーとインクリメントオフセットをフラットな配列として扱っていました。その後、Zynqのデバイス命名規則 (例: `/dev/i2c-0`) に合わせた動的アドレス抽出処理を追加した際、C言語の偽値判定 (0番ポート) の仕様によりバグが混入し、一時的に `bus_id + 1` という「その場しのぎのパッチ」で解決せざるを得ない技術負債が発生しました。
* **決定事項**:
  この状態はF-BBの基本理念である「堅牢性と実機透過性」に反するため、即座にマジックナンバー判定を全面廃止。`FbbDeviceType` 列挙型および `FbbDeviceContext` 構造体によるメモリ空間上の厳格な状態追跡エンジンへとリファクタリングを行いました。また、OSがFDを再利用（リサイクル）した際の状態不整合を防ぐため、`close` システムコールもインターセプトしてSlot状態を自動クリーンアップする機構を組み込みました。
* **設計根拠**:
  「動けばよい」という場当たり的なパッチをそのまま放置することは、商用SoC開発に耐えうる信頼性を損なう重大なリスクとなります。型安全かつリソース競合に強い高信頼なインターセプト基盤を再構築し、開発者に対して一貫した設計品質と信頼性を示すための重要な意思決定です。

#### **ADR #005: 疎結合なサードパーティ・ペリフェラル・プラグイン・アーキテクチャ (PPA) と動的発見エンジンの導入**
* **背景と課題**: 
  従来の仮想ペリフェラル（EEPROM, Flash, ADC, OLED等）は、コントローラ (`vlogic_controller.py`) の `LAUNCHER_REGISTRY` 辞書に直接ハードコードされ、メインの CMake に一体として組み込まれていました。この構造では、半導体・ペリフェラル製造メーカー（NXP, ST, Microchip, Bosch等）やサードパーティが自社デバイス用の F-BB 対応仮想モデルを独立して開発・パッケージ化・配布することが極めて困難でした。
* **決定事項**:
  1. **ハードコード辞書の完全撤廃と `fbb-plugin.json` マニフェストの標準化**: コントローラのハードコード辞書を廃止し、ペリフェラルモデルを独立リポジトリとして単体ビルド・配布可能な `fbb-plugin.json` パッケージ構造へ再設計します。
  2. **5つの探索パスによる動的発見エンジン (Dynamic Plugin Discovery)**: DTS 内の `compatible` 名に基づき、シナリオローカル/プロジェクト/ユーザー/システム/環境変数の 5 段階からプラグインを自動検出・動的起動するエンジンを導入します。
  3. **DTS による「仮想ブレッドボード配線」の設計意図 (Why)**: 実機でジャンパーピンを挿す工程を DTS 上の `reset-gpios` や `interrupts` としてソフトウェア記述させ、プラグイン側のピン番号ハードコードを排除。動的ピンマッピング・リアルタイム割り込みルーティング・100% ソースコード透過性を全ペリフェラルで保証します。
  4. **ダッシュボード「共通ペイン規格 (Generic Peripheral View Pane)」の確立**: フロントエンドに依存していた特定デバイス UI コード（`OledPanel` 等）を一掃し、JSON 宣言型 UI や Canvas ストリームをそのまま描画する共通ペイン規格を導入します。
  5. **学習者ディレクトリへの一時ファイル生成ゼロ化と `/tmp/fbb/<scenario_name>/` への自動カプセル化**: 疑似データファイル (`mock_file`) やソケット・一時ファイルは、学習者のシナリオ領域 (`tests/scenarios/`) に一切生成させず、すべて `/tmp/fbb/<scenario_name>/` 配下へシステム側で自動補正・隠蔽してカプセル化します。
* **設計根拠**:
  F-BB 開発者が世界中のすべての周辺機器を自前で保守することは不可能です。メーカーやコミュニティが「自社のデバイス用 F-BB ライブラリを自主的に提供したくなる環境」を創出することこそが、F-BB を世界標準のエミュレーションプラットフォームへ成長させる唯一の道であるという確固たる設計決定に基づきます。

#### **ADR #006: Zynq AXI CDMA 同期 `memcpy` エミュレーションと事前境界エラーチェックの導入**
* **背景と課題**:
  DMA（Direct Memory Access）エミュレーションにおいて、重厚な物理バスやクロックシミュレーションを行うと転送速度低下および複雑なスレッド同期（Mutex）によるデッドロック・レースコンディションを引き起こすリスクがありました。
* **決定事項**:
  1. **トリガー書き込みフック**: Zynq 仕様に厳格準拠し、`BTT` (`0x28`) または `MM2S_LENGTH` (`0x28`) レジスタへの Write をトリガーとして転送を起動。
  2. **広帯域ホストメモリを活用した即時 `memcpy`**: ホスト PC のメモリ帯域（DDR4/DDR5: 30〜100 GB/s）を活用し、C-Shim 内で同期的（ミリ秒以下）に `memcpy` を即時完了。
  3. **事前アライメント＆厳格なエラー再現**: 32-bit アライメント違反時の即時転送拒否（`DMADecErr`）、アンダーラン時の領域外 Stale Data 残留、オーバーラン時のデータ切捨て（`OVERRUN_ERR`）を 100% 実機透過で再現。
* **設計根拠**:
  複雑なスレッド排他制御を排除して安定性と高速レスポンスを確保しつつ、ファームウェア側のエラー処理ロジックの学習・検証価値を両立させるため。

#### **ADR #007: AMP Mコア AXI CDMA オフロード制御とリアルタイム DMA エミュレーションの導入**
* **背景と課題**:
  組み込みシステム開発において、Aコア (Linux) の CPU リソースを消費せず Mコア (Cortex-M / ベアメタル) へ DMA 転送処理をオフロードする設計パターンを、F-BB 上で安全かつ 100% 実機透過で検証する環境が必要でした。
* **決定事項**:
  1. **CDMA IP レジスタモデルの 100% 共通利用**: ADR #006 で構築した AXI CDMA IP (`xlnx,axi-cdma-1.00.a` @ `0x40002000`) レジスタモデルおよび C-Shim インターセプトエンジンを変更なく 100% 共通再利用。
  2. **AMP オフロードと remoteproc ライフサイクル連携**: Aコアから Mコアファームウェア (`mcore_cdma.c`) を `remoteproc` 経由で起動し、Mコアが自律的に CDMA レジスタおよび共有 DRAM メモリ (`0x40000000` ↔ `0x40003000`) を直接 MMIO 制御。
  3. **100% ピュア C 実装 (`__builtin___clear_cache`) の維持**: Mコア側 C コードにおいても `#if` プリプロセッサ条件分岐を全廃し、ホスト PC 上での高速リダイレクトと実機 Zynq/ZynqMP RPU での 100% 実機動作を完璧に両立。
* **設計根拠**:
  ヘテロジニアス AMP システムにおけるリアルタイム DMA オフロードの学習価値を提供しつつ、コアエミュレーションエンジンの破壊的変更をゼロに抑えて堅牢性と単一情報源 (Single Source of Truth) を維持するため。

#### **ADR #008: UIO 非同期割り込み（IRQ）エミュレーションと `eventfd` 直接 FD 化・sysfs 動的検出の導入**
* **背景と課題**:
  既存の F-BB は UIO の MMIO アクセスやポーリング処理に主眼が置かれており、実機ファームウェアや汎用ミドルウェアで多用される **「割り込み駆動型ドライバ（`/dev/uio*` に対する `read()` / `poll()` / `select()` / `epoll` 待機、`O_NONBLOCK` 制御、および `/sys/class/uio/*` によるデバイス動的検出）」** の透過的検証手段が不足していました。
* **決定事項**:
  1. **C-Shim での `eventfd` FD 直接返却**: `open("/dev/uio*")` 時に Linux ネイティブの `eventfd(0, EFD_CLOEXEC)`（`O_NONBLOCK` 指定時は `EFD_NONBLOCK` 付与）を生成して FD 自体を直接アプリケーションへ返却し、`dup` / `dup2` / `dup3` / `close` 時の `FbbDeviceContext` 同期および二重クローズ防止を組み込みます。これにより **`poll()` / `select()` / `epoll` や `O_NONBLOCK`（`EAGAIN`）がカーネル標準機構として透過動作**します。
  2. **IRQ 通知と 4 バイト `read()` 互換変換**: 内部リスナースレッド（`uio_irq_listener_thread`）は UIO `write()` フックを避けて `original_write` で `eventfd` を直接駆動し、`read()` は 8 バイト `eventfd` 値を標準 UIO 仕様の 4 バイト（`uint32_t`）割り込み積算回数へ変換して返却します。
  3. **割込有効/無効制御 (`write`)**: FW が `/dev/uio*` へ `1`（unmask）または `0`（mask）の `uint32_t` を書き込む制御応答を透過的に捕捉します。
  4. **`/sys/class/uio/` 仮想 sysfs 動的検出**: `vlogic_controller.py`（および C-Shim 遅延フォールバック）により `/tmp/fbb/sys/class/uio/<uioX>/{name,version,event,maps/map0/*}` を生成し、`open*` / `fopen*` / `opendir` / `access` / `faccessat` / `stat` / `lstat` / `fstatat` のパスリダイレクトにより `/dev/uio*` ハードコード不要の汎用探索をサポートします。
  5. **`/dev/udmabuf*` および軽量キャッシュ同期検証 (`ikwzm,u-dma-buf`)**: `parser.py` / `models.py` / `generator_shim.py` / `generator_rtl.py` / `vlogic_controller.py` / `libfpgashim.c.template` に `u-dma-buf` サポートを統合。`/tmp/fbb/sys/class/u-dma-buf/<name>/{phys_addr,size,sync_mode,sync_offset,sync_size,sync_direction,sync_for_cpu,sync_for_device,dma_coherent}` の生成・パスリダイレクト（書込み時の sysfs 互換 `O_TRUNC` 付与）・境界チェック付き `mmap` に加え、二面コピーを行わない軽量な状態追跡（`FBB_UDMABUF_CACHE_CHECK=0` または `O_SYNC` / `dma-coherent` 時は無効化）により、`sync_for_device` / `sync_for_cpu` の呼び忘れ・方向誤り・範囲不足・範囲超過をリアルタイム検知して `/tmp/fbb_protocol_violations.log`（Transaction Logger 連動）へ記録します（検証シナリオ: `20d_udmabuf_dma_stream`）。
  6. **`/dev/input/event*` 最小 `evdev` 入力エミュレーション (`linux,evdev-touch` / `touchscreen`)**: 市販の HDMI＋USB HID タッチモニターおよび I2C/SPI タッチパネルが Linux アプリ層で収束する `/dev/input/event*` を抽象境界として定義。USB ホストスタックの過剰なエミュレーションを避け、名前付き FIFO（`/tmp/fbb_evdev_<eventN>`、Shim 側で `O_RDWR` オープン）と最小限の `ioctl`（`EVIOCGVERSION` / `EVIOCGID` / `EVIOCGNAME` / `EVIOCGBIT` / `EVIOCGABS`）により `poll()` / `read()` / `O_NONBLOCK`（`EAGAIN`）を透過提供します。ダッシュボード `HDMI Output` の `Touch: ON` 入力は単一の `input:evdev` 経路で 24 バイト Linux `struct input_event` へ変換して配送し、重複経路だった DPPA 向け `hdmiPointer` / `SYNC_HDMI_POINTER` は廃止しました（検証シナリオ: `24_hdmi_evdev_touch`）。
  7. **`/dev/snd/pcmC0D0p` 最小 `ALSA` PCM 再生エミュレーション (`linux,alsa-pcm` / `sound-card` / `i2s-pcm`)**: `alsa-lib` 全機能の再実装を避け、カーネル ABI ヘッダー（`<sound/asound.h>`）準拠の再生専用最小境界を定義。固定 `48 kHz / S16_LE / 2ch` インターリーブ・名前付き FIFO（`/tmp/fbb_alsa_<name>`、`O_RDWR | O_NONBLOCK`）・stats サイドカー（`/tmp/fbb_alsa_<name>.stats`）・最小 `ioctl`（`PVERSION` / `INFO` / `HW_REFINE` / `HW_PARAMS` / `SW_PARAMS` / `PREPARE` / `WRITEI_FRAMES` / `DELAY` / `STATUS` / `DRAIN` / `DROP` 等）・`write()` 互換・実時間消費に基づく `XRUN (EPIPE)` 検出を提供します。ダッシュボード側は `audio:pcm`（バイナリ）→ `AudioWorklet`（`Audio: OFF / ON` 連動、無音挿入）で再生します（検証シナリオ: `25_alsa_audio_pcm`）。
* **設計根拠**:
  ファームウェアソースコードに条件分岐（`#ifdef`）を一切挟まず、プロダクション水準の割込駆動コードがそのまま動作する 100% 実機透過性を達成し、検証対応範囲を劇的に拡張するため。

#### **ADR #009: 統一 CLI ツールキット (`fbb-cli`) および PPA 拡張仕様の導入**
* **背景と課題**:
  サードパーティペリフェラルや自作アドオンの導入・配布において手動クローン・パス移動の手間が存在したこと、および新規シナリオ雛形構築・DTS アドレスマップ確認の手順が個別スクリプトに分散していました。
* **決定事項**:
  1. **統一 CLI `fbb-cli` (`bin/fbb` / `./fbb`) の導入**: スタンドアロン Python3 実行形式による単一エントリポイントを構築。Windows/Docker 間の引数欠落を防止するシェルラッパーを配置。
  2. **雛形生成・ランナー・インスペクター・プラグイン管理の統合**: `fbb new` (雛形作成), `fbb test` (ビルド・検証), `fbb inspect` (DTS 32-bit MMIOマップ一覧), `fbb plugin list/man/validate/install/link/remove` (アドオンパッケージ管理および実行マニュアル表示) をサポート。
  3. **PPA 拡張仕様と2通りの開発スタイル支援（Light User vs Heavy User）**:
     - `fbb plugin man`: 1画面 Quick-Run Card 内で、ライトユーザー向け（シナリオ内 Python/C スクリプトへの VS Code ダイレクト起動案内）およびヘビーユーザー向け（ワークスペース全体の直接編集案内）の両開発スタイル向けガイダンスを自動探索・提示。
     - `fbb plugin link / remove`: 開発者自身の作業リポジトリ（`/workspaces`）で Git バージョン管理を行いながら即座にリンク・検証できる `npm link` スタイルの開発者モードを導入。`remove` 時はシンボリックリンクのみを安全に解除し、作成した RTL や C++ ソースコードを 100% 保護。
     - マニフェストに `bus_type: "raw_pins"` を追加定義。
* **設計根拠**:
  サードパーティ・アドオンメーカーの参入障壁を撤廃し、研修生・開発者のオンボーディングコストを極小化するため。

#### **ADR #010: トランザクション・ロガー＆プロトコル・アサーション・エンジンの導入**
* **背景と課題**:
  実機 FPGA/SoC で FW が Read-Only レジスタや未定義アドレスへ誤って Write を行った際、ハードウェアが暗黙に無視（Silent Failure）するため、波形アナライザ等での原因究明に長時間を要していました。
* **決定事項**:
  1. **DTS レジスタアクセスマスク拡張とデフォルト `RW` 補完**: `config.dts` 内で `"STATUS @ 0x04 : RO"` や `"TRIG @ 0x08 : WO"` の属性指定をサポート。属性省略時は自動で `: RW` として処理し、全 32 テストシナリオ（当時、現行 42 シナリオ）に対する 100% 完全上位互換性を保証。
  2. **C-Shim 内アクセス違反のアサーション検出**: `libfpgashim.so` にて Read-Only レジスタへの Write や Write-Only レジスタからの Read 試行をリアルタイム捕捉。標準エラー出力へ赤字アサートメッセージを即時出力するとともに、`/tmp/fbb_protocol_violations.log` へ構造化ログを追記。
  3. **DTS 括弧付き論理名記法 `NAME(LOGICAL)` と ASan / ガードページとの完全共存**: 括弧付き論理名パースに干渉せず、AddressSanitizer や `PROT_NONE` ガードページと合わせて多層防御を形成。
  4. **実機透過性100%とアサーションエンジンのトレードオフ境界の明確化**: ホスト環境での超高速な生のポインタ直叩き（例: `*(volatile uint32_t*)ptr = val`）は実機透過性100%を優先し、シミュレータ専用ロジックを持ち込まずオーバーヘッドゼロでネイティブ動作します。Transaction Logger やリアルタイムアクセス違反チェック機能は、C-Shim トラッカー関数（`fbb_write_reg` / `fbb_read_reg`）や HAL API を介したアクセスにおいて発動します。これによりFWコードの実機透過性とデバッグログ解析性の双方が両立されます。
* **設計根拠**:
  GTKWave 波形（.vcd）を開く前にテキスト・ログレベルでレジスタ設定ミスをミリ秒で切り分け可能とし、F-BB を物理基板以上の超高速検証プラットフォームへ進化させるため。

#### **ADR #011: 決定論的シード再現型カオス・障害注入エンジンとWebダッシュボード統合マルチコア・ライフサイクル管理の導入**
* **背景と課題**:
  実機組み込み開発において、宇宙線、接触不良、電気的ノイズ、CANバス過負荷などによる偶発的ハードウェア異常（I2C NACK、SPIビット化け、DMAバスエラー、CANパケット損失等）に対するファームウェアの耐障害性・自動復旧ロジックを検証することは極めて困難でした。また、障害発生時の挙動をバグ修正後に同一条件で再試行するための「決定論的再現性（Determinism）」および、テスト中の各コア（Aコア/Mコア）の個別再起動・状態復帰手段が不足していました。
* **決定事項**:
  1. **SplitMix64 初期化 + `xorshift128+` PRNG による決定論的カオスエンジン**:
     C-Shim (`libfpgashim.c.template`) 内に 64-bit シードから状態配列を生成する SplitMix64 と高速な `xorshift128+` PRNG を組み込み。同一シード（`FBB_CHAOS_SEED`）を与えることで、全く同一の障害注入シーケンスを 100% 決定論的に再現。
  2. **無効時の実質ゼロオーバーヘッド保証**:
     カオスモードが無効（`FBB_CHAOS_MODE=0` または未設定）の場合、チェック処理は単一の高速インライン条件分岐（`if (__builtin_expect(!g_chaos_enabled, 1)) return;`）のみとなり、通常のファームウェア実行に計測可能なオーバーヘッド・遅延を発生させない。
  3. **マルチプロトコル障害モデルの網羅**:
     I2C（確率的 NACK / タイムアウト ETIMEDOUT）、SPI（データバッファのランダムビット反転）、UIO（割り込み待機タイムアウト）、CDMA（非アライメント DecErr 偽装）、SocketCAN（パケット暗黙ドロップ）、AXI4 Master（バス競合・ランダムストール）、および Plant-in-the-Loop `FbbPlantBridge`（外部物理プラント入力バス `plant_in_bus` への決定論的 1bit 反転 `plant_bitflip`）をサポート。注入結果は `/tmp/fbb_chaos_injection.log` へ構造化ログとして即時記録。
  4. **Web ダッシュボード `ChaosPanel` と個別マルチコア・ライフサイクル制御**:
     ダッシュボードに `ChaosPanel` を追加し、Off / Random / Fixed モード切替、シード再生成（Reroll）、障害率（0.1%〜100%）スライダー、対象ペリフェラル選択、および CLI 再現コマンド（`fbb test <scenario> --chaos --seed ...`）のワンクリックコピー機能を提供。さらに、停止した特定コアのみを個別に起動・再試行できる選択的マルチコア・ライフサイクル管理 API（`/api/scenario/restart`）と、再起動・再接続時にもコンソール出力を失わない 64KB メモリ内 UART リングバッファ（`vlogic_controller.py` 内 `history_buffer` および `server.js` 内 `uartLogs` 5000文字キャッシュ）を統合。
* **設計根拠**:
  ハードウェア異常系テストを「手作業の物理ショート」や「再現困難な偶発障害」から解放し、CI/CD やローカル開発において 1行のコマンドとシード値だけで誰でも即座に異常系・自己復旧シーケンスを100%再現・検証できるテスト基盤を実現するため。

#### **ADR #012: ros2_control ハードウェア境界の最小セット検証 (Scenario 22) とゼロインストール互換レイヤーの導入**
* **背景と課題**:
  ロボットソフトウェア開発においてデファクトスタンダードである `ros2_control` との実機透過なハードウェア境界（UIO MMIO / 1kHz リアルタイム制御ループ / 双輪エンコーダ）の検証が必要とされていたが、検証のために巨大な ROS 2 ディストリビューション（数GB〜10GB超）のローカル環境へのインストールを強制することは F-BB の「軽量・可搬・Learner-Centric Purity」の理念に反していました。
* **決定事項**:
  1. **ゼロインストール互換レイヤーのヘッダー内提供**:
     ROS 2 の `hardware_interface::SystemInterface` の中核 API（`on_init`, `on_activate`, `read`, `write`, `export_state_interfaces`, `export_command_interfaces`）を、外部依存ゼロの純粋な C++17 ヘッダーとして設計・提供。
  2. **1kHz 決定論的リアルタイムジッター＆セーフティ検証**:
     UIO 割り込み同期（1ms 周期）によるジッター計測、双輪エンコーダ閉ループ制御、ハードウェア E-STOP 即時遮断、プロトコル・アサーション検知、32-bit カウンタ折り返し（Wrap-around）耐性を網羅的に検証する `22_ros2_control_minimal` を新設。
* **設計根拠**:
  数秒でビルド・CI 実行可能な軽量性を維持しつつ、ROS 2 連携における最も重要かつ障害の多発するハードウェア/ソフトウェア境界を実機透過に保証するため。

#### **ADR #013: 自律移動ロボット (AMR) 向け ros2_control 実践シナリオ (P02_robot_amr_ros2) と 2-Tier DPPA/PPA コックピットの導入**
* **背景と課題**:
  `22_ros2_control_minimal` の基盤技術を受け継ぎ、実製品相当の差動2輪 AMR スタック（運動学・オドメトリ・ROS 2 テレメトリ）を検証する実践シナリオ `P02_robot_amr_ros2` を導入するにあたり、Web ダッシュボードにおけるコックピット機能の提供方法が課題となりました。単一の巨大ペインに全情報を詰め込むアプローチでは、DPPA のマルチモニター分離・Pop-out（`createPortal`）機能が活かせず、またロボット固有の描画コードがコアダッシュボードに侵入する懸念がありました。
* **決定事項**:
  1. **DPPA を最大活用する 4画面特化型ペイン構成**:
     コックピットを `ros2ControlStatus` (Lifecycle/Jitter), `ros2JointWaveform` (N-joint dynamic tracking), `ros2TeleopConsole` (Twist `/cmd_vel` joystick & E-STOP), `ros2PoseMap2D` (2D Canvas Map) の4つの特化型ペインに完全分離。
  2. **2-Tier DPPA/PPA アーキテクチャの確立**:
     - **Tier 1 (汎用コア)**: ライフサイクル監視、マルチジョイント波形、Twist 操作卓をロボットの種類に依存しない汎用 React コンポーネントとして提供。
     - **Tier 2 (PPA データ駆動アドオン)**: 2D 姿勢マップにおいて車体寸法、トレッド幅、車輪配置、ミッションプリセットをシナリオローカルの `amr_manifest.json`（Single Source of Truth）から REST API 経由で動的取得して描画。
* **設計根拠**:
  ダッシュボードコアに特定ロボットの寸法や挙動をハードコードすることを構造的に排除し、マルチモニター環境での優れたデバッグ体験と極めて高い再利用性・可搬性を両立させるため。

#### **ADR #014: シナリオ別 UI レイアウト契約 (`fbb_layout.json`) と DTS 整合性の標準化**
* **背景と課題**:
  シナリオごとにレガシーなノード名や必須メタデータの欠落が混在し、ダッシュボード側での表示異常やレイアウト復元時のハング要因となっていました。
* **決定事項**:
  各シナリオの `fbb_layout.json`（および `fbb_layout_${screen}.json`）において、DTS を唯一の仕様（SSoT）とする厳格なノード名一致、`params._componentName` の付与、およびダッシュボード側での対症療法的リマップ禁止を標準化（詳細規約は [tests/scenarios/ARCHITECTURE_MANIFEST.md](./tests/scenarios/ARCHITECTURE_MANIFEST.md) を参照）。
* **設計根拠**:
  シナリオと Web ダッシュボード UI 間の結合契約を明文化し、回帰と保守負債を構造的に排除するため。

#### **ADR #015: Linux標準Device Tree (DTS) の完全維持とGeneral Tree Registers (GTR) 仮想ハードウェア定義分離アーキテクチャの導入**
* **背景と課題**:
  従来の F-BB では、DTS ファイル（`config.dts`）内に `registers = "CTRL @ 0x00", ...;` のような独自拡張プロパティを記述していました。しかし、Linux カーネルコミュニティにおいて Device Tree はハードウェアトポロジとアドレス配置を記述するための厳格な規約の下で管理されており、カーネル開発においてレジスタマップを DTS に記述することは禁忌とされています。この F-BB の独自運用は、初学者が「DTS とはレジスタマップを定義するものだ」と誤解し、実務やオープンソース開発の場で深刻な不利益や混乱を被るリスクを抱えていました。
* **決定事項**:
  1. **ハードウェア定義の 2 層分離**:
     - **`config.dts` (Device Tree Source)**: `compatible`, `reg`, `interrupts`, `clocks` などの upstream Linux カーネル公式プロパティのみで構成される純粋な標準 DTS として維持。実機ボード（Yocto/PetaLinux等）と 100% 同一のファイルを共有。
     - **`config.gtr` (General Tree Registers)**: `/include/ "config.dts"` によって標準 DTS を取り込み、ノード参照（`&node_label { registers = ...; };`）形式で仮想ハードウェアのレジスタマップ仕様を結合する独立した定義ファイルとして新設。
  2. **パーサーの後方互換性とフォールバック**:
     `scripts/vfpga/parser.py` において `/include/` および `#include` 構文の再帰的展開と `&label` ノード参照マージ（ノード名フォールバックを含む）をサポート。テストランナーおよび CLI（`bin/fbb`）は `config.gtr` を最優先で探索し、存在しない場合は既存の `config.dts` へ透過的にフォールバック。
  3. **エコシステム全体への一括展開**:
     F-BB コア（現行 42 シナリオ：うちレジスタ定義を持つ 35 シナリオを `config.gtr` 分離、残り 7 シナリオは純粋な `config.dts` のみ）、`RetroCoreTracer-FBB`、`SpaceGuidance-FBB`、`GridAligner-FBB` の全プロジェクトにおいて、一貫して `config.dts` と `config.gtr` の分離を推進・適用。
* **設計根拠**:
  初学者がプロフェッショナルな組み込み Linux 開発への第一歩を踏み出す際、誤ったアンチパターンを植え付けることなく、Linux 標準の正しいデバイスツリーを体得させると同時に、F-BB の強みであるアジャイルな仮想ハードウェアプロトタイピングの利便性を完璧に両立させるための最重要の倫理的・技術的決定です。

#### **ADR #016: 外部ハードウェア仕様からの `config.dts` / `config.gtr` 抽出・生成パイプライン (`fbb import` / `convert`) の導入**
* **背景と課題**:
  既存の FPGA IP や Verilog HDL 回路を F-BB へ持ち込む際、レジスタマップを手作業で DTS/GTR へ書き起こす作業は転記ミスを誘発し、実機 FPGA 資産の導入における負担となっていました。
* **決定事項**:
  1. **HDL 静的解析エンジン (`VerilogImporter`)**:
     Verilog ソースコードから `case (addr)` や `if (addr == ...)` によるアドレスデコード、`assign r_data = ... ? ... : ...` による三項演算子での読み出し、パラメータ定数、およびインラインコメント注記を抽出し、メモリマップドレジスタ仕様を自動特定。
  2. **標準 DTS / GTR ペア出力 (`GtrEmitter`)**:
     解析結果から、upstream Linux 完全準拠の `config.dts` とノード参照結合形式の `config.gtr` を自動出力する CLI コマンド `fbb import`（別名 `convert`、内部抽出モジュールは `scripts/v2gtr.py`）を統合。
* **設計根拠**:
  手動記述コストと人的エラーをゼロにし、既存の Verilog/SystemVerilog 資産をワンコマンドで F-BB 上の仮想ベンチへと即座に移行可能にするため。

#### **ADR #017: Verilator AXI Master サイクル精度バス競合・ストール注入エンジン (`AxiStallEngine`) の導入**
* **背景と課題**:
  SoC 上で AXI Master（オーディオDMA、ビデオDMA、CDMA等）が動作する際、他バスマスタとの調停競合によって `BREADY` / `RREADY` / `WREADY` が数十サイクル待たされる「バスストール」が発生し、FIFO アンダーラン等のリアルタイム障害を引き起こしますが、従来のシミュレーションではバス遅延が再現できませんでした。
* **決定事項**:
  1. **C++17 SFINAE トレイト (`sim_traits.h`) によるコンパイル時ポート検知**:
     Verilator 生成モデルに対してコンパイル時 SFINAE トレイト（`has_m_axi_wready<T>` 等）で AXI Master 信号の有無を型安全に検知し、未接続時はオーバーヘッドゼロでコンパイル。
  2. **決定論的サイクル精度バックプレッシャー (`AxiStallEngine`)**:
     `xorshift128+` カオス PRNG と連動し、指定されたサイクル幅（`--stall-min` / `--stall-max`）で AXI Master 側ハンドシェイク信号を擬似ホールド。Web ダッシュボードの `ChaosPanel` からリアルタイムに AXI ストール注入をトグル・観測可能とした。
* **設計根拠**:
  実機チップでしか顕在化しない AXI バス競合・デッドライン遅延バグを、波形アナライザや高価なハードウェア ICE を使わずにローカルの Verilator シミュレーション上で 100% 決定論的に再現・検証可能とするため。

#### **ADR #018: 汎用 Plant-in-the-Loop ピンブリッジ (`FbbPlantBridge`)、Write-Only ストローブ自動クリア、および Verilog ファイルリスト (`rtl.f`) の導入**
* **背景と課題**:
  ロボット・宇宙機・モータ制御等の物理プラントを外部エミュレータプロセスとして協調シミュレーション（HIL / PIL）する際、従来の `vfpga_sim` は 118-bit 入力ピン（`l_pins_i`）と SPI 専用ブリッジ（`PlSpiBridge`）しか持たず、多チャンネルの PWM パルス積算出力やセンサ入力ピン群を外部プラントと決定論的ロックステップで同期できなかった。また、Write-Only (`: WO`) レジスタへ同一値（例: ウォッチドッグキック `1`）を連続書込みすると差分検知（`shm[off] != old_shm[off]`）が発火せず 2 回目以降のストローブが RTL へ届かない制約、および複数シナリオ間で共通 RTL ソースを参照する標準手段の不足があった。
* **決定事項**（すべてプラグイン完全隔離原則に厳格準拠し、特定プラグイン名・ドメイン語を一切含めない）:
  1. **C++17 SFINAE による汎用 `FbbPlantBridge` (`sim_traits.h` / `SimulatorGenerator`)**:
     - `vfpga_top` に標準ポート（`output wire [31:0] plant_pwm_o`, `output wire [511:0] plant_out_bus`, `input wire [1023:0] plant_in_bus`）が定義されているシナリオでのみコンパイル時に自動有効化し、未定義シナリオではオーバーヘッドをゼロに維持する。
     - 汎用 UNIX ドメインソケット（`/tmp/fbb_plant_io.sock`）上で固定長バイナリフレーム（マジック `0x46425031` `'FBP1'`, version `1`）を往復させる決定論的ロックステップ同期を実装する。
     - 1 プラントステップあたり `clock_cycles`（既定 `256`、環境変数 `FBB_PLANT_STEP_CYCLES` で上書き可）だけ RTL を連続クロック駆動し、`plant_pwm_o[0..31]` 各ビットの High サイクル積算値（`0..clock_cycles`）と `plant_out_bus`（16 ワード）を外部プラントへ送信する。外部プラントが返すセンサ生値 `plant_in_bus`（32 ワード）を RTL 入力ピンへ印加し、更新された RO レジスタを `/tmp/vfpga_reg` へ反映する。外部プラント未接続時は通常ループへ安全にフォールバックする。
  2. **`: WO` レジスタのストローブ自動クリア (`SimulatorGenerator`)**:
     - `config.gtr` で `: WO` 属性が指定されたレジスタは、`shm[off] != 0` を検知して RTL へ 1 クロック書き込んだ直後に `shm[off] = 0; old_shm[off] = 0;` へ自動クリアする汎用ストローブ規約を導入する。
  3. **標準 EDA 形式 `rtl.f` ファイルリスト対応 (`CMakeLists.txt`)**:
     - `${SCENARIO_DIR}/rtl.f` が存在する場合、`#` コメントを除いた相対／絶対パスを収集し、`vfpga_top.v` と合わせて Verilator ビルド対象へ組み込む。
  4. **C-Shim の `/dev/uio*` `mmap` 言語非依存透過性補強 (`libfpgashim.c.template`)**:
     - `mmap` に加え `mmap64` 等の透過フックを整備し、C/C++ だけでなく Rust (`extern "C"`) や Python (`mmap.mmap`) からも `/dev/uio0` へ 100% 実機透過でアクセス可能とする。
* **設計根拠**:
  F-BB コアの汎用性とプラグイン完全隔離原則を厳格に維持したまま、あらゆる物理制御系プラグインにおいて「PS → `/dev/uio0` → 実 Verilator RTL → 外部物理プラント → 実 Verilator RTL」という実機同一の閉ループ検証を標準機能として提供するため。

#### **ADR #019: 決定論的 Plant-in-the-Loop 同期プロトコル（即時 SHM フラッシュ・Start-Gate・汎用 `: WO` コミットストローブ同期）**
* **背景と課題**:
  ADR #018 の `FbbPlantBridge` と `plant_bitflip` カオス注入（ADR #011）の組み合わせにおいて、PRNG 自体はシード固定時に 100% 決定的である一方、`vfpga_sim`・外部物理プラント・Aコア FW が別プロセスで実時間（`pace_realtime()`）非同期動作するため、① `run_sim_loop` での RTL→SHM 反映が `pace_realtime()` 後に遅延する 1 フレーム境界競合、② FW 起動完了前の `step_cycles` / `step_seq` / PRNG 先行消費、③ 実行中の OS スケジューリング・GC 停止によるフレームずれが発生し、同一 `FBB_CHAOS_SEED` でも結果が分岐し得る課題があった。また、UI で `Fixed Seed` 実行時に `RTL Simulator` を再起動せず Aコアのみ再起動した場合に PRNG 状態が残留する運用リスクも存在した。
* **決定事項**（プラグイン完全隔離原則と 100% 実機透過性を厳格に維持）:
  1. **ステップ直後の即時 RTL → SHM フラッシュ（常時有効）**:
     `SimulatorGenerator` 生成の `run_sim_loop` において、`FbbPlantBridge` のステップ交換（`FbbPlantStepResp` 反映 + `top->eval()`）の**直後かつ `pace_realtime()` の前**に RTL→SHM レジスタ同期を実行し、FW 側へ実時間待機分の決定論的マージン（10 ms 周期で約 9.5 ms）と `<1 ms` の応答可視性を提供する。
  2. **汎用 MMIO アクティビティ Start-Gate (`FBB_PLANT_START_GATE=auto | write | off`)**:
     リセット初期値同期ループ直後に全登録レジスタの `old_shm[off] = shm[off]` ベースラインを確立した上で、ゲート閉塞中は `step_cycles` 駆動・`FbbPlantStepReq`・`plant_chaos` PRNG 進行を保留し、FW による初回 MMIO 書き込みで解放する。既定値 `auto` は `FBB_CHAOS_MODE=1` または `FBB_PLANT_SYNC_MODE=commit` 時のみ有効（`write`）とし、通常の非カオス開発時は `off` で従来互換と初期テレメトリ即時表示を維持する。
  3. **汎用 `: WO` コミットストローブ・ロックステップ (`FBB_PLANT_SYNC_MODE=realtime | commit`)**:
     - シナリオは `config.gtr` のデバイスプロパティ `fbb,plant-sync-reg = "<REG_NAME>";` または環境変数 `FBB_PLANT_SYNC_REG`（レジスタ名または 16 進オフセット）により、任意の汎用 `: WO` 同期レジスタを指定できる。
     - `commit` モード時、`vfpga_sim` は当該 `: WO` ストローブの書き込み検知を条件にステップ `1, 2, 3, ...` を厳密に 1:1 で進行させる。ストローブ検知時はメモリバリア（Acquire）を挟んで他の全 SHM レジスタを先に RTL へ反映した後に 1 ステップ実行・即時 SHM フラッシュを行うことで、全制御レジスタのアトミック反映と、ARM64 を含む弱順序メモリ環境での安全性を保証する。
     - `FBB_PLANT_REALTIME=1` では 1 倍速上限を維持しつつ FW 遅延時はシミュレータが安全に待機し、`FBB_PLANT_REALTIME=0`（ヘッドレス CI）では CPU 全速力で 100% ビット一致の再現を実現する。安全ガードとして `FBB_PLANT_LOCKSTEP_TIMEOUT_MS`（既定 `0`＝厳密待機）を備える。
  4. **CLI・ダッシュボード統合 (`bin/fbb` / `dashboard`)**:
     `bin/fbb test` に `--plant-sync` / `--plant-start-gate` オプションを追加し、`ChaosPanel` へ `Strict Lockstep (Commit Sync)` トグル、CLI 再現コマンドへの反映、および `Fixed Seed` 時に `RTL Simulator` 未選択のまま再起動しようとした際のコールドリセット警告ガードを追加する。
* **設計根拠**:
  C-Shim の `SIGSEGV` / `nanosleep` 横取りや RTL に存在しない擬似 UIO 割り込み合成（`UIO_TIMEOUT` カオスとの競合および実機透過性違反）を避け、実 FPGA のアトミック・コマンド反映ストローブと等価な最小の汎用契約によって、全言語（C/C++/Rust/Python/M-Core）共通の 100% ビット一致再現と高速 CI を両立するため。

---


### 3. AIとの協調に関する指針 (AI Collaboration Policy)
- **未知の問題への対処:** 憲章にないデバイス（SPI, UART等）の追加が必要になった際、AIは既存のI2Cエミュレーションのパターンを継承し、複数のインターセプト案を提示すること。
- **検証の厳格化:** 実装されたShim関数は、必ず単体テスト（Cユニットテスト）と統合テスト（Pythonによる応答確認）をセットで生成すること。

### 4. コンポーネント設計仕様 (Component Design Specifications)

F-BB は、最下層の Verilog RTL 論理シミュレーションから、システムコール Shim 割り込み層、バックエンドオーケストレーター、そして最上層の React ダッシュボードに至るまで、以下の 7 レイヤーから構成されるフルスタックな疎結合アーキテクチャを採用している。

```mermaid
graph TD
    %% 1. FW Layer
    subgraph FW_Layer["Layer 1 FW and Application Layer - Host/Target Code"]
        ACore["A-Core Linux User Application<br/>e.g. test_bin C/C++"]
        MCore["M-Core Baremetal / RTOS<br/>e.g. FreeRTOS / ThreadX / Rust no_std"]
    end

    %% 2. Shim Layer
    subgraph Shim_Layer["Layer 2 Intercept and HAL - C Shim"]
        Shim["libfpgashim.so<br/>System Call Hook: open, mmap, ioctl, read, write, mount, umount"]
    end
 
    %% 3. Communication/Redirection
    subgraph Rel_Layer["Layer 3 Redirection Paths"]
        Path_MEM["Physical Address Map<br/>MAP_FIXED /dev/mem"]
        Path_Sock["UNIX Domain Sockets<br/>/tmp/fbb_spi_*, /tmp/fbb_i2c_*"]
        Path_PTY["PTY Pseudo Terminal<br/>UART Echo Bridge"]
        Path_Remoteproc["remoteproc Virtual Sysfs<br/>/tmp/fbb/sys/class/remoteproc/remoteproc0/"]
        Path_Symlink["Symbolic Links<br/>Virtual SD Mount Redirect"]
    end
 
    %% 4. Control & IPC Layer
    subgraph Control_Layer["Layer 4 Orchestration and IPC - Python Backend"]
        SHM_UIO["UIO/GPIO Reg Shared Memory<br/>/tmp/<board_name> (既定 /tmp/vfpga_reg)"]
        Controller["vlogic_controller.py<br/>remoteproc Monitor, Process Lifecycle Manager, UART Bridge"]
        SD_Dir["Host SD Directory<br/>tests/scenarios/*/sd_card"]
    end
 
    %% 5. Peripherals (C++ processes)
    subgraph Peripheral_Layer["Layer 5 Virtual Peripherals - C++ Plugins"]
        V_I2C["fbb_i2c_eeprom"]
        V_SPI_Flash["fbb_spi_flash"]
        V_SPI_ADC["fbb_spi_adc"]
        V_UART["fbb_uart_loopback"]
        V_OLED["fbb_i2c_oled"]
        V_7SEG["fbb_i2c_ht16k33"]
        V_HUB75["fbb_hub75_matrix"]
    end
 
    %% 6. RTL Sim Layer
    subgraph RTL_Layer["Layer 6 RTL Simulation - Verilator Engine"]
        Sim_Main["vfpga_sim C++ wrapper"]
        RTL["vfpga_top Verilog logic"]
    end
 
    %% 7. Web Dashboard Layer
    subgraph Web_Layer["Layer 7 Visual Diagnostic UI - Web Dashboard"]
        WebServer["dashboard/server.js Node.js Express Socket.io & UART Proxy (Ports 3000+)"]
        ReactUI["Vite + React 19 Frontend<br/>Register Monitor, Tracer, GenericPeripheralPane, HDMI Viewer, SD Explorer"]
    end
 
    %% Data/Control Flows
    ACore -->|ioctl / open / read / mount| Shim
    MCore -->|Direct Pointer Access / mmap| Shim
    
    Shim -->|Intercept UIO/GPIO| Path_MEM
    Shim -->|Intercept I2C/SPI| Path_Sock
    Shim -->|Intercept UART| Path_PTY
    Shim -->|Intercept remoteproc| Path_Remoteproc
    Shim -->|Intercept Mount/Umount| Path_Symlink
 
    Path_MEM --> SHM_UIO
    Path_Sock --> V_I2C
    Path_Sock --> V_SPI_Flash
    Path_Sock --> V_SPI_ADC
    Path_Sock --> V_OLED
    Path_Sock --> V_7SEG
    Path_Sock --> V_HUB75
    Path_PTY --> V_UART
    Path_PTY -->|UART PTY <-> TCP 2000+| Controller
    Path_Remoteproc --> Controller
    Path_Symlink -->|Symlink Redirect| SD_Dir
 
    V_OLED -->|SHM /dev/shm/fbb_display_0| WebServer
    V_7SEG -->|SHM /dev/shm/fbb_display_7seg_0| WebServer
    V_HUB75 -->|SHM /dev/shm/fbb_hub75_0| WebServer
    SD_Dir -->|Read/Dump Files| WebServer
 
    SHM_UIO ---|Sync Regs/Clocks| Sim_Main
    Sim_Main --- RTL
    Controller -.->|Launch & Monitor| Sim_Main
    Controller -.->|Launch & Monitor| V_I2C
    Controller -.->|Launch & Monitor| V_SPI_Flash
    Controller -.->|Launch & Monitor| V_SPI_ADC
    Controller -.->|Launch & Monitor| V_UART
    Controller -.->|Launch & Monitor| V_OLED
    Controller -.->|Launch & Monitor| V_7SEG
    Controller -.->|Launch & Monitor| V_HUB75
 
    SHM_UIO -.->|Read Sync| WebServer
    Controller -->|TCP 2000+ / Replay| WebServer
    WebServer ---|WebSocket / TCP Proxy 3000+| ReactUI
```

#### **Layer 1: FW & Application Layer**
*   **概要**: 実機と同一のソースコードでビルドされた Aコア Linux ユーザーアプリおよび Mコア ベアメタル/RTOS アプリ。
*   **詳細情報**: 各テストシナリオのファームウェア仕様については **[tests/scenarios/](./tests/scenarios/)** 配下の各シナリオ README を参照。

#### **Layer 2: Intercept & HAL Layer (C Shim)**
*   **概要**: システムコールをトラップし、仮想的な通信パスへ透過ルーティングする C Shim ランタイム。
*   **詳細情報**: コード生成テンプレートおよび生成方式については **[libfpgashim.c.template](./scripts/vfpga/templates/libfpgashim.c.template)** を参照。

#### **Layer 3: Redirection Paths (Communication Channels)**
*   **概要**: Shim層からリダイレクトされたデータを受け渡す物理メモリマップ、UNIXドメインソケット、PTY擬似端末等の通信路。
*   **詳細情報**: アドレスおよびポートマップの仕様については、各シナリオの **[config.dts](./tests/scenarios/02b_multi_spi/config.dts)** 等を参照。

#### **Layer 4: Orchestration & IPC Layer**
*   **概要**: シミュレーション環境全体のプロセスライフサイクル管理、remoteproc 状態監視、クロック同期エンジン、および統一 CLI・ローカル AI 連携・隔離検証スクリプト群。
*   **主要コンポーネント**:
    *   **[bin/fbb](./bin/fbb)**: 統一 CLI ツールキット（`new`, `test`, `lab`, `start`, `stop`, `clean`, `inspect`, `plugin`, `debug`, `import`, `convert`）。
    *   **[start_lab.sh](./start_lab.sh)**: 対話型ラボ環境の起動・停止およびバックグラウンドプロセスライフサイクル管理。
    *   **[vlogic_controller.py](./src/controller/vlogic_controller.py)**: 統合制御・ペリフェラル起動・PTY/SHM ブリッジ管理。
    *   **[tests/scenario_runner.sh](./tests/scenario_runner.sh)** / **[tests/regression_test.py](./tests/regression_test.py)**: 単体シナリオ実行および全シナリオ自動回帰テスト基盤。
    *   **[scripts/fbb_ollama.py](./scripts/fbb_ollama.py)** / **[scripts/ollama_chat_mcp.mjs](./scripts/ollama_chat_mcp.mjs)**: Ollama 純正 `/api/chat` による Context Offloading CLI および MCP サーバー。
    *   **[scripts/verify_plugin_isolation.sh](./scripts/verify_plugin_isolation.sh)**: F-BB コアからのプラグイン固有具象名排除を検証する静的リンター。

#### **Layer 5: Virtual Peripherals**
*   **概要**: I2C, SPI, UART などのプロトコルを模擬するプラグイン形式の C++ デバイスエミュレーター群。
*   **詳細情報**: 各周辺デバイスの実装については **[src/peripherals/](./src/peripherals/)** を参照。

#### **Layer 6: RTL Simulation**
*   **概要**: Verilator によってコンパイルされた RTL シミュレーション実行エンジン。
*   **主要コンポーネント**: **[src/sim/](./src/sim/)**、**[src/rtl/](./src/rtl/)**、**[src/include/sim_traits.h](./src/include/sim_traits.h)**（ポート検出 SFINAE トレイト）、**[src/include/vfpga_system_config.h](./src/include/vfpga_system_config.h)**（DTS/GTR 生成システム設定ヘッダー）。

#### **Layer 7: Visual Diagnostic UI (Web Dashboard)**
*   **概要**: Express サーバーおよび React 19 で構成される状態可視化・操作ダッシュボード。
*   **詳細情報**: ダッシュボードのセットアップおよびパネル仕様については **[dashboard/README.md](./dashboard/README.md)** を参照。

### 4.2. C-Shim システムコールフック＆型安全ルーティングのライフサイクル (C-Shim Interception & Routing Lifecycle)

F-BB の透過性を支えるシステムコール横取りと、ファイル記述子 (FD) の型安全状態管理およびリサイクル競合防止の全体像です。

```mermaid
sequenceDiagram
    autonumber
    participant FW as "Firmware (main.c)"
    participant Shim as "C-Shim (libfpgashim.so)"
    participant FD as "FD State Manager (FbbDeviceContext)"
    participant SHM as "Shared Memory (/tmp/vfpga_reg)"
    participant Daemon as "Loopback Daemon (PTY / Socket)"

    Note over FW, Shim: open() Interception
    FW->>Shim: open("/dev/ttyUL0", O_RDWR)
    Shim->>Shim: Detect match in DTS configuration
    Shim->>Shim: Allocate empty slot in fd_contexts[] (Type-Safe Enum)
    Shim->>FD: Set Context (Type: UART, Path: /dev/ttyUL0, Socket/PTY state)
    Shim-->>FW: Return virtual FD (e.g. 3)

    Note over FW, SHM: read() / write() Interception
    FW->>Shim: write(3, "data", 4)
    Shim->>FD: Lookup fd_contexts[3]
    alt Is UIO/GPIO (MMIO Address Space)
        Shim->>SHM: Direct memory access (MAP_FIXED)
    else Is SPI / I2C / UART
        Shim->>Daemon: Redirect via UNIX Socket or PTY Bridge
    end
    Shim-->>FW: Return success (bytes written)

    Note over FW, FD: close() and FD Recycle Protection
    FW->>Shim: close(3)
    Shim->>Shim: Intercept close()
    Shim->>FD: Clear fd_contexts[3] (Prevent FD reuse collision)
    Shim->>Shim: Call real close() syscall
    Shim-->>FW: Return success
```

### 5. 既知の課題と技術的限界 (Known Constraints)
<!-- Issue: 分散コンポーネントにおける自律的ライフサイクル管理, Status: 進行中 (暫定対処済), Rationale: 各コンポーネントが自身の所有しないリソース（例：Shim生成のUARTマップ）をクリーンアップしていたことによる競合。将来的には、start_lab.shによる中央集権的クリーンアップを廃止し、環境変数(VFPGA_CLEAN_BOOT等)を介した、各コンポーネントによる「自己所有リソースの自律的初期化」パターンへ移行すべきである。 -->

### 6. 予測される限界値
- **ビルド時間:** 数百万ゲート規模の巨大なデザインになると、Verilatorが生成する C++ のソースコードが肥大化し、ビルド時間が数十分に及び、ノート PC のメモリ（16GB〜32GB）を食いつぶす可能性があります。

- **アナログ/混載信号:** Verilator は 2 値（0/1）専用であるため、高精度なアナログ回路や X/Z 状態（ハイインピーダンス）の厳密な検証には向きません。


### 7. サポート状況とロードマップ (Support Status & Roadmap)
Zynq PS ペリフェラルの詳細な対応状況および将来の対応については、[ロードマップ](./docs/architecture/AddInfo_Roadmap.md) を参照してください。

### 8. プラットフォームの構造的トレードオフと非対象スコープ (Structural Trade-offs & Deliberate Non-Goals)

本プラットフォーム（F-BB）は、「最小構成の徹底」「追加インストール不要（Zero-Install）」「実機透過性100%」「決定論的アサート」「Learner-Centric（学習者視点の純粋性）」を設計方針としています。
この特徴を維持するためのトレードオフとして生じる**構造的な境界条件、および意図的にサポート対象外とする非目標（Non-Goals）**を以下に明記します。これらは商用エミュレータ（QEMU、ModelSim、Vivado）や実機HIL（Hardware-in-the-Loop）に委ねるべき領域です。

#### 8.1. 「実時間（Wall-clock time）拘束」とネイティブ実行速度のトレードオフ
- **現象と構造的要因**:
  F-BB はホストOSの POSIX 共有メモリ、ネイティブスレッド/プロセス実行、および Verilator C++ ループを直結して動作します。そのため、時間の進み方はホスト PC の「実時間（Wall-clock time）」に100%拘束されます。
- **トレードオフと設計判断**:
  - **Time Warp（仮想時間早送り）の非サポート**: QEMU や命令セットシミュレータ（ISS）のように「仮想時間を100倍速で回して24時間のエージング試験を15分で終わらせる」ような仮想クロック早送り機能は提供しません。これを導入するとホストネイティブ実行による高速レスポンス（GB/sメモリ帯域、サブマイクロ秒レイテンシ）が失われるためです。
  - **CI環境における統計的ジッター評価の採用**: ホストPCの一時的な高負荷（別プロセスのスパイク等）によるリアルタイム制御ループ（シナリオ22/P02等の1kHz制御）の揺らぎに対し、単一サンプルでの厳密なデッドライン判定ではなく、パーセンタイルや標準偏差による統計的ジッター許容値判定を採用します。

#### 8.2. 「CPUキャッシュ・メモリバリア・弱メモリモデル」の盲点と開発者規約
- **現象と構造的要因**:
  実機ターゲットSoC（ARM Cortex-A/M、RISC-V）は **弱メモリ順序（Weakly-Ordered Memory）** ですが、開発者がF-BBを動かす大半のホストPC（x86_64）は **TSO（Total Store Order: 強メモリ順序）** です。
- **トレードオフと設計判断**:
  - **x86上でのメモリバリア欠落が見逃されるリスク**: 実機ARMではDMA完了待ちやレジスタキック時にメモリバリア命令（`DMB`/`DSB` や `std::atomic_thread_fence`）を書き忘れると即座にデータ破壊やハングが発生しますが、x86のF-BB上ではストア順序がハードウェア保証されるため、バリアなしでも偶然テストがパスしてしまいます。
  - **対応プラクティス**: マルチコア・DMA等の共有メモリアクセスを行うファームウェアでは、F-BB上での動作成否にかかわらず、実機仕様に準拠した明示的なメモリバリア（またはC11/C++11アトミックフェンス）の記述を必須とします。将来的にはChaos Engine（ADR #011）によるアクセス順序シャッフルやThreadSanitizer（TSan）による自動検出を推奨します。詳細は各シナリオの [ADVANCED.md](./tests/scenarios/20_dma_cdma/ADVANCED.md) を参照してください。

#### 8.3. プラグイン（PPA/DPPA）の「プロトコル・バージョニングと境界責任」
- **現象と構造的要因**:
  動的ロード（`window.FBB`、UNIXドメインソケットIPC）は極めて軽量かつ疎結合ですが、本体と外部プラグインの間のIPCプロトコル仕様が不整合を起こした場合、ビルドエラーではなく実行時のサイレントフェイラー（エラー通知のない通信失敗）を招くリスクがあります。
- **トレードオフと設計判断**:
  - 原則5（フェイルファースト）に基づき、`fbb-plugin.json` へのセマンティックバージョニング（`schema_version`、`min_fbb_version`）およびソケット接続初期の明示的ハンドシェイクフレームの導入を進め、不整合発生時はサイレントフェイラーを許さず即座にエラー停止させます。

#### 8.4. 「カーネル空間（Kernel Space）ドライバ」の直接検証不可（明確なNon-Goal）
- **現象と構造的要因**:
  F-BBのC-Shimはユーザー空間の libc/システムコール透過フック（`LD_PRELOAD`）に特化しています。
- **トレードオフと設計判断**:
  - **OSカーネル内部の検証排除**: 自作のLinuxカーネルモジュール（`.ko`）のビルド・ロード、カーネル内割り込みハンドラ（Top/Bottom half）、DMA-BUFアロケータ、IOMMUページテーブル等の直接検証は**明確にスコープ外（Non-Goal）**とします。
  - **主戦場の定義**: これらを検証可能にするにはQEMU等の重厚なフルシステム仮想化が必要となり、F-BBの「数秒で立ち上がり、数行のCコードですぐに試せる」学習者体験が完全に損なわれます。F-BBは **UIO、`/dev/mem`、SocketCAN、ベアメタル/RTOSファームウェア、およびROS 2等のユーザー空間リアルタイムロボティクス制御** に特化します。

#### 8.5. ハードウェア物理層・タイミング・その他の非サポート領域
- **タイミング・クロックドメイン（CDC）検証、擬似タイミング制約**
  F-BBの裏で動いているVerilatorは「サイクル・アキュレート（クロック同期の論理検証）」のシミュレータであり、物理的なタイミング遅延（遅延時間）の概念を持っていません。ここに手を出した瞬間、Verilatorを捨てて重厚な商用シミュレータをエンジンにする必要があり、F-BBの「高速なビルドと実行」という特徴が損なわれます。
- **PCIe、High-Speed SerDes のネイティブサポート**
  PCIeなどの超高速物理層を真面目にエミュレートしようとすると、LinuxカーネルのPCIeサブシステム全体の挙動をシミュレートする必要があり、境界線（C-Shim）を突き抜けて一気にシミュレータ設計が泥沼化します。
- **簡易パワー解析（電源・熱）、Side-Channel耐性検証**
  これらはRTLのトグル率や配置配線後のゲートレベルのリーク電流に依存する世界です。F-BBのような「ハードウェアの振る舞いを模擬する上位抽象化ベンチ」で擬似的な数値を算出・再現する意味はありません。
