# scripts/ ARCHITECTURE_MANIFEST.md

## Part 1: このマニフェストの取扱説明書 (Guide)

### 1.1 目的 (Purpose)
本マニフェストは、`scripts/` 配下の自動生成エンジン（`gen_vfpga.py` / `vfpga/`）、HDL 仕様抽出ツール（`v2gtr`）、ローカル AI 連携、および静的検証スクリプトの設計原則と不変条件を規定する。

### 1.2 憲章の書き方 (Guidelines)
- 抽象原則（DTS/GTR 中心設計、厳格な疎結合、118 ピン標準）と、生成器の具象仕様・テスト義務を分離して記述する。
- 生成コード（`libfpgashim.c`, `vfpga_top.v`, `sim_main.cpp` 等）の仕様変更時は、必ず本マニフェストと `scripts/tests/` を同時に更新する。

### 1.3 リスクと対策 (Risks and Mitigations)
- **生成物への直接編集による消失**: 変更は必ず `config.gtr` / `config.dts` または `scripts/vfpga/` テンプレートに対して行う。
- **プラグイン固有識別子の混入**: 変更時は `./scripts/verify_plugin_isolation.sh` でコア隔離を検証する。

---

## Part 2: マニフェスト本体 (Content)

## 1. 存在意義 (Core Value)
`scripts/` 配下のツール（主に `gen_vfpga.py`）は、抽象的なボード定義（DTS）を、具体的かつ動作可能な「ハードウェア・ソフトウェアの架け橋」へと変換する **唯一の情報源（Single Source of Truth）** である。

## 2. 設計原則 (Design Principles)

### 2.1 GTR/DTS-Centricity (GTR/DTS 中心設計)
- 全ての生成物は `config.gtr`（またはフォールバックとしての `config.dts`）から一意に定まらなければならない。
- 生成されたソースコード（RTL, C, C++）に対する手動の修正は禁止であり、必要な変更は常に GTR/DTS または生成エンジン（Python）に対して行う。

### 2.2 Strict Decoupling (厳格な疎結合)
- **解析と生成の分離**: `DTSParser` によるパース結果は、`BoardModel` として完全に抽象化され、出力言語の構文から独立している。
- **言語ジェネレータの独立**: `BaseGenerator` を継承した各言語ジェネレータ（Config, Shim, RTL, Simulator）は、互いに依存せず独立して実装される。
- **シナリオ非依存**: ジェネレータは特定のテストシナリオ（例: `pattern_engine` 等のカスタム回路）に依存するコードを含まない。特定の回路が必要な場合は、生成された「汎用スケルトン」をシナリオ側でオーバライドする運用を徹底する。

### 2.3 Universal Hardware Interface (118ピン標準化)
- RTL トップの入出力ポートは、SoC 規模の設計に対応可能な **118ピン標準インターフェース** (`l_pins_i`, `l_pins_o`, `l_pins_t` [117:0]) を採用する。これにより、デバイス数やチャネル数に関わらず一貫した外部接続性を提供する。

### 2.4 Causality & Synchronization (因果律と同期)
- シミュレータエンジンは、ハードウェアのバスプロトコルと因果律（Causality）を尊重する。
- ソフトウェアの書き込みとハードウェアの更新は「ステートフル同期」として調停され、レースコンディションを許容しない。

## 3. アーキテクチャ階層 (Architectural Layers)

### 3.1 Parser Layer (`DTSParser`)
DTS ファイルを読み込み、意味論的な検証を行った上で `BoardModel` オブジェクトを構築する。
- **再帰的 `#include` / `/include/` プリプロセス機能**: C プリプロセッサと同等の `#include "..."` および `#include <...>` ディレクティブに加え、Linux Device Tree 標準の `/include/ "..."` 構文を再帰的に解析し、`config.gtr` からの `config.dts` インクルードやメーカー提供の `.dtsi` 定義等を自動的にインライン展開する。
- **DTS 構文事前検証 (`validate_syntax_precheck`)**: プロパティ定義末尾のセミコロン欠落や閉じ括弧の不整合を行番号・スニペット付きで事前検知。インラインコメント（`// ...`）を安全にトリムして誤検知を防ぎ、分かりやすい `DTSParserError` を出力する。
- **`&label` ノードオーバーライド自動マージ**: `&i2c1 { ... }` のようなアンカー参照・オーバーライド構文を検知し、ルートノード (`/`) 内の該当ターゲットバスノードの中へ自動的に挿入・結合（マージ）する。
- **ノード参照アンカーとデバイス名解決・重複自動解消**: `&label` 参照結合用アンカーとしてノードラベル（`vfpga_0:`, `pl_spi_ctrl:` 等）を認識しつつ、同名ノードが複数存在するシナリオ（例: `serial@...`）においてもユニークインデックス（`serial`, `serial_1`, `serial_2`）を自動付与して上書き・衝突を防止する。
- **方向レジスタ分類の精密化**: レジスタの `direction_mode` 自動識別時、データレジスタ (`PDIR`/`PDOR`) を方向設定から除外し、方向制御専用レジスタ (`PDDR`, `GDIR`, `TRI`, `DIR` 等) のみを正確に判定する。
- **マルチプロトコル解析**: 標準の UIO/GPIO デバイスに加え、VirtIO vring ノード、仮想 IPI コントローラ、PPA ペリフェラル互換性タグの解析をサポートする。

