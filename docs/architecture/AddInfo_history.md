# Architecture Decision History (アーキテクチャ決定の歴史的記録)

本ドキュメントは、FPGA-BoardlessBench (F-BB) プロジェクトにおける過去の主要なアーキテクチャ設計・意思決定（Decision & Rationale）の変遷を記録した歴史的アーカイブです。最新の決定事項については [ARCHITECTURE_MANIFEST.md](../../ARCHITECTURE_MANIFEST.md) を参照してください。

---

## 意思決定の歴史的タイムライン (Timeline)

- **2026-04-25: システムコール・インターセプトの採用**
  - **Decision:** [LD_PRELOAD](AddInfo_LD_PRELOAD.md) による共有ライブラリの動的挿入。
  - **Rationale:** カーネルモジュールの作成（UIO/I2Cスタブ）はLinuxのカーネル再構築が必要になる場合があり、導入障壁が高いため、ユーザー空間で完結するShim層が最適と判断。

- **2026-04-25: 共有メモリによるレジスタ再現**
  - **Decision:** /dev/shm を使用したレジスタ空間の共有。
  - **Rationale:** 通信速度の最大化と、Python等からの容易なアクセスを実現するため。

- **2026-04-26: DTS 駆動による Shim / RTL 自動生成の採用**
  - **Decision:** `./tests/vfpga_config.dts` を唯一の正解 (Source of Truth) とし、`libfpgashim.c` (Cコード) と `vfpga_top.v` (Verilog) を一括生成する。
  - **Rationale:**
        1. 実機構成との完全同期: ソフトウェアとハードウェアのインターフェースを一箇所（DTS）で定義し、ボイラープレートを自動化することで不一致を排除する。
        2. 職務分担の明確化: Pythonを「汎用インフラ」に徹させ、ロジックをVerilog(RTL)に移譲することで、FPGAエンジニアとFWエンジニアのドメイン境界を尊重する。

- **2026-04-26: ハードウェア透過型テストランナーと標準デバッグポートの導入**
  - **Decision:** `tests/run_tests.sh` による自動検証、およびダッシュボード用ポート **8080** の標準化（`.devcontainer` での自動転送）。
  - **Rationale:** 開発者が環境構築やポート設定に迷う時間をゼロにし、「コードを書いて即座にブラウザで動作確認する」という高速な開発サイクル（FDB）を確立するため。

- **2026-04-27: ユニバーサル・インターセプト戦略 (/dev/mem & PTY)**
  - **Decision:** `/dev/mem` と物理アドレスによるルーティング、および UART の PTY リダイレクトの採用。
  - **Rationale:**
        1. レガシーコード救済: FPGAメーカーのサンプルコード等によく見られる「物理アドレスを物理ベースへのオフセットとしてマクロで直接叩く」ような実装パターンの既存資産を、ソースコード修正なしでそのまま動かすため。
        2. 対話型デバッグの実現: Windows/MacOS から Tera Term 等でコンソール操作ができる体験を、ドライバ開発なしで提供するため。

- **2026-04-28: 学習者視点の徹底と内部ロジックの隠蔽 (Learner-Centric Purity)**
  - **Decision:** `tests/`（およびその配下の `scenarios/`）ディレクトリには、学習の対象となるファイル（`config.dts`, `vfpga_top.v`, `main.c` 等）のみを配置し、FPGA-BoardlessBench (F-BB)特有の内部事情に関するファイル（例：シミュレータのC++ドライバなど）は絶対に配置しない。内部ロジックは `src/` や `scripts/` で隠蔽、または自動生成によって解決する。
  - **Rationale:** 学習者が「どこまでが一般的なFPGA/Linux開発の知識で、どこからがFPGA-BoardlessBench (F-BB)特有の仕組みなのか」を混同して混乱するのを防ぐため。学習のノイズとなる情報は裏側に隠し、本来の学習対象（Verilog, DTS, FW）に100%集中できるピュアな学習環境を維持する。

- **2026-04-29: Makefile ベースの分散ビルドと実機移植性の担保**
  - **Decision:** 各シナリオへの `Makefile` 導入と、環境変数 `CC` を尊重したビルド構成の採用。
  - **Rationale:**
        1. 複数ファイル対応: 学習が進みソースコードが分割された際も、自動的にコンパイル・リンクが行われる柔軟性を確保するため。
        2. 実機環境への架け橋: `CC ?= gcc` という記述により、PetaLinux (Yocto) の SDK 環境下でそのままクロスビルドが可能になり、シミュレーションで検証した成果を「即戦力」として実機へ持ち込めるようにするため。

- **2026-04-29: 複数 Verilog ソースファイル構成のサポート**
  - **Decision:** シナリオディレクトリ内の全 `*.v` ファイルを自動収集し、Verilator で一括ビルドする仕組みの導入。
  - **Rationale:** 実際のハードウェア開発における「モジュール単位でのファイル分割」という標準的なプラクティスをエミュレーション環境でも可能にし、大規模な回路設計の検証に対応するため。

- **2026-04-30: エンジンのモジュール化と通信パスの安定化 (Robustness Refactoring)**
  - **Decision:** `gen_vfpga.py` をクラスベースの疎結合設計へ刷新し、共有メモリ通信パスを `/dev/shm` から `/tmp` へ変更。
  - **Rationale:**
        1. 拡張性の確保: 将来の SPI, DMA 等の周辺回路追加に対し、パーサーとジェネレータを独立させてメンテナンス性を向上させるため。
        2. 環境隔離問題の回避: Docker/DevContainer 環境において `/dev/shm` が隔離され、同期が失敗する問題を物理ファイルベース（/tmp）の通信へ移行することで設計レベルで解決するため。
        3. 同期精度の向上: ステートフルな双方向同期を実装し、HW/SW 間の因果律を厳格に保護するため。

- **2026-04-30: ダッシュボードエンジンの Node.js への移行 (Backend Decoupling)**
  - **Decision:** ダッシュボードサーバーを Python (Flask) から Node.js に刷新し、`dashboard/` ディレクトリへ分離。
  - **Rationale:**
        1. リアルタイム性の向上: WebSocket やモダンな Web 技術との親和性が高い Node.js を採用することで、レジスタ監視のレスポンスを改善するため。
        2. 責務の明確な分離: バックエンド制御ロジック (Python) と可視化 UI 層 (Node.js) を分離し、一方のクラッシュが他方に波及しない堅牢な構造にするため。

- **2026-05-01: GPIOエミュレーションと視覚的デバッグの導入 (Peripheral Expansion & UX)**
  - **Decision:** AXI GPIO（`xlnx,xps-gpio`）の双方向レジスタのエミュレーションをサポートし、Node.jsダッシュボード上に状態をリアルタイム表示するUIパネルを新設。
  - **Rationale:**
        1. 直感的なハードウェア操作: Lチカやボタンスイッチのような「外部世界とのインタラクション」を視覚的に再現し、物理ボードレス開発の体験をより実機に近づけるため。
        2. 既存基盤の証明: ジェネレータのモジュール化や `/dev/mem` ルーティングという既存のアーキテクチャ基盤に、単一のデバイスタイプ (`gpio`) を追加するだけで透過的にサポートできることを実証するため。

- **2026-05-02: 物理アドレス空間の統合とスケーラブルSHMの導入 (Unified Physical Address Space)**
  - **Decision:** 全ての UIO/GPIO デバイスを単一の物理アドレス空間として扱い、最小ベースアドレスから最大エンドアドレスまでをカバーする単一の共有メモリ（SHM）を確保する設計へ移行。
  - **Rationale:**
        1. 複数デバイスの統合制御: UART, GPIO, カスタムIP 等が混在する複雑なボード構成（S01 Showcase 等）において、実機と同じ絶対アドレスによるルーティングを可能にするため。
        2. スケーラビリティ（大は小を兼ねる）: 単一デバイスのシナリオではそのデバイスサイズのみを確保しつつ、複数デバイス構成では自動的に広大な空間をマッピングする統一ロジックを実現するため。
        3. RTL実装の単純化: RTL側の `addr` バスに物理アドレスを直接流すことで、DTSの定義とRTLのコード（case文）を直感的に一致させるため。

- **2026-05-04: シミュレータのインターフェース非依存化とビルド高速化 (Decoupled Simulator Interface)**
  - **Decision:** C++17 SFINAE による動的ポート検出の導入、および Verilator 解析と g++ コンパイルの完全分離。
  - **Rationale:**
        1. 柔軟な回路検証: RTL 側に `addr`, `w_data` 等のバス信号がなくても、クロックのみでシミュレーションや波形出力（ロジック蒸留）が可能になる。
        2. 開発効率の劇的向上: Verilator の内部パーサ制限を回避し、ビルド時間を数分から数秒へと短縮。
        3. 学習ノイズの徹底排除: シミュレータの動作維持のために Verilog 側に記述していた「ダミーポート」を完全に撤廃し、純粋な論理設計に集中できる環境を実現。

- **2026-05-08: 118ピン高密度GPIOインターフェースの標準化 (SoC-Scale GPIO Emulation)**
  - **Decision:** RTLトップのIOを、32ビット固定から SoC 規模をカバーする **118ピン標準インターフェース** (`l_pins_i/o/t [117:0]`) へ刷新。
  - **Rationale:**
        1. スケーラビリティ: 単一の AXI GPIO (32ch) から、Zynq MIO/EMIO を含む SoC 全体のピンエミュレーションまでを同一のインターフェースで統一するため。
        2. RTLジェネレータのクリーン化: 特定のシナリオ固有のロジック（pattern_engine 等）をジェネレータから完全に分離し、純粋な汎用スケルトンのみを生成する「ロジック蒸留」の原則を再強化するため。

- **2026-05-09: ダッシュボードの動的環境適応とUX刷新 (Dynamic Dashboard Adaptation)**
  - **Decision:**
        1. `server.js` による `board_manifest.json` の動的リロード（ポーリング）の実装。
        2. デュアルチャネル GPIO（DATA/TRI2 等）の自動検知と独立描画のサポート。
        3. 入出力の視覚的区別（トグルスイッチUI）およびペイン間リサイズ機能の導入。
  - **Rationale:**
        1. 開発サイクルの高速化: シミュレータを再起動するだけで、ブラウザをリロードすることなく新しいデバイス構成（DTS変更）がダッシュボードに反映されるようにするため。
        2. AXI GPIO完全互換: チャンネル2 (DATA2) を利用した複雑な入出力シナリオを、コード修正なしで可視化するため。

- **2026-05-09: 堅牢なプロセスライフサイクル管理の確立 (Robust Process Lifecycle)**
  - **Decision:** `start_lab.sh` における `pkill -f` を用いた Node.js プロセスの確実な強制終了処理の追加。
  - **Rationale:** 前のシナリオのダッシュボードプロセスがゾンビ化してポートを占有したり、古いマニフェストをキャッシュし続けたりする問題を物理的に排除し、テストの再現性を 100% 担保するため。

- **2026-05-16: レジスタ状態トレーサーと IDE スタイル UI の導入 (Macro-level System Observability)**
  - **Decision:**
        1. レジスタの変化を検知して履歴を蓄積する **Register State Tracer** の実装。
        2. データの正規化表示（0-100%）および凡例クリックによる表示トグル機能の採用。
        3. サイドバーの「伸縮型 (Flexible) レイアウト」への刷新。
  - **Rationale:**
        1. マクロな状態遷移の把握: システム全体のステートマシンがどのように遷移したかを一目で把握し、デバッグの効率を劇的に向上させるため。
        2. 微小変化の可視化: 正規化により、巨大な値と微小なフラグを同一グラフ上で比較可能にするため。
        3. 高度な操作感の提供: 中央パネルが伸縮する IDE スタイルのリサイズ構造を採用し、プロフェッショナルなデバッグ体験を実現するため。

- **2026-05-31: Dockviewによるドッキングレイアウトの導入とフロントエンドリファクタリング (Dockview Integration & Frontend Refactoring)**
  - **Decision:**
        1. レイアウト管理ライブラリとして **Dockview** (`dockview-react`) を採用。
        2. `App.jsx` から `RegisterMonitor`, `GpioPanel`, `UartTerminal` を独立したコンポーネントとして抽出し、状態管理を `DashboardContext` へ集約するリファクタリングを実施。
        3. パネルのクローズガードおよび、ヘッダー部分へのレイアウト一括初期化機能（Reset Layout）の実装。
        4. レスポンシブ性を高めるため、GPIOグリッドの `auto-fill` 流動アライメントを維持しつつ、左ペインのデフォルト初期幅を `400px` に広げて初期状態で8ピンが収まるように調整。
  - **Rationale:**
        1. ユーザー体験(UX)および開発体験(DX)の向上: VS Codeと同一の使用感を持つ高度なドッキング・ドラッグ＆ドロップ操作を提供し、「物理開発をソフトウェアに変革する」という製品価値を高めるため。
        2. React 19 / Vite 親和性の担保: 旧候補（GoldenLayout等）で懸念されたReact19描画エンジンとの競合・クラッシュリスクを回避するため。
        3. 変更容易性と結合の排除: コンポーネントを Context を介して疎結合に分離することで、将来のレイアウトライブラリ交換（例: FlexLayoutへの切り替え）や周辺機器追加に対する保守性を確保するため。

- **2026-06-07: HDMI 透過的プレビュー出力およびダッシュボード表示機能の追加 (Transparent HDMI Emulation)**
  - **Decision:**
        1. C++ HAL における `IDisplaySink` インターフェースの定義と、`HostDisplaySink`（BMPダンプ）および `ImxDisplaySink`（`libdrm` の動的ロードによる DRM/KMS 実機出力）の実装。
        2. 環境変数 `FORCE_HOST_DISPLAY` による出力先の透過的自動切り替えロジックの採用。
        3. ダッシュボードにおける WebSocket 経由の HDMI リアルタイム表示パネルの追加。および 64x64px などの極小画像をぼやけずに確認可能な、ピクセル等倍ズーム（100%〜1600%）と「Fitモード」を分離した UI コントロールの実装。
  - **Rationale:**
        1. 実機透過性の徹底: `FORCE_HOST_DISPLAY` により、ホストと実機でファームウェアコードを一切分岐させずに、ホスト上ではダッシュボードで確認し、実機上では物理HDMIモニターへ直接出力できるようにするため。
        2. ビルド依存性の排除: `libdrm` の動的 dlopen ロードを採用することで、ホストに `libdrm` 開発用ライブラリが存在しなくてもビルドが通り、自動テスト環境への影響を排除しつつ実機での物理出力を可能にするため。
        3. ユーザビリティの向上: 低解像度の表示出力でもアンチエイリアスでぼやけることなく、1ピクセル単位で等倍および拡大確認ができるようにするため。

- **2026-06-09: 複数UARTプロキシ（TCP Proxy）とDockview分割ペイン監視の採用**
  - **Decision:**
        1. Node.jsダッシュボード (`server.js`) 内で、各UARTに対応する外部接続用TCPポート（`3000`, `3001`など）を動的に待ち受けるTCPプロキシサーバーを起動する設計を採用。
        2. WebSocket経由のデータ通信スニッフィングと入力エコーバックによる画面同期機能を実装。
        3. フロントエンドのUART端末を、Dockviewの個別ペインに分割して画面上に並列配置できるように変更。
  - **Rationale:**
        1. Tera Term等の外部CLIエミュレータから直接コンテナ内のファームウェアと通信できる「実機開発に近い対話的なデバッグ体験」を提供するため。
        2. Web画面と外部CLIの双方で通信ログを一貫して同時に監視（ミラーリング）できるようにするため。
        3. フロントエンド開発において React と Dockview のライフサイクルを最適化し、複数端末での画面分割監視を高い堅牢性（非同期競合や重複IDによるクラッシュの防止）でサポートするため。

- **2026-06-10: ゼロコピー対応のための統一された VideoFrame インターフェースの導入 (Unified VideoFrame Interface for Zero-Copy & Emulation Fallback)**
  - **Decision:**
        1. C++ HAL の画像処理 (`IVideoProcessor`) および表示 (`IDisplaySink`) インターフェースにおいて、システムメモリポインタ (`cpu_data`) と DMA-BUF ファイル記述子 (`dma_buf_fd`) を同時に内包する `VideoFrame` 構造体を採用。
        2. シミュレーション（Mesa）環境では `cpu_data` を用いた従来通りの処理を行い、実機環境では `dma_buf_fd` が有効な場合に EGLImage 経由で GPU/DRM ドライバに直接ゼロコピーで転送する実装構造の確立。
  - **Rationale:**
        1. 実機透過性の維持: アプリケーション側のファームウェア（`main.cpp`）に動作環境（ホスト/実機）の違いによる条件分岐や `#ifdef` を一切持ち込まず、同一コードを維持するため。
        2. パフォーマンスと検証の両立: ホスト上での Mesa ソフトウェアレンダリングによるシミュレーション動作確認（透過検証）を維持しつつ、実機上での物理的な画像表示・処理においてメモリコピーオーバーヘッドを排除したゼロコピー・ハードウェアパイプラインを確立するため。

- **2026-06-13: 仮想関数フックによる i.MX 95 固有の Mali GPU ゼロコピー最適化の隠蔽と疎結合化設計 (OOP-based Mali GPU Optimization Hook)**
  - **Decision:**
        1. 基底クラスである `ImxGlesProcessorBase` に、EGLImage 属性カスタム用の `setupEglImageAttribs` および描画前後の同期用 `preDrawSync` / `postDrawSync` の保護仮想関数（仮想フック）を導入。
        2. `Imx95GlesProcessor` でこれらをオーバーライドし、Mali GPU 向けの AFBC (ARM Frame Buffer Compression) 圧縮用モディファイア設定および `ioctl(dma_buf_fd, DMA_BUF_IOCTL_SYNC)` による明示的キャッシュ同期をカプセル化して実装。
  - **Rationale:**
        1. 疎結合とDRY原則の維持: 共通レンダリングループ（`processFrame`）の重複コードを徹底的に排除しつつ、SoC特有の最適化のみをそれぞれの具象サブクラスにクリーンに分離するため。
        2. ファームウェア透過性と保守性: アプリケーション（`main.cpp`）からドライバ固有の同期処理や AFBC 設定を完全に隠蔽し、ホスト PC エミュレーションと複数実機ターゲット間でソースおよびバイナリ透過性を保証するため。