### 3.2 Logic Layer (`BoardModel`, `Device`, `Register`)
DTS の論理構造を抽象化したデータモデル。
- **Device**: アドレス空間、チャネル構成（GPIO デュアルチャネル等）、レジスタセットを保持。
- **Register**: オフセット、ビット幅、方向属性に加え、SHM 内でのバイトオフセット計算ロジックを内包する。

### 3.3 Generation Layer (`GeneratorOrchestrator`, `BaseGenerator`)
`GeneratorOrchestrator` が `BoardModel` を各 `BaseGenerator` 実装へと配布し、一貫性のあるファイルセットを出力する。
- **SystemConfigGenerator**: F-BBシステム構成ヘッダー (`vfpga_system_config.h`) を生成
- **DeviceConfigGenerator**: シナリオ固有のデバイス定義ヘッダー (`vfpga_device_config.h`) を生成。`FBB_DEV_PATH_<NAME>` に加え、互換マクロ `FBB_DEV_PATH_<NAME>_0` を自動出力して既存ファームウェアとの後方互換性を保証する。
- **ShimGenerator**: Shimライブラリ (`libfpgashim.c`) を生成。通常の UIO/GPIO/UART/I2C/SPI のラップ（C/C++・Rust・Python から言語非依存で `/dev/uio*` を透過マップする `mmap` / `mmap64` / `munmap` フック、`eventfd` 直接返却による `poll`/`select`/`epoll`・`O_NONBLOCK` 対応、`/sys/class/uio/*` sysfs リダイレクト、`/dev/gpiochip*` v1/v2 同期 `ioctl`、および `I2C_SLAVE`・半二重 SPI の `read`/`write` 透過中継を含む）、**`u-dma-buf` エミュレーション**（`/dev/udmabuf*`, `/sys/class/u-dma-buf/*/sync_for_*`, キャッシュ同期違反検知）、**仮想 `evdev` タッチ入力**（`/dev/input/event*`, `/tmp/fbb_evdev_*`）、**最小 `ALSA` PCM 再生**（`/dev/snd/pcmC*D*p`, ドリフト低減アキュムレータ `frac_rem`, `alsa_drain_fifo`, `alsa_write_fifo_frames`, `.stats` 出力）、非対称マルチコア（AMP）開発用の **VirtIO/RPMsg 仮想デバイススタック**、および `xorshift128+` / SplitMix64 による**決定論的カオス障害注入エンジン**（I2C, SPI, UIO, CAN, CDMA, AXI Stall (`axi_stall`) への確率的障害・遅延注入と無効時ゼロオーバーヘッド動作）を自動生成する。
- **RTLGenerator**: Verilog トップモジュール (`vfpga_top.v`) を生成
- **SimulatorGenerator**: Verilator 用 C++ ラッパー (`sim_main.cpp`) を生成。共有メモリとRTLレジスタ間の同期（`: WO` 属性レジスタへの書込み検知・RTL 反映直後の自動ストローブクリアを含む）および DMA デバイスノード向け Simple モード自動 `memmove` 転送（`BTT` 書込みトリガー＋境界検証＋UIO 完了 IRQ 通知、および AXI4-Stream トレイト `has_s_axis_*` / `has_m_axis_*` による PG021 Simple-Mode RTL ブリッジ対応）を行うとともに、仮想IPI（`TRIG`）レジスタへの書き込み検知時にAコアへシグナル（`SIGUSR2`）を自動中継。また `has_mcore_irq_out<T>` SFINAE トレイトを介して RTL 側の `mcore_irq_out` 立ち上がりエッジを検知し、起動中の M コアプロセス（`remoteproc0/pid`）へ実機透過のハードウェア割り込みシグナル（`SIGUSR1`）をリレーする。さらに 118 ピン標準インターフェース（`l_pins_i` [117:0]）向けに C++17 SFINAE トレイト `has_l_pins_i<T>` を介した型安全な 4 ワード一括代入を生成し、AXI Master ポート（`m_axi_*`）を検知した場合、`AxiStallEngine` と C++17 SFINAE トレイト（`sim_traits.h`）を連携させ、サイクル精度でのバス競合・ランダムストール注入（Chaos Engine）をゼロオーバーヘッド・バイパス付きで自動生成する。加えて、Plant-in-the-Loop 標準ポート（`plant_pwm_o`, `plant_out_bus`, `plant_in_bus`）を SFINAE トレイトで検知した場合、汎用 UNIX ドメインソケット（`/tmp/fbb_plant_io.sock`）経由の同期を行う `FbbPlantBridge`（ADR #018）および、ステップ直後の即時 RTL→SHM フラッシュ・`FBB_PLANT_START_GATE`（`auto|write|off`）・汎用 `: WO` コミットストローブ同期（`fbb,plant-sync-reg` / `FBB_PLANT_SYNC_MODE=commit`、ADR #019）を自動生成する。
- **ManifestGenerator**: Webダッシュボード用メタデータ (`board_manifest.json`) を生成
- **RustPACGenerator**: Embedded Rust 検証シナリオ向けに、DTS/GTR 定義と同期した安全なアクセスライブラリ（`fbb_pac.rs`）を生成（`scripts/vfpga/generator_rtl.py` 内）
- **GdbExtensionGenerator**: GDB / LLDB 用 Python デバッガ拡張スクリプト (`fbb_gdb.py` および `.gdbinit`) を生成。DTS 由来のレジスタ名、オフセット、アクセス属性、仮想デバイス情報、`FBB_SHM_BASE_ADDR` 基準のマルチデバイス SHM オフセット計算を埋め込み、デバッグコンソールから直感的なレジスタ監視・書き込み・ライブ `fd_contexts` 検査（`fbb-regs`, `fbb-write`, `fbb-fds`, `fbb-info`）を可能にする。