- **2026-06-14: 仮想 remoteproc による Mコア自律制御と状態同期の確立 (Autonomous remoteproc Emulation & Hot-Swap Sync)**
  - **Decision:**
        1. C Shim からの非同期プロセス制御ロジックを完全排除し、バックグラウンドの Python デーモン (`vlogic_controller.py`) に仮想 Sysfs 状態監視・自律起動停止スレッド (`remoteproc_monitor_thread`) を新設。
        2. Aコアアプリ側で FW1 停止から実際に `"offline"` 状態が反映されるまでのラグを待機する「ポーリング同期」を実装。
        3. Aコアアプリからの状態ファイル書き込み時のゴミ残りバグ（`O_TRUNC` 不足）を `write_state` ヘルパー関数の導入により解消。
  - **Rationale:**
        1. 透過性と堅牢性の極大化: C Shim 内でプロセス制御 (fork/exec/kill) を行うと、`bash` や `exec` を伴うリダイレクト時の多重起動やフック漏れ等の致命的なレースコンディションが発生するため、独立した監視デーモンモデルに刷新した。
        2. 同期競合の回避: 状態の変更通知ラグによるホットスワップ起動指令のロストを防止し、確実な Mコア切り替えと実機同等のロード信頼性を確保するため。

- **2026-06-14: FreeRTOS POSIXシミュレータポートによるMコアマルチタスク協調動作検証とスパース・クローン構成の標準化 (FreeRTOS POSIX Port Emulation & Sparse Checkout Integration)**
  - **Decision:**
        1. Mコア側のマルチタスクRTOS検証として、公式の **FreeRTOS POSIX Simulator Port** を採用し、ホストPC上で動作するマルチタスクファームウェアのシミュレーション環境を構築。
        2. ビルド時（Makefile）に自動でクローンを行う際、ファイルシステム（VirtioFS等）のI/O上限圧迫による共有マウント切断バグを回避するため、**`git clone --sparse`** を用いたスパースチェックアウトを標準化。
        3. 通常ビルド用 `clean` と外部コード除去用の `distclean`（または `cleanall`）ターゲットを分離。また、未対応オプションがあった場合に対応する Makefile まで `--` を除いた形で伝搬する汎用クリーン引数ハンドリングを `run_tests.sh` と `scenario_runner.sh` に導入。
  - **Rationale:**
        1. 透過的かつ本格的なRTOSマルチタスク協調検証: Cソースレベルでの `#ifdef` 条件分岐を完全に排除したまま、Aコア（Linux）とMコア（FreeRTOS）間のキュー/レジスタを介した非同期ハンドシェイクを実機互換でエミュレートするため。
        2. 仮想共有ストレージ耐性の向上: 大量の小ファイルをクローンする際のホストI/Oオーバーロードによるコンテナマウントクラッシュ問題（`Too many open files`）を構造的・設計的に防止するため。
        3. 開発UXの効率化と保守性: 通常の `clean` での無駄な再ダウンロードを排除しつつ、`distclean` や追加の拡張オプションがシームレスに低レイヤの Makefile へ伝搬して実行できる拡張性を確保するため。

- **2026-06-15: CMakeへのビルドシステム完全移行およびEclipse ThreadXの統合 (Complete Transition to CMake & ThreadX Integration)**
  - **Decision:**
        1. 従来の `Makefile` ベースのビルド構成から **CMake** ビルドシステムへと全面的に移行。シミュレーションエンジン（`fpgashim`, `vfpga_sim`）およびテストシナリオのビルドインフラを CMakeLists.txt に統一した。
        2. Mコア側のマルチタスクエミュレーションのバリエーション拡充のため、**Eclipse ThreadX** (旧 Azure RTOS) の POSIX ポートを統合。`11_amp_mcore_threadx` シナリオにおいて、メッセージキューおよび優先度制御を用いた協調動作を実現した。
  - **Rationale:**
        1. ビルド構造の標準化と拡張性の確保: プロジェクト全体の構成管理、Verilatorシミュレータビルド、および複数ファイルや外部ライブラリを伴うシナリオのコンパイル設定を標準的なCMakeに統一し、保守性と実機プロジェクトとの親和性を高めるため。
        2. 主要RTOSサポートの網羅: FreeRTOS に加え、車載・産業分野で多用される ThreadX をサポートすることで、多様な組み込みリアルタイムシステムのエミュレーション検証要求に対応するため。

- **2026-06-16: CMSIS-RTOS2導入による本格RTOSの統合と64bitビルド対応 (Integration of Genuine RTOS Kernels via CMSIS-RTOS2 & 64-bit Host Support)**
  - **Decision:**
        1. CMSIS-RTOS2 API の導入: 12_amp_mcore_cmsis-rtos2-freertos および 13_amp_mcore_cmsis-rtos2-threadx シナリオを実装。本物の FreeRTOS/ThreadX カーネルを背後に配置し、共通ファームウェア（mcore_rtos.c）の動作を実現した。
        2. 64bitホスト向けビルドインフラの刷新: C言語ソースの汎用的な sed 置換修正を原則撤廃し、マクロ強制定義（`cmsis_compiler.h`）とCMakeのコンパイルオプション（`-Wno-pointer-to-int-cast` 等）により、Cortex-M 依存コードとキャスト警告をインフラ層でバイパスした（※`13_amp_mcore_cmsis-rtos2-threadx/CMakeLists.txt` のみ `TX_MAX_PRIORITIES` 重複定義回避のため1箇所の `sed -i` を維持）。
        3. 共通コードの自動相互同期: 複数シナリオ間で使われる mcore_rtos.c の差分を検知し、最新のファイルをCMake構成時に自動同期するロジックを実装した。
  - **Rationale:**
        1. マルチOS検証の透過性向上: 共通の CMSIS-RTOS2 API を用いることで、Mコア側のファームウェアを変更せず、バックエンドのRTOSカーネルを自由に入れ替えてシステムシーケンスを検証できるようにするため。
        2. コード透過性と堅牢性の担保: 上流の公式ソースコードの直接改変を排除し、ツールのコンパイル設定のみで 64bit 環境（Linux/WSL2）への適応とリンクエラーの解消を完結させるため。
        3. 無限ビルド再実行の防止: 共通ファームウェアの修正漏れを防ぎつつ、コピー時のタイムスタンプ更新による CMake の無限再ビルドループを構造的に回避するため。

- **2026-06-21: OpenAMPによる非対称マルチコア(AMP)間通信エミュレーションの導入 (Introduction of OpenAMP Asymmetric Multiprocessing Emulation)**
  - **Decision:**
        1. OpenAMPシナリオ（14_amp_mcore_OpenAMP_baremetal および 15_amp_mcore_OpenAMP_freertos）の追加。
        2. Aコア（Linux）とMコア（ベアメタル / FreeRTOS）間で、仮想 VirtIO vring 共有メモリを用いた RPMsg 通信エミュレーションを確立。
        3. DTSに仮想IPIコントローラを定義し、レジスタ書き込みをトリガーとしたシミュレータ中継によるホスト間シグナル（SIGUSR1/SIGUSR2）送受信の隠蔽。
        4. remoteproc インターフェース（stateへのstart/stop書き込み）によるMコアの確実な起動・停止ライフサイクル管理の導入。
  - **Rationale:**
        1. ヘテロジニアス通信プロトコルのエミュレーション: 実機上のAMP開発で標準的に使用される OpenAMP フレームワークをホストシミュレータ上で動かし、RPMsgによる双方向メッセージ送受信やハンドシェイクのシーケンスを実機透過に検証するため。
        2. ホスト依存コードの徹底排除: ファームウェアコード内からシグナル送信や `/tmp` 上のpidファイル監視といったホスト依存処理を完全に排除し、純粋なレジスタアクセスにカプセル化することで、実機へのソース透過性と可搬性を維持するため。

- **2026-06-24: RustによるベアメタルMコアエミュレーションとリンク時多態の導入 (Rust Baremetal M-Core Emulation & Link-Time Polymorphism)**
  - **Decision:**
        1. Mコアファームウェアのバリエーションとして、Rust（`no_std` / ベアメタル想定）での実装および Aコアとのレジスタ間 AMP 通信の検証をサポートしたシナリオ（`16_amp_mcore_Rust_baremetal`）を追加。
        2. プラットフォーム依存処理（`delay_ms` や panicハンドラ等）を `extern "C"` 経由で抽象化し、ビルド（リンク）時にホスト用BSP（`host_bsp.rs`）と結合して実行可能にする「リンク時多態（Link-time Polymorphism）」のアプローチを採用。
        3. Docker 開発環境（`.devcontainer` 内の Dockerfile / devcontainer.json）への Rust ツールチェーン（`rustc`）および `rust-analyzer` 拡張機能の標準プレインストール・永続化を定義。
  - **Rationale:**
        1. 言語非依存エミュレーションの証明: F-BBが「ホストOS上のプロセスを仮想ファームウェアとして動かす」という設計をとっているため、C/C++や各種RTOSに限らず、Rustで書かれたベアメタル・リアルタイム向けコードもソースコードを変更せずにそのまま論理検証可能であることを実証するため。
        2. 真の実機透過性の担保: ソースコードに `#[cfg]` 等の条件分岐を一切含めず、リンク時に実機用のタイマーBSPかシミュレーション用の `usleep` BSPかを差し替えることで、実機コードとエミュレーションコードの100%同一性を維持するため。
        3. 開発者環境の即座立ち上げ: コンテナを再構築しても Rust のビルドやデバッグが追加のセットアップ手順なしで直ちに利用可能にするため。

- **2026-06-25: Rust向けPAC自動生成機能とRTLハードウェアタイマーシミュレーションの統合 (Rust PAC Auto-Generation & RTL Hardware Timer Integration)**
  - **Decision:**
        1. DTSからRust用のレジスタ・ペリフェラルアクセスクレート（`fbb_pac.rs`）を自動生成する `RustPACGenerator` を `gen_vfpga.py` に新規導入。
        2. シミュレーションモデル（`vfpga_top.v`）にレジスタ制御のRTLハードウェアタイマーを実装。
        3. Mコア側（`host_bsp.rs`）の `delay_ms` 遅延処理を、ホスト依存の C `usleep` から、自動生成された PAC を用いた RTL ハードウェアタイマーのレジスタポーリング処理に置き換え。また `mcore.rs` のレジスタアクセスも PAC シングルトンパターンへ完全移行。
  - **Rationale:**
        1. 真の実機等価なEmbedded Rust開発体験: ホスト依存スリープ（`usleep`）や raw pointer による unsafe 操作を排除し、実機のSVD等から生成される本物のPACと100%同等の構造化された安全なレジスタアクセスパターンをシミュレーション環境で再現するため。
        2. タイミングとプロトコルのRTL検証: 遅延時間をシミュレータ内のクロックカウント動作（RTLタイマー論理）に基づく待機処理にカプセル化することで、論理回路設計とファームウェア側のポーリング制御の完全なシームレス連動を保証するため。

- **2026-06-27: モダン組み込みRustOS (Embassy/RTIC) の統合と対称設計・安定ビルドインフラの確立**
  - **Decision:**
        1. 非同期駆動OS Embassy （標準エグゼキュータ `Executor`）とリアルタイム割り込み駆動型 RTIC の優先度タスク起動モデルをエミュレートする検証用テストシナリオ (17, 18) を追加。
        2. Aコア側（C言語 / `a_core/`）とMコア側（Rust / `m_core/`）のファイルを物理的に別ディレクトリへ分割し、対等な協調関係を明示する「対称フォルダ設計」を採用。
        3. Docker 共有ファイルシステム（VirtioFS）同期のハングアップやメモリ不足（OOM）を防止するため、CMakeビルド出力先をコンテナ内の高速なローカルストレージ（`/tmp/fbb_build`）に隔離し、成果物のみをソースルートにコピーするビルドインフラ構成に変更。また、Cargoビルドの並列数を `-j 2` に制限。
  - **Rationale:**
        1. モダンな Embedded Rust 技術スタックへの追従: 業界での採用が進む Embassy や RTIC で開発されたリアルタイムファームウェアも、F-BB上でソース透過的かつ等価に検証可能であることを証明するため。
        2. アーキテクチャの対称性の保障: Mコア（Rust）だけを `src/` 配下に格納し、Aコア（C）をルートに直置きする構造を改め、コンポーネントとしての重要性をディレクトリレベルで対等に整理するため。
        3. テスト実行時の高負荷対策と開発体験の向上: 大量の小ファイル生成とホスト-コンテナ間ファイル同期のボトルネックを物理的に排除し、環境クラッシュを防ぎ、ビルド処理を高速に安定動作させるため。

- **2026-07-11: 仮想I2C/UART等のスレーブデバイス（ペリフェラル）の疎結合化と共有ライブラリ化 (Decoupled Peripheral Emulation & Library Integration)**
  - **Decision:**
    1. `gen_vfpga.py` (ジェネレータ) および C Shim 内から特定のI2Cスレーブデバイス（EEPROM等）のエミュレーションコードを完全に排除し、単なるソケット転送（通信路中継）に一元化。
    2. 新設した共通フォルダ `src/peripherals/` 下に、プラグイン（すげ替え可能）な仮想デバイス（例: `i2c_eeprom`, `uart_loopback`）をC言語等の共有ライブラリ/バイナリとして配置。
    3. シミュレータ起動時に、コントローラ (`vlogic_controller.py`) がDTS定義をスキャンし、必要なエミュレータプロセスを自動的にバックグラウンド起動・終了管理するライフサイクルを構築。
  - **Rationale:**
    1. プラットフォームの肥大化防止: 新しいセンサーやデバイスを追加するたびに `gen_vfpga.py` を書き換える必要をなくし、長期的な保守性を維持するため。
    2. 教材の明示性と自己記述性の向上: DTS配下にスレーブデバイスを標準形式で自己記述的に明示させることで、物理接続の構成が初学者に一目で伝わるようにするため。
    3. 設計の対称性・一貫性の向上: UARTとI2Cという異なるバスプロトコルを「外部プロセスへのソケット中継」という同一の抽象化レイヤで統一し、実機透過性を無傷で維持するため。

- **2026-07-11: ジェネレータのモジュール分割と C テンプレートの完全分離 (Modularized Generator & Separated C Templates)**
  - **Decision:**
    1. 1400行以上に肥大化していた単一スクリプト `gen_vfpga.py` を、役割（モデル、パーサー、ジェネレータ、オーケストレータ）ごとに整理した `vfpga/` Python パッケージとして構造化・分割。
    2. 約700行を占めていた C Shim（`libfpgashim.c`）のインライン埋め込みテンプレート文字列を、外部ファイル `libfpgashim.c.template` へと完全分離。
  - **Rationale:**
    1. 保守性と可読性の劇的な向上: 単一責任の原則（SRP）を適用し、ジェネレータが巨大化したことによるスパゲッティ化を防止するため。
    2. 開発体験（DX）と構文解析の改善: C Shim テンプレートを独立した `.c.template` ファイルにしたことで、エディタ（VS Code等）でのシンタックスハイライト、コードフォーマット、およびリンターが自動的に効くようになり、C Shim 拡張時のコーディングバグを最小化するため。

- **2026-07-11: SPI (Flash & ADC) 全二重マルチデバイスエミュレーションと UIO 経由の Register State Tracer 連動 (Unified SPI Emulation & Register Tracer Link)**
  - **Decision:**
    1. Linux カーネルの `/dev/spidevX.Y` に対する `ioctl(SPI_IOC_MESSAGE)` 全二重通信のシステムコールインターセプトを C Shim に実装。
    2. プラグイン（外部プロセス）として **仮想 SPI Flash (W25Q128)** と **仮想 12-bit ADC (MCP3208)** を実装し、CS0/CS1 によるマルチスレーブ通信をサポート。
    3. ダッシュボード上の電圧操作スライダーと、共有メモリ `/dev/shm/spi_adc` を介した双方向リアルタイム同期を導入。
    4. DTS 内に仮想 UIO レジスタ `REG_ADC_CH0` 〜 `REG_ADC_CH7`（ベース `0x40000000`）を定義し、ファームウェア側でマッピングしてスキャンした ADC データをこのレジスタへ代入することで、ダッシュボードの `Register State Tracer` にリアルタイムで電圧推移をプロット・追跡する機能を追加。
  - **Rationale:**
    1. 実機透過性と大規模ペリフェラル対応: ハードウェア記述の ioctl 操作を 100% 透過フックすることで、既存の Linux SPI アプリケーションコードを変更なしでエミュレートできるようにするため。
    2. フルスタック状態追跡の実現: ユーザーが画面上で操作した「物理的アナログ入力」➔ 「SPI バス通信」 ➔ 「CPU (ファームウェア)」 ➔ 「仮想 FPGA 内レジスタ」 ➔ 「Tracer へのプロット」という、実機のハード/ソフト協調設計と同一の完全な検証ループをソフトウェア完結で具現化するため。

- **2026-07-18: システムコールフック（mount/umount）による仮想SDカード透過的マウントとダッシュボード統合 (Virtual SD Card Redirection & Dashboard Integration)**
  - **Decision:**
    1. C-Shimにおいて、`/dev/mmcblk0*` に対する `mount`, `umount`, `umount2` システムコールをフックし、ホスト側のシナリオ固有ディレクトリ（`sd_card/`）との間に動的シンボリックリンクを張ることで、ファームウェア側のマウント状態をエミュレート。
    2. ダッシュボードサーバーおよび React UI に仮想SDカード情報管理（`/api/sdcard/*`）および `SdCardPanel` を追加し、マウント状況・ファイルツリー探索・Text/HEXプレビュー機能の切り替えを統合。
  - **Rationale:**
    1. 透過性の担保: ファームウェアから仮想ブロックデバイス（SDカード）を操作する際、条件分岐コードを一切挟まず、通常の `mount` / `umount` を用いて透過的にファイルシステム操作を実行可能にするため。
    2. 診断の高度化: ファイルシステム上のファイルの生成や変更をホスト側からダッシュボードを介してリアルタイムに可視化し、対話型UARTコンソールによるステップバイステップ実行時の状態観察性を向上するため。