### 3.4 HDL 静的解析・仕様抽出層 (`v2gtr` / `fbb import`)
外部の既存 Verilog HDL ソースコードや IP コアから、F-BB 標準の `config.dts` および `config.gtr` を自動生成するリバースエンジニアリングパイプライン。
- **VerilogImporter (`scripts/vfpga/importer_verilog.py`)**: Verilog ソースを静的構文解析し、`case (addr)` や `if (addr == ...)` によるアドレスデコード、`assign r_data = ... ? ... : ...` による三項演算子読出しマルチプレクサ、パラメータ定数、およびインラインコメント注記からレジスタ名・オフセット・アクセス属性（RW/RO/WO）を抽出して `Device` / `Register` 抽象モデルを構築する。
- **GtrEmitter (`scripts/vfpga/emitter_gtr.py`)**: 抽出されたモデルから Linux upstream カーネル完全準拠の純粋な `config.dts` と、ノード参照結合（`&node { registers = ...; };`）形式の仮想ハードウェア定義 `config.gtr` を対として出力する。

### 3.5 支援・検証・ローカル AI 連携スクリプト群
- **`scripts/v2gtr.py`**: HDL 静的解析・GTR 抽出パイプラインの CLI エントリポイント（`fbb import` と連携）。
- **`scripts/fbb_ollama.py`**: Ollama 純正 `/api/chat`（既定 `think: false`）を用いた Context Offloading 用 CLI（コミットメッセージ生成・ログ要約・ファイル翻訳）。
- **`scripts/ollama_chat_mcp.mjs`**: Antigravity IDE 連携向けのゼロ依存 stdio MCP サーバー（純正 `/api/chat` 統一）。
- **`scripts/verify_plugin_isolation.sh`**: F-BB コア 19 パスに対するプラグイン固有具象名の混入検査リンター。
- **`scripts/fbb_completion.bash`**: `bin/fbb` の全サブコマンドおよび主要オプション向けの Bash 補完定義。
- **`scripts/uart_bridge.py`**: 仮想 PTY とローカル TCP ソケットを中継するスタンドアロンブリッジ（通常運用は `vlogic_controller.py` へ統合済み）。
- **`scripts/tests/`**: `test_dts_parser.py`, `test_v2gtr.py`, `test_axi_chaos.py`, `test_plant_bridge.py`, `test_fbb_ollama.py`, `test_gdb_generator.py`, `test_alsa.py`, `test_evdev.py`, `test_udmabuf.py` の全 9 ファイルによる単体テストスイート。