- **2026-07-19: C-Shim マジックナンバー排除と構成ヘッダーのシステム/デバイス分離 (C-Shim Type-Safe Refactoring & Configuration Header Separation)**
  - **Decision:**
    1. C-Shim (`libfpgashim.c`) における、仮想ファイルディスクリプタのフラットな配列によるマジックナンバー判定（`-100`〜`-400`等）およびインクリメントオフセットを廃止し、`FbbDeviceType` 列挙型および `FbbDeviceContext` 構造体を用いた型安全な状態管理に移行。
    2. C-Shimにおいて、OSによるFD再利用時の状態不整合を防ぐため、`close` システムコールをフックして `fd_contexts[fd]` の情報を自動クリアするロジックを実装。
    3. 設定ヘッダーを、F-BBシミュレーションインフラ層（C-Shim/シミュレータ）用の `vfpga_system_config.h`（`src/include/`に配置）と、シナリオ固有のデバイスパス定義用の `vfpga_device_config.h`（各シナリオ直下に配置）に完全分離。
    4. ファームウェア側のソースコード（`main.c`等）からは `"vfpga_device_config.h"` のみをインクルードするようにし、絶対パス（`PROJECT_ROOT`）等のホスト環境依存定数はヘッダーから完全排除してCMakeのコンパイル定義 `-DPROJECT_ROOT` として注入。
  - **Rationale:**
    1. 堅牢性と開発体験（DX）の向上: 暗黙の数値のやり取りによるデバッグ困難な「技術負債」を排除し、型安全かつメモリ再利用に強い高信頼なインターセプト基盤を再構築するため。
    2. 関心の分離と学習コストの低減: F-BB特有のシミュレーション内部パラメータをシナリオから完全に隠蔽し、学習者が純粋なSoCデバイスツリーおよびファームウェア開発（論理パス定義）に100%集中できるようにするため。
    3. 100%の実機透過性と可搬性の実現: 設定ファイルからビルドマシンの絶対パス環境依存を完全に排除し、シナリオフォルダを実機ボード等へコピーした際にそのまま独立してコンパイルできるようにするため。

- **2026-07-19: DTSパーサー共通化（DRY化）とデーモン起動の疎結合化（ランチャーレジストリ） (DTSParser Unification & Daemon Launcher Registry Refactoring)**
  - **Decision:**
    1. シミュレーションコントローラ (`vlogic_controller.py`) にて重複して実装されていた正規表現ベースの DTS 解析処理を完全廃止し、共通の `DTSParser` をインポートして再利用する設計に統一。
    2. コントローラ内にハードコードされていた周辺機器（EEPROM, OLED, UART, Flash, ADC）の起動・引数構築ロジックを、疎結合な `LAUNCHER_REGISTRY` マップによるメタデータ起動方式に刷新。
    3. C-Shim (`libfpgashim.c`) とコントローラ間のシナリオ依存関係の不整合を解消するため、コントローラ起動時に現在アクティブなシナリオパスを `/tmp/fbb_active_scenario` に書き出し、C-Shim 側で `FBB_SD_DIR` 環境変数が未指定の際にこのファイルを読み込んでインテリジェントに動的フォールバック（シナリオの `sd_card/` フォルダの自動特定）を実行する仕組みを導入。
    4. UART 探索の TCP ベースポート（`2000`）を環境変数 `FBB_UART_BASE_PORT` により任意に変更可能にするオプションを実装。
  - **Rationale:**
    1. DRY原則と保守性向上: DTSパースという極めて重要な解析処理を一箇所に集約し、今後のDTS機能拡張時にコントローラへの波及変更やバグの発生を未然に防止するため。
    2. プラグイン拡張性の担保: 周辺機器の増設時に、コントローラ本体のメインフローを変更せず registry マップの設定行を追加するだけで対応可能にし、オープン・クローズドの原則（OCP）を順守するため。
    3. 自動フォールバックの整合性向上: 設定の無い状態でのSDカードフォールバック先が、他のシナリオ実行時のゴミが残るグローバルパス（`/sandbox/sd_card`）から、実行中シナリオローカルの `sd_card/` ディレクトリに自動修正されることで、クリーンかつ直観的な動作を保証するため。

- **2026-07-20: UART設定（ボーレート）監視の導入とダッシュボード可視化 (UART Configuration Monitoring & Dashboard Visualization)**
  - **Decision:**
    1. C-Shim (`libfpgashim.c`) にて、`tcsetattr` / `cfsetospeed` / `cfsetispeed` システムコールをフックし、明示的に設定されたボーレートと構成（ビット長・パリティ・ストップビット）を追跡する仕組みを実装。
    2. UARTが初期化（`open`）された時点で、F-BBは `/tmp/fbb_uart_baud_vfpga_uart_<id>` ファイルに初期フォールバック値（`9600 8N1 default`）を書き出す。明示的にボーレートが設定された場合は、`default` フラグなしの設定文字列（例: `115200 8N1`）で同ファイルを更新する。
    3. ダッシュボードのバックエンド（`server.js`）は、`chokidar` を用いてこれらの状態ファイルを常時監視（ファイルが存在しない場合は監視リストに動的に追加・検知）し、状態変化時に WebSocket でフロントエンドへブロードキャストする。
    4. フロントエンド（`UartTerminal.jsx`）は、各シリアルペインのヘッダー右端にUARTバッジを追加。明示的な設定がない場合（`default` フラグ付き）は、誤解を避けるため赤色のバッジで **`Baud: Unconfigured`** と警告表示し、明示的設定が適用された場合のみ青色のバッジで **`Baud: 115200 8N1`** などと正常表示する。
    5. テスト実行ランナー (`start_lab.sh`) およびクリーンアップオプションに、シミュレーション開始/終了時の `/tmp/fbb_uart_*` ファイルの確実なクリーンアップ処理を追加。
    6. ダッシュボードのビルド・依存インストールを簡略化する `rebuild_dashboard.sh` を導入。
    7. 回帰テストランナー `regression_test.py` に shebang を追加し、実行可能権限を設定。
  - **Rationale:**
    1. 実機移植時のバグ（シリアル設定漏れ）の机上検知: PTY（エミュレータ）の特性上、シリアル速度を設定しなくてもTCPブリッジを介して通信自体が成立してしまう問題に対し、明示的なボーレート設定の有無を警告することで、実機移植時の通信不能トラブルを未然に防止するため。
    2. 開発者の混乱回避: 未設定のデフォルト値を数値（例: 38400 や 9600）でそのまま表示すると、開発者がそれを「実機のデフォルト値」と誤認して物理端末の設定を合わせてしまうリスクがあるため、明示的に `Unconfigured` と警告表記することで、ソースコード側での正しいボーレート設定の実装へと誘導するため。
- **2026-07-26: サードパーティ・ペリフェラル・プラグイン・アーキテクチャ (PPA) と DTS インクルード機構の導入 (Peripheral Plugin Architecture & DTS Include Support)**
  - **Decision:**
    1. コントローラ (`vlogic_controller.py`) 内のハードコード辞書 (`LAUNCHER_REGISTRY`) を撤廃し、ペリフェラルモデルを独立パッケージ化する `fbb-plugin.json` マニフェスト規格と、5 段階の探索パス（シナリオローカル / プロジェクト / ユーザーホーム / システム共通 / `$FBB_PLUGIN_PATH`）から動的発見・自動起動する PPA エンジンを導入。
    2. `src/peripherals/` を再構造化し、公式標準プラグイン群（`microchip_at24c02c`, `winbond_w25q128`, `microchip_mcp3208`, `solomon_ssd1306`, `generic_uart_loopback`）内に `fbb-plugin.json` マニフェスト、メーカー提供型 `.dtsi` 定義、およびエミュレータ C++ ソースコード（`.cpp`）を全集約・再配置。
    3. `DTSParser`（`scripts/vfpga/parser.py`）に C プリプロセッサと同等の再帰的 `#include` プリプロセス機能および `&label` ノードアンカー参照の自動結合（マージ）機構を実装。シナリオ側 `config.dts` からメーカー提供 `.dtsi` をそのまま 1 行でインクルードして流用可能に改善。
    4. ダッシュボード（React UI）側に、JSON 宣言型 UI スキーマや Canvas ストリームを動的レンダリングする共通ペイン規格 `GenericPeripheralPane.jsx` を導入。
    5. PPA ペリフェラルの疑似データファイル (`mock_file`) の生成・参照先を `/tmp/fbb/<scenario_name>/` へ自動補正・ルーティングし、学習者のシナリオディレクトリ内に不要なゴミファイルやフォルダを発生させない「ノイズゼロ」構造を徹底。
  - **Rationale:**
    1. オープンなエコシステムの構築: F-BB 開発者が世界中の周辺機器ライブラリをすべて自前で保守することは不可能であるため、半導体・ペリフェラルメーカーやサードパーティが自律的に F-BB 対応仮想ライブラリを提供・配布できる拡張可能なプラグイン構造へと転換するため。
    2. 100% の実機透過性と再利用性: メーカー提供の `.dtsi` を `#include` し、物理的なジャンパーピン配線を DTS 上でソフトウェア記述させることで、ファームウェア側の `#ifdef` 分岐やエミュレータ側のピン番号ハードコードを排除するため。
    3. 学習者目線（Learner-Centric Simplicity）の維持: テストシナリオ領域に F-BB バックグラウンド都合のダミーファイルや生成物を一切置かないカプセル化を適用し、学習者が C コードと DTS に100%集中できる環境を保証するため。

- **2026-08-02: Zynq AXI CDMA 同期 `memcpy` エミュレーションと事前アライメント・境界エラー検証機構の導入 (Zynq AXI CDMA Emulation & Boundary Validation)**
  - **Decision:**
        1. Zynq SoC 標準の Xilinx AXI CDMA IP (`xlnx,axi-cdma-1.00.a`) の仕様に準拠し、`BTT` (`0x28`) レジスタ書き込みをトリガーとする高速同期的 DMA 転送エミュレーションを導入（※当初は FW/Test 1〜4 での `memcpy` + `CDMASR` 境界検証を整備し、後に `SimulatorGenerator` (`sim_main.cpp`) 側での Simple-mode ハードウェア `BTT` `memmove`＋`IOC_IrqEn` `eventfd` 通知と `20_dma_cdma` Test 5 へ拡張）。
        2. 転送実行前の 32-bit アライメント事前チェックおよび未マップアドレス検証ロジックを導入。非アライメント指定時はステータスレジスタ `CDMASR`（Bit 4: `DMAIntErr`）、未マップアドレス時は `CDMASR`（Bit 6: `DMADecErr`）をセット（※当初の FW/Test 1〜4 同期実装は後に全 6 テストとも `SimulatorGenerator` の Simple-mode HW 機能モデル `process_simple_cdma()` へ統合）。
        3. 短小転送（バッファアンダーラン）時における領域外領域の非侵襲（Past Stale Data 残留）現象、およびバッファ容量超過時における溢れデータの切捨て破棄と `CDMASR`（Bit 5: `OVERRUN_ERR`）エラーフラグ判定をシナリオファームウェアで再現。
        4. C-Shim 内の全 MMIO デバイス (`uio`, `gpio`, `dma`) を物理ベースアドレス（`base_addr`）で昇順ソートし、`routes[0]` が常に最小物理アドレスを指すよう補正することで、負のオフセットによる `mmap` 失敗を構造的に防止。
        5. ダッシュボードの `Register Monitor` に `dma` デバイスのレジスタ変更をブロードキャストする Telemetry 送信フィルターを追加し、専用テストシナリオ [`20_dma_cdma`](../../tests/scenarios/20_dma_cdma/README.md) を整備。
  - **Rationale:**
        1. 高速レスポンスと安定性の両立: 重厚な AXI 物理バスシミュレーションによる大幅な速度低下や複雑な Mutex 排他制御によるデッドロックリスクを完全に回避し、ホスト PC メモリ（30〜100 GB/s）の超広帯域を活用した同期的即時転送を提供するため。
        2. 実機ファームウェアのエラーハンドリング検証: 実機で極めて検証困難な「アライメント指定ミス」や「境界外データ転送」に対するファームウェア側の保護ロジックを、実機透過性 100% のまま即座かつ安全にテスト可能にするため。

- **2026-08-08: AMP Mコア AXI CDMA オフロード制御とリアルタイム DMA エミュレーションの導入 (AMP M-Core AXI CDMA Offloading)**
  - **Decision:**
        1. シナリオ 20 (`20_dma_cdma`) で構築した Zynq AXI CDMA IP (`xlnx,axi-cdma-1.00.a` @ `0x40002000`) レジスタモデルおよび C-Shim バスインターセプトエンジンを一切変更することなく 100% 共通再利用。
        2. Aコア (Linux) と Mコア (Cortex-M / ベアメタル) 間で AMP 構成を確立し、Aコアからの `remoteproc` ライフサイクル管理のもと、Mコアファームウェア (`mcore_cdma.c`) から AXI CDMA レジスタおよび共有 DRAM メモリ (`0x40000000` ↔ `0x40003000`) を直接 MMIO 制御。
        3. Aコア/Mコアともに `#if` プリプロセッサ条件分岐を含まない `__builtin___clear_cache()` を用いたピュア C 実装を維持し、ホスト PC 上での高速動作と実機 Zynq/ZynqMP RPU（Cortex-R5 / M4）での 100% 実機透過性を完全両立。
        4. 専用テストシナリオ [`20b_mcore_cdma`](../../tests/scenarios/20b_mcore_cdma/README.md) を新設し、対話型 GPIO スイッチ操作（B0〜B3）および一括バッチ自動回帰テストを統合。
  - **Rationale:**
        1. リアルタイム DMA オフロードの学習価値提供: 重厚な Linux OS の CPU 負荷をかけずに Mコアへ DMA 転送処理をオフロードする組み込みヘテロジニアスシステムのベストプラクティスを学べる環境を提供するため。
        2. アーキテクチャの統一性と安定性維持: 単一の情報源 (Single Source of Truth) の原則に従い、コアエミュレーションエンジンの設計・ロジックを変更することなく単一の CDMA 仕様を Aコア/Mコア双方向から安全に共有可能にするため。

- **2026-08-09: PPA 2.0 Adafruit HT16K33 7セグメントLED プラグイン、多重 I2C シナリオ 02e、およびマルチ UART ポート連動修正の統合 (Adafruit HT16K33 7-Segment LED Plugin & Multi-UART Dynamic Port Assignment)**
  - **Decision:**
        1. Adafruit 0.56" 4-Digit 7-Segment HT16K33 I2C Display (Holtek HT16K33 コントローラ内蔵) の公式 PPA 2.0 プラグイン (`adafruit_ht16k33`) を `src/peripherals/official_plugins/adafruit_ht16k33/` に新設し、1:1 実基板ベクター画像 (`board.svg`)、表示RAMパース (`ht16k33.cpp`)、および `ht16k33.dtsi` を統合。
        2. `src/peripherals/CMakeLists.txt` に Zero-Touch PPA 2.0 動的自動発見エンジンを統合し、`official_plugins/<vendor_model>/` 配下の `fbb-plugin.json` および `.cpp` をコンパイル時に自動検知・ターゲットビルド。
        3. `generator_rtl.py` および `vlogic_controller.py` に正規表現ベースのマルチ `compatible` 検索ロジック (`find_plugin_for_compat`) を導入し、`"adafruit,ht16k33-red", "holtek,ht16k33"` のようなカンマ区切り DTS 表記を自動マッチング。
        4. `generator_rtl.py` におけるマルチ UART デバイスの `port` プロパティ未指定時のフォールバック計算を `2000 + idx` へ修正し、同一ポート重複衝突を構造的に防止。
        5. Web ダッシュボードの 7 セグメント LED レンダラー（当時の `OledDisplay.jsx`、現行は `GenericPeripheralPane.jsx` に統合）を改修し、六角形セグメント G トポロジー、順傾斜 -6deg イタリックコロン、表示カラー動的連動 (`ledColor`: Red, Green, Yellow, Blue, White)、および Dockview 独立ペイン分割を完全実装。
        6. 専用テストシナリオ [`02e_ht16k33_7seg_i2c`](../../tests/scenarios/02e_ht16k33_7seg_i2c/README.md) を新設し、単一 I2C バス上での SSD1306 OLED ディスプレイと HT16K33 7 セグメント LED の並列リアルタイム制御および一括回帰テストを統合。
  - **Rationale:**
        1. リアルな表示器デバッグ体験の提供: 従来のグラフィック OLED に加え、数値・Hex 診断コード表示で汎用的に用いられる 7 セグメント LED モジュールを標準サポートし、1:1 ベクター基板と連動した実機同様の UI 体験を提供するため。
        2. アーキテクチャの統一性と拡張性確保: 特定のデバイスやポート番号のハードコードを排除し、DTS 駆動の型安全なマルチデバイス・マルチ UART 連動機構を単一の情報源 (Single Source of Truth) の下で実現するため。

- **2026-08-10: PPA Zero-Touch サードパーティ非侵襲化 ＆ バス中立 `.dtsi` 設計規約の確立 (PPA Zero-Touch Vendor Isolation & Bus-Neutral Inclusion Standard)**
  - **Decision:**
        1. サードパーティ・ベンダーが新規プラグインを追加する際、F-BB 本体のコアファイル (`server.js`, `vlogic_controller.py`, `generator_rtl.py`, React UI) へのコード修正を一切不要（100% Zero-Touch）とする非侵襲設計原則を確立。
        2. プラグイン `.dtsi` ファイル内の特定バスノード名 (`&i2c1`, `&i2c0`) のハードコードを廃止し、`#ifndef FBB_I2C_BUS #define FBB_I2C_BUS i2c0 #endif` によるマクロオーバーライドおよび `DTSParser` での標準 `#define` 自動展開ロジックを統合。シナリオ側の任意のバスノード (`i2c0`, `i2c1`, `i2c2`) へ安全に結合可能化。
        3. `generator_rtl.py` において、同一バス上に同一ペリフェラルが複数接続された場合でも、Hex アドレス/ユニット名 (例: `(0x70)`, `(CS0)`) を `ui_widget.title` へ自動付与し、Web ダッシュボードの Dockview タブ上で一目で識別可能にするマルチインスタンスラベル自動生成ロジックを統合。
        4. `server.js` の `/dev/shm/fbb_*` スキャンを汎用 WebSocket イベント `peripheral:frame` に完全集約し、`GenericPeripheralPane.jsx` 側の動的 SHM フレーム参照キー解決により、特定デバイス名への依存を解消。
        5. `src/peripherals/README.md` Section 3 を更新し、サードパーティ・ベンダー向け Zero-Touch プラグイン構築規約を明記。
  - **Rationale:**
        1. サードパーティ生態系の拡張性確保: ベンダーや開発者が本体コードを修正することなく、独自の仮想デバイスプラグインをフォルダ単位で追加・配布可能にするため。
        2. 完全なカプセル化と保守性の向上: シミュレーション基盤コアと周辺デバイスエミュレータの結合度を極限まで下げ、単一の責任（Single Responsibility）を徹底するため。