## 4. クラス構造概略 (Class Diagram)

```mermaid
classDiagram
    class DTSParser {
        +validate_syntax_precheck(content, file_path)
        +preprocess_includes(content, base_dir) String
        +find_matching_braces(text, start_pos) Tuple
        +parse(dts_path) BoardModel
    }
    class BoardModel {
        +devices List~Device~
        +get_uio_device() Device
        +get_uio_devices() List~Device~
        +get_udmabuf_devices() List~Device~
        +get_evdev_devices() List~Device~
        +get_alsa_devices() List~Device~
        +get_uart_devices() List~Device~
    }
    class Device {
        +name String
        +path String
        +type String
        +registers List~Register~
    }
    class Register {
        +name String
        +offset String
        +direction String
    }
    class GeneratorOrchestrator {
        +model BoardModel
        +generators Map~String, BaseGenerator~
        +generate_all()
    }
    class BaseGenerator {
        <<interface>>
        +generate(model) String
    }
    class SystemConfigGenerator {
        +generate(model) String
    }
    class DeviceConfigGenerator {
        +generate(model) String
    }
    class ShimGenerator {
        +generate(model) String
    }
    class RTLGenerator {
        +generate(model) String
    }
    class SimulatorGenerator {
        +generate(model) String
    }
    class ManifestGenerator {
        +generate(model) String
    }
    class RustPACGenerator {
        +generate(model) String
    }
    class GdbExtensionGenerator {
        +generate(model) String
    }

    DTSParser ..> BoardModel : creates
    BoardModel "1" *-- "*" Device
    Device "1" *-- "*" Register
    GeneratorOrchestrator "1" o-- "1" BoardModel
    GeneratorOrchestrator "1" o-- "*" BaseGenerator
    BaseGenerator <|-- SystemConfigGenerator
    BaseGenerator <|-- DeviceConfigGenerator
    BaseGenerator <|-- ShimGenerator
    BaseGenerator <|-- RTLGenerator
    BaseGenerator <|-- SimulatorGenerator
    BaseGenerator <|-- ManifestGenerator
    BaseGenerator <|-- RustPACGenerator
    BaseGenerator <|-- GdbExtensionGenerator
```

## 5. 開発・修正プロトコル (Protocols)

### 5.1 変更の連鎖 (Chain of Change)
1. **仕様変更**: 最初にルート `ARCHITECTURE_MANIFEST.md` または本マニフェストを更新し、設計を明確にする。
2. **モデル更新**: 変更がデータ構造に関わる場合、`BoardModel` 階層を修正する。
3. **ユニットテストの更新・実行**:
    - 変更内容をカバーするテストケースを `scripts/tests/` 配下のユニットテスト（`test_axi_chaos.py`, `test_v2gtr.py`, `test_dts_parser.py` 等）に追加する。
    - **義務**: `python3 -m unittest discover -s scripts/tests -v` を実行し、全てのテストがパスすることを確認しなければならない。
4. **ロジック更新**: 対象の `Generator` クラスを修正する。
5. **統合検証**: `fbb test`（または `tests/run_tests.sh`）を実行し、全テストシナリオの通過を確認する。

### 5.2 品質保証の義務 (Quality Assurance)
- **テスト駆動の維持**: `gen_vfpga.py` への機能追加やバグ修正を行う際は、必ずそれに対応するユニットテストをセットで提供しなければならない。
- **警告ゼロの維持**: 生成されるコードだけでなく、エンジン自体の実行時警告もゼロに保たなければならない。

### 5.3 テンプレートの品質
- 生成物は常に「人間が書いたように読みやすいコード品質（高い可読性）」を維持しなければならない。
- エンジンのデバッグログや一時的なコメントを生成コード内に残してはならない。

## 6. AI との協調に関する指針 (AI Collaboration Policy)
- スクリプト改修前に必ず本マニフェストとルート `ARCHITECTURE_MANIFEST.md` を照合し、DTS/GTR 単一情報源原則およびプラグイン完全隔離原則（`verify_plugin_isolation.sh`）を遵守すること。
- 手書きスクリプトには `@intent:responsibility` ヘッダーを付与すること。

## 7. 既知の未解決課題と保留事項 (Known Open Issues & Deferred Decisions)
- `libfpgashim.c.template` の RPMsg `ioctl` 処理は `RPMSG_CREATE_EPT_IOCTL`（`argp` 検証）および `RPMSG_DESTROY_EPT_IOCTL`（破棄連携）の最小契約まで対応済み。複数動的エンドポイントの同時多重管理は将来課題とする。