- **2026-08-11: PPA 4.0 汎用 HUB75 64x64 / 128x64 デイジーチェーン RGB LED マトリクス・プラグインの導入と自立型オーバーレイオフセット設計の確立 (PPA 4.0 HUB75 Dual-Panel Daisy-Chain & Decoupled PCB Overlay Offset Architecture)**
  - **Decision:**
        1. 汎用 HUB75 64x64 および 128x64 Dual-Panel デイジーチェーン RGB LED マトリクスパネルの公式 PPA 4.0 プラグイン (`generic_hub75_matrix64x64`) を `src/peripherals/official_plugins/generic_hub75_matrix64x64/` に新設。
        2. シナリオ `06b_hub75_matrix_64x64`（単体64x64）および `06c_hub75_matrix_daisy_chain`（128x64 ウルトラワイド・デイジーチェーン接続）を追加。128x64 ウルトラワイドフォント（5x7 ASCII）横スクロールアニメーションおよびパネル間横断バウンスボール物理シミュレーションを実装。
        3. `GenericPeripheralPane.jsx` 側の固定オフセット数値を完全廃止し、標準基板切欠窓 (`left: 24.1667%, top: 5.5556%, width: 66.6667%, height: 88.8889%` / `x=116, y=20, width=320, height=320`) をデフォルト基準値としつつ、各デバイス/コントロール側が個別の `overlay_offset` を自立保持・指定可能なアタッチ構造へ改修。
        4. DTS 由来の `grid_size`（例: `"64 64"` 文字列）が JavaScript インデックス評価で `'6'`（列数=6）および `'4'`（行数=4）に化ける現象を型安全な `parseGrid` 関数および `generator_rtl.py` の数値キャストにより解決。
        5. 基板 SVG の `<svg viewBox="...">` およびアスペクト比を動的に抽出してコンテナに適用する `viewBox` パース化を導入。
        6. `dashboard/server.js` の `getSdCardDir()` における絶対パス結合バグおよび起動時 `fs.existsSync` 依存によるフォールバック不整合を `path.isAbsolute()` により完全修正。
        7. `DashboardContext.jsx` および `GpioPanel.jsx` の GPIO 判定フィルタに `isGpioDev` を導入し、UIO 登録された BRAM や DMA メモリ空間の誤表示を完全に除外。
        8. `main.cpp` の POSIX `signal_handler` にて `SIGINT` を `SIG_DFL` に復元後に `raise(sig)` する修正を全シナリオに適用し、Ctrl+C 中断時にターミナルが確実に復帰するライフサイクルを確立。
  - **Rationale:**
        1. 高解像度および複数パネル接続のエミュレーション実証: 単一 SoC コントローラから 2 枚の HUB75 パネルを高速シフトレジスタで数珠繋ぎ（デイジーチェーン）制御する先進的なディスプレイ壁構成を、実機透過 100% で検証可能にするため。
        2. コンポーネント位置決定の完全な自律化とカプセル化: ダッシュボードコア側に特定デバイスの座標をハードコードする密結合を完全に破棄し、標準画面窓基準 + デバイス自立オフセットの設計原則を徹底するため。

- **2026-08-12: PPA 5.0 GenericPeripheralPane デフォルト PCB View 化、拡大時マウスドラッグパンニング、および Socket プロバイダエクスポート適正化 (PPA 5.0 Peripheral View Optimization & Interactive Drag Panning Standard)**
  - **Decision:**
        1. `DashboardContext.jsx` の Provider エクスポート値 `value` に Socket.IO 通信オブジェクト `socket` を含める修正を行い、`GenericPeripheralPane.jsx` での `socket.emit("peripheral:action")` 通信非導通バグを根本解決。
        2. `GenericPeripheralPane.jsx` の初期表示モードを `[Screen]` から 1:1 実基板画像を表示する **`[PCB Board]`** へデフォルト変更。
        3. 50%〜400% のズーム時におけるマウスのクリック＆ドラッグによる自由視点移動（パンニング機能）を `GenericPeripheralPane.jsx` に組み込み、はみ出した基板領域の視認性を劇的に向上。`RotateCcw`（リセット）ボタンにより拡大率およびドラッグ位置の一括初期位置復元をサポート。
        4. `libfpgashim.c` における SPI デバイス判定関数 `is_spi_device()` の正規実装により `/dev/spidevX.Y` パスフックを正常化。
  - **Rationale:**
        1. 実機視覚操作体験の極致提供: ペリフェラル画面を開いた際、実機基板グラフィックをデフォルト前面に表示し、高倍率ズーム時でも自由なマウスドラッグで細部を観察できる直感的なデバッグ UI 環境を開発者に提供するため。
        2. UI-バックエンド通信信頼性の完全保護: オブジェクトエクスポート漏れによるサイレントエラー（エラー非発生でのパケット未送信）を排除し、PPA 5.0 データ駆動プロトコルの堅牢性を 100% 保証するため。

- **2026-08-22: ADR #008 UIO 非同期割り込み（IRQ）エミュレーションと `eventfd` 透過ブロッキング機構の導入 (UIO Asynchronous Interrupt & eventfd Blocking Emulation)**
  - **Decision:**
        1. C-Shim (`libfpgashim.c.template`) において `/dev/uio*` に対する `read()` システムコールを横取りし、Linux ネイティブの `eventfd(0, EFD_CLOEXEC)` を用いて割込発生まで FW プロセスを安全にブロック待機させる `FbbDeviceContext` 拡張機能を導入。
        2. シミュレータまたはコントローラからの割り込み発生通知を `eventfd` への書き込みによって中継し、FW 側の待機を即座に起床・解除。
        3. FW が `/dev/uio*` へ `1` を書き込む割り込み再有効化（`uio_unmask`）シーケンスを透過捕捉。
        4. 専用テストシナリオ [`01b_uio_irq_interrupt`](../../tests/scenarios/01b_uio_irq_interrupt/README.md) を新設。
  - **Rationale:**
        1. 実機ファームウェアのコード透過性 100% の維持: 実機 FW に `#ifdef` プリプロセッサ分岐を一切挟まず、プロダクション水準の実務標準 UIO 割込駆動ドライバをそのままホスト環境で透過実行可能にするため。

- **2026-08-29: Linux SocketCAN (`AF_CAN`) API の完全透過エミュレーションと車載 ECU 診断環境の導入 (Full Transparent SocketCAN API Emulation & Automotive Gateway Diagnostics)**
  *(注: 当初記載の `ADR #009` 番号は [ARCHITECTURE_MANIFEST.md](../../ARCHITECTURE_MANIFEST.md) 側の正準 `ADR #009`（統一 CLI ツールキット `fbb-cli` / PPA 拡張仕様）と衝突するため番号表記を整理)*
  - **Decision:**
        1. C-Shim に `socket(AF_CAN, SOCK_RAW, CAN_RAW)`, `bind()`, `setsockopt(CAN_RAW_FILTER)`, `ioctl(SIOCGIFINDEX)` 等のシステムコールインターセプトを実装。
        2. 外部ブローカーデーモンを排したサーバレス・マルチキャスト（`/tmp/fbb_can_p{bus_id}/`）とロックフリー共有メモリリングバッファ（`/dev/shm/fbb_can_ring{bus_id}`）によるゼロオーバーヘッド通信を実現。
        3. Web ダッシュボードに `CanAnalyzerPane`（リアルタイムパケットテーブル & OBD-II パケットインジェクター）を導入。
        4. 対話型 UART コンソールメニュー（`/dev/ttyPS1`）と自動回帰テストモードの切替機構を備えた車載ゲートウェイシナリオ [`21_can_socketcan_ecu`](../../tests/scenarios/21_can_socketcan_ecu/README.md) を統合。
  - **Rationale:**
        1. 物理トランシーバ不要の車載通信開発: 物理 CAN インターフェースやカーネル `vcan` モジュールを必要とせず、実機の車載 ECU ファームウェアや診断ツール（OBD-II / UDS）をホスト PC 上で 100% 透過的に開発・検証できるようにするため。

- **2026-08-30: ADR #010 トランザクション・ロガー＆プロトコル・アサーション・エンジンの導入 (Transaction Logger & Register Protocol Assertion Engine)**
  - **Decision:**
        1. DTS レジスタ定義に `: RO`, `: WO`, `: RW` 属性をオプショナル拡張し、省略時は自動で `: RW` として処理する 100% 上位互換性を確保。
        2. C-Shim にて Read-Only レジスタへの誤書き込みや Write-Only レジスタからの読み出し試行をリアルタイム検知し、標準エラー出力への赤字アサートメッセージ出力および `/tmp/fbb_protocol_violations.log` への構造化ログ記録を行うプロトコル・アサーション機構を導入。
        3. Web ダッシュボードにアクセス履歴および違反警告をリアルタイム可視化する `TransactionLoggerPane` を導入。
        4. 専用テストシナリオ [`01c_protocol_assertion`](../../tests/scenarios/01c_protocol_assertion/README.md) を新設。
  - **Rationale:**
        1. ハードウェアでのサイレントエラー撲滅: 実機 FPGA/SoC で Read-Only レジスタへ誤って Write を行った際にハードウェアが暗黙に無視（Silent Failure）する挙動に対し、テキストおよび UI レベルで違反をミリ秒で即時切り分け可能にするため。

- **2026-09-06: ADR #011 決定論的シード再現型カオス・障害注入エンジンと Web ダッシュボード統合マルチコア・ライフサイクル管理の導入 (Deterministic PRNG Chaos Fault Injection & Dashboard Multi-Core Lifecycle Architecture)**
  - **Decision:**
        1. C-Shim (`libfpgashim.c.template`) に SplitMix64 初期化 + `xorshift128+` PRNG による決定論的カオスエンジンを組み込み。同一シード（`FBB_CHAOS_SEED`）を与えることで、全く同一の障害注入シーケンスを 100% 決定論的に再現可能化。
        2. カオスモード無効時（`FBB_CHAOS_MODE=0` または未設定）は単一のインライン条件分岐のみとし、完全ゼロオーバーヘッド動作を保証。
        3. I2C（確率的 NACK / タイムアウト ETIMEDOUT）、SPI（データバッファのビット反転）、UIO（割り込み待機タイムアウト）、CDMA（非アライメント DecErr 偽装）、SocketCAN（パケット暗黙ドロップ）の障害モデルを実装し、`/tmp/fbb_chaos_injection.log` へ構造化ログを記録。
        4. Web ダッシュボードに `ChaosPanel` を追加し、Off / Random / Fixed モード切替、シード再生成（Reroll）、障害率（0.1%〜100%）スライダー、対象ペリフェラル選択、および CLI 再現コマンド（`fbb test <scenario> --chaos --seed ...`）のワンクリックコピー機能を提供。
        5. 停止した特定コアのみを個別に起動・再試行できる選択的マルチコア・ライフサイクル管理 API（`/api/scenario/restart`）および、再起動・再接続時にもコンソール出力を失わない 64KB 永続 UART リングバッファ（`/tmp/fbb_uart.history`）を統合。
        6. 専用テストシナリオ [`01d_chaos_fault_injection`](../../tests/scenarios/01d_chaos_fault_injection/README.md) を新設。
  - **Rationale:**
        1. 異常系テストの決定論的再現性の確立: 宇宙線や電気ノイズ、断線などの偶発的障害に対するファームウェアの再試行・フォールトトレラント耐性を、同一シードによる 100% の決定論的再現性をもってホスト環境で検証可能にするため。
        2. 開発・デバッグサイクルの極大化: 障害発生により異常停止したコアのみをダッシュボードや CLI から即座に再起動して再試行できるようにし、再起動時も過去ログを失わない堅牢な観測環境を提供するため。

- **2026-09-19: ADR #012 ros2_control ハードウェア境界の最小セット検証 (Scenario 22) とゼロインストール互換レイヤーの導入 (Zero-Install ros2_control SystemInterface Verification)**
  - **Decision:**
        1. ROS 2 実践プロジェクト (`P02_robot_amr_ros2`) に先立ち、巨大な ROS 2 ディストリビューション (Humble/Jazzy等) のインストールを一切要求せず、純粋な C++17 と Linux 標準ツールのみで動作する「基盤技術の最小セット検証シナリオ」として [`22_ros2_control_minimal`](../../tests/scenarios/22_ros2_control_minimal/README.md) を新設。
        2. `hardware_interface::SystemInterface` の主要 API (`on_init`, `on_activate`, `read`, `write`, `export_state_interfaces`, `export_command_interfaces`) を外部依存ゼロの完全互換ヘッダーとして提供。
        3. UIO MMIO / 1kHz リアルタイム制御ループ / 双輪エンコーダ / ハードウェア E-STOP / プロトコル・アサーション / 32-bit カウンタ折り返し（Wrap-around）耐性の網羅的自動検証を実装。
  - **Rationale:**
        1. ゼロヘビーインストールと学習純度の維持: 巨大な ROS 2 パッケージ群のインストールを課すことなく、最もクリティカルかつ障害が発生しやすいハードウェア/ソフトウェア境界（UIO MMIO と 1kHz 決定論的ジッター）を隔離して高速かつ確実に検証可能にするため。

- **2026-09-20: ADR #013 自律移動ロボット (AMR) 向け `ros2_control` 実践シナリオ (`P02_robot_amr_ros2`) と 2-Tier DPPA/PPA コックピットの導入 (AMR Differential Drive ros2_control Integration & 2-Tier Modular DPPA Cockpit)**
  - **Decision:**
        1. 実製品相当の差動2輪 AMR スタック（`ros2_control`、`DiffDriveController`、ルンゲクッタ2次積分オドメトリ計算、双輪 PWM/QEI エンコーダ、ハードウェア E-STOP）を統合した実践シナリオ [`P02_robot_amr_ros2`](../../tests/scenarios/P02_robot_amr_ros2/README.md) を新設。
        2. Web ダッシュボードのロボット操作卓について、単一巨大ペインへの集約を避け、DPPA（Dashboard Pane Plugin Architecture）のマルチモニター Pop-out（`createPortal`）および Dockview グリッド機能を最大限に活かせる「4つの特化型ペイン構成」(`ros2ControlStatus`, `ros2JointWaveform`, `ros2TeleopConsole`, `ros2PoseMap2D`) を採用。
        3. 汎用性とロボット特化 UX を両立するため、Tier 1（汎用コア: Lifecycle, Multi-joint Waveform, Teleop/E-STOP）と Tier 2（PPA データ駆動アドオン: `amr_manifest.json` に基づく 2D Pose & Map）の 2-Tier アーキテクチャを確立。
  - **Rationale:**
        1. ゼロヘビーインストールと実機運用の完全両立: 数秒でビルド・実行可能な軽量性を維持しつつ、ROS 2 エコシステム（`/cmd_vel`, `/odom`）と 100% 相互運用可能とするため。
        2. DPPA/PPA 責務分離の堅持: ダッシュボードコアに特定ロボットの幾何寸法やパラメータをハードコードせず、`amr_manifest.json` を Single Source of Truth として動的取得することで、他車種やカスタムロボットへの高い拡張性を担保するため。

- **2026-10-17: ADR #014 シナリオ別 UI レイアウト契約 (fbb_layout.json) と DTS 整合性の標準化 (Standardization of Scenario-Specific UI Layout Contracts and DTS SSoT Invariants)**
  - **Decision:**
        1. 各テストシナリオに配置される `fbb_layout.json`（およびマルチスクリーン用 `fbb_layout_${screen}.json`）について、DTS ノード名との完全一致（SSoT 拘束）、必須メタデータ `params._componentName` の付与、およびダッシュボード本体側での対症療法的名前リマップの禁止を定めた。
  - **Rationale:**
        1. シナリオごとに異なる非標準実装が放置される構造的要因を断ち、DTS と UI レイアウトの厳格な結合契約を明文化するため。

- **2026-11-06: ADR #015 Linux標準Device Tree (DTS) の完全維持とGeneral Tree Registers (GTR) 仮想ハードウェア契約分離アーキテクチャの導入 (Decoupling of Upstream-Compliant Linux DTS and General Tree Registers (GTR) Virtual Contract Architecture)**
  - **Decision:**
        1. ハードウェア仕様定義を upstream Linux カーネル準拠の `config.dts` と、仮想ハードウェア・シミュレータ契約の `config.gtr` に完全分離。
        2. `config.dts` からすべての `registers = ...;` 独自プロパティを排除し、実機ボード（Yocto/PetaLinux等）と完全同一のファイル共有を実現。
        3. `config.gtr` において `/include/ "config.dts"` および `&label { registers = ...; };` 構文を採用し、Linux Device Tree の参照結合セマンティクスに完全準拠。
        4. `scripts/vfpga/parser.py`、CLI（`bin/fbb`）、Webダッシュボード（`server.js`、React コンポーネント）、ビルドインフラ（`start_lab.sh`、`scenario_runner.sh`）を `config.gtr` 優先（`config.dts` 透過フォールバック）に対応。
        5. F-BB コア（当時 36 シナリオ、現行 42 シナリオ）、`RetroCoreTracer-FBB`、`SpaceGuidance-FBB`、`GridAligner-FBB`、`SoundLab-FBB` の全エコシステムにおいて GTR 分離を一貫適用（※`ADR #016〜#019` 以降の決定事項は [ARCHITECTURE_MANIFEST.md](../../ARCHITECTURE_MANIFEST.md) を参照）。
  - **Rationale:**
        1. 初学者の教育的純度の保護: Linux デバイスツリーの標準規約に反する独自拡張（DTSへのレジスタ直書き等）を排除し、初学者が本物のLinuxカーネル開発に通用する正しい知識を身につけられるようにするため。
        2. 実機への完全透過移行: `config.dts` を1行も修正することなくそのまま本番 Linux 環境へ投入・ビルド可能とするため。
