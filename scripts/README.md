# /scripts - FPGA-BoardlessBench (F-BB) 自動生成・支援スクリプト群（オートメーション層）

このディレクトリには、Device Tree (DTS) からシミュレーション環境を自動構築するためのコア・スクリプトが収められています。

## 1. gen_vfpga.py (The Generator)

FPGA-BoardlessBench (F-BB) の中心的なエンジンです。**DTSファイルを唯一の情報源 (Single Source of Truth)** とし、ハードウェア・ソフトウェアの境界（Shim層、RTL、シミュレータ）を自動生成します。

### 特徴
- **モジュール設計**: パーサー、データモデル、言語別ジェネレータが分離されており、容易に拡張可能です。
- **シナリオ非依存**: 特定のテスト回路（`pattern_engine` 等）に依存しない汎用スケルトンを生成し、回路実装とジェネレータの責務を完全に分離しています。
- **118ピン標準インターフェース**: RTL トップの IO を 118 ピン (`l_pins_i/o/t`) に標準化。SoC 規模の複雑なデザインまで透過的にサポートします。
- **ステートフル同期**: ソフトウェアと RTL 間のレジスタ通信において、不整合（レースコンディション）を発生させない高度な同期プロトコルを実装しています。
- **環境適応性**: `/tmp` ベースの共有メモリ通信を採用しており、Docker/DevContainer などの隔離された名前空間内でも安定して動作します。

### 生成されるファイルと役割
- **`src/include/vfpga_system_config.h`**: 共有メモリサイズ、レジスタ数、ソケットパスなどを含む、F-BBシステムシミュレーション用のCヘッダー。
- **`vfpga_device_config.h`**: シナリオ固有の論理デバイスパス定義（`main.c` 等のファームウェアがインクルード）を含むCヘッダー。
- **`src/shim/libfpgashim.c`**: UIO（`eventfd` 直接 FD 返却による `poll`/`select`/`epoll`・`O_NONBLOCK`・mask/unmask 対応を含む）, I2C, UART, `/dev/mem`, **`u-dma-buf`**（`/dev/udmabuf*`, `/sys/class/u-dma-buf/*/sync_for_*`, キャッシュ同期違反検証）, **仮想 `evdev`**（`/dev/input/event*` タッチ入力）, **最小 `ALSA` PCM 再生**（`/dev/snd/pcmC*D*p`, ドリフト低減アキュムレータ `frac_rem`, `alsa_drain_fifo`, `alsa_write_fifo_frames`）等のアクセスをフックし、シミュレータへリダイレクトする Shim ライブラリ。`/sys/class/uio/...`、仮想 `remoteproc` の API 制御パス (`/sys/class/remoteproc/...`)、およびファームウェア配置パス (`/lib/firmware/...`) の `/tmp/fbb` へのリダイレクトも自動生成されます。
- **`src/rtl/vfpga_top.v`**: DTSの定義に基づいた **118ピン標準インターフェース** を備えた Verilog のトップモジュール・スケルトン。
- **`src/sim/sim_main.cpp`**: Verilator 用の C++ ラッパー。共有メモリと RTL 信号の同期を司るブリッジエンジン。
- **`dashboard/data/board_manifest.json`**: ダッシュボードがデバイス構成やレジスタ一覧、およびHDMIプレビュー用出力パス（`hdmi_output_path`）を把握するためのメタデータファイル。

### 内部構造
詳細なクラス構造や設計原則については、[ARCHITECTURE_MANIFEST.md](./ARCHITECTURE_MANIFEST.md) もあわせて参照してください。

自動生成エンジンは、保守性と可読性を向上させるため、`vfpga/` Python パッケージとしてモジュール分割されています。

```text
scripts/
  ├── gen_vfpga.py                    # メイン CLI エントリポイント & Facade
  ├── v2gtr.py                        # HDL から config.dts / config.gtr を抽出する CLI エントリ
  ├── fbb_ollama.py                   # Ollama 純正 /api/chat による Context Offloading CLI
  ├── ollama_chat_mcp.mjs             # Antigravity IDE 連携用 stdio MCP サーバー (/api/chat)
  ├── fbb_completion.bash             # fbb CLI 用 Bash 補完スクリプト
  ├── verify_plugin_isolation.sh      # F-BB コアへのプラグイン固有識別子混入検査スクリプト
  ├── test_gen_vfpga.py               # ジェネレータ層ユニットテスト
  ├── tests/                          # Python パーサー / インポーター / カオス / PlantBridge / Ollama / GDB / ALSA / evdev / u-dma-buf テスト群
  └── vfpga/                          # コア・ロジック・パッケージ
        ├── __init__.py               # パッケージ初期化ファイル
        ├── models.py                 # データモデルの定義 (Device, Register, BoardModel 等)
        ├── parser.py                 # DTS/GTR Parser (DTS/GTRファイルから BoardModel を構築)
        ├── importer_verilog.py       # Verilog HDL 静的解析によるレジスタ抽出器
        ├── emitter_gtr.py            # config.dts / config.gtr ペア出力器
        ├── orchestrator.py           # 生成ファイル一式の統括オーケストレータ
        ├── generator_base.py         # ジェネレータの基底クラス (BaseGenerator, SystemConfigGenerator, DeviceConfigGenerator)
        ├── generator_rtl.py          # RTL関連コードのジェネレータ群 (RTL, Sim, Manifest, RustPAC)
        ├── generator_shim.py         # C Shimコードのジェネレータ (ShimGenerator)
        ├── generator_gdb.py          # GDB 拡張スクリプト (fbb_gdb.py / .gdbinit) 生成器
        └── templates/                # コード生成用の各種テンプレート
              └── libfpgashim.c.template # C Shim 用の C 言語テンプレート本体
```

#### 各モジュールの詳細説明
* **`gen_vfpga.py`**: F-BB のテストランナー（`scenario_runner.sh` 等）から呼び出される CLI の共通インターフェースです。内部ロジックは `vfpga/` パッケージに処理を委譲していますが、Facade（窓口）パターンを採用し、`vfpga/` の主要クラス群（`models`, `parser`, `generator_base`, `generator_shim`, `RTLGenerator`/`SimulatorGenerator`/`ManifestGenerator`/`RustPACGenerator`, `GeneratorOrchestrator`）を再公開することで、単体テストスクリプト（`test_gen_vfpga.py`）等の外部モジュールに対する後方互換性を保証しています（※`GdbExtensionGenerator` や外部ペリフェラル `SPISlave` 等は対象外）。
* **`vfpga/models.py`**: パースされたハードウェア構成をメモリ上で管理するためのデータ構造（抽象構文ツリー）です。
  * **`Device`**: 各デバイスノード（uio, i2c, uart 等）の属性情報（ベースアドレス、サイズ、レジスタ群など）を保持。
  * **`Register`**: メモリマップドレジスタの名前、オフセット、方向、論理名などを定義。
  * **`I2CSlave`**: I2Cバス上にネスト定義されたスレーブデバイス（EEPROM等）のエミュレーション属性を保持。
  * **`SPISlave`**: SPIバス上にネスト定義されたスレーブデバイス（Flash/ADC等）のエミュレーション属性を保持。
  * **`BoardModel`**: ボード全体のデバイスリストとメタデータを包括する最上位モデル。
* **`vfpga/parser.py`**: DTS ファイルを読み込んで構文解析を行い、`BoardModel` を動的に構築する解析器です。ルートノードのパース、ネストされた子ノード（I2Cスレーブ）の再帰的パース、プロパティのマスク処理（親プロパティの上書き防止）などのパーサー論理がここに集中しています。また、構文事前検証（`validate_syntax_precheck`）により、C言語スタイルコメント（`// ...`）を安全に除去した上でプロパティ末尾のセミコロン欠落や波括弧の不整合を行番号・スニペット付きで事前検出し、開発者に親切な `DTSParserError` を出力します。
* **`vfpga/generator_base.py`**: すべてのコード生成クラスの基底となる `BaseGenerator` と、共有メモリの最適サイズ計算および構成ヘッダー（`vfpga_system_config.h`）の生成を担当する `SystemConfigGenerator`、およびデバイスパス定義ヘッダー（`vfpga_device_config.h`）の生成を担当する `DeviceConfigGenerator` が定義されています。
* **`vfpga/generator_rtl.py`**: ハードウェア設計・検証に密接に関連するコード生成器群です。
  * **`RTLGenerator`**: DTSからレジスタ読み書きロジック（`case`文など）を備えた Verilog の最上位スケルトン（`vfpga_top.v`）を生成します。
  * **`SimulatorGenerator`**: Verilator モデルを実行し、共有メモリとRTLレジスタ間で双方向同期を行うC++シミュレータメインコード（`sim_main.cpp`）を生成します。118 ピン標準インターフェースに対しては C++17 SFINAE トレイト `has_l_pins_i<T>` を介して型安全な 4 ワード一括代入コードを出力し、さらに `: WO` ストローブ自動クリア、Simple-mode CDMA 転送、`has_mcore_irq_out<T>` による Mコア割り込み通知、`AxiStallEngine` バス遅延注入、および `FbbPlantBridge`（`/tmp/fbb_plant_io.sock`、Start-Gate・`commit` ロックステップ同期含む）を SFINAE ポート検出により自動結合します。
  * **`ManifestGenerator`**: ダッシュボード UI が動的にデバイス構成やレジスタ情報をリロードして描画するために必要な JSON マニフェスト（`board_manifest.json`）を生成します（GPIO の `ngpios` / `xlnx,gpio-width` による `pin_count` / `channel_pins` 出力を含む、最大 118 本対応）。
  * **`RustPACGenerator`**: Embedded Rust で検証を行うシナリオ向けに、DTS定義と同期した安全なアクセスライブラリ（`fbb_pac.rs`）を自動生成します。
* **`vfpga/generator_shim.py` & `templates/libfpgashim.c.template`**: Aコアアプリケーション（ファームウェア）のシステムコール（`open`, `mmap`, `mmap64`, `ioctl` 等、`/dev/gpiochip*` v1/v2 `ioctl`・`I2C_SLAVE`・半二重 SPI `read`/`write`・`u-dma-buf` キャッシュ同期検証・仮想 `evdev` タッチ入力・最小 `ALSA` PCM 再生（`frac_rem`, `alsa_drain_fifo`, `alsa_write_fifo_frames`）含む）をインターセプトし、仮想的なデバイスファイルへのアクセスを共有メモリや UNIX ソケットへ安全にルーティングする C Shim（`libfpgashim.c`）の生成を行います。C言語としての複雑なロジック記述は、`templates/libfpgashim.c.template` として外出しされているため、**C言語のシンタックスハイライト、コード補完、フォーマッタが有効な状態で安全に Shim の開発や拡張が行える**設計になっています。さらに、本テンプレートには **決定論的カオス・障害注入エンジン**（`FBB_CHAOS_MODE`, `FBB_CHAOS_SEED`, `FBB_CHAOS_RATE`, `FBB_CHAOS_TARGETS`）が組み込まれており、無効時は条件分岐1回のみの極小オーバーヘッドに抑えつつ、有効時は `xorshift128+`（SplitMix64 初期化）PRNG による決定論的シード再現性をもって I2C, SPI, UIO, CDMA, SocketCAN, AXI Stall（`axi_stall` レイテンシ遅延）へリアルタイムに障害（NACK、ビット反転、タイムアウト、パケット欠落、DecErr、遅延ジッター）を注入します。

### データフロー図
```mermaid
graph TD
    DTS[config.dts] -->|Parse| GEN[gen_vfpga.py]
    GEN -->|Generate| SysHeader[vfpga_system_config.h]
    GEN -->|Generate| DevHeader[vfpga_device_config.h]
    GEN -->|Generate| Shim[libfpgashim.c]
    GEN -->|Generate| RTL[vfpga_top.v]
    GEN -->|Generate| CPP[sim_main.cpp]
    GEN -->|Generate| Manifest[board_manifest.json]
    
    Manifest -.-> Dash[Web Dashboard]
    
    subgraph "Firmware Side"
        SysHeader
        DevHeader
        Shim
    end
    
    subgraph "Hardware Side"
        RTL
        CPP
    end
```

## 2. v2gtr.py / fbb import (Hardware Importer & Reverse Engineering)

Verilog HDL (`.v`) ソースコードを静的解析し、Linux Device Tree (`config.dts`) および仮想ハードウェア定義 (`config.gtr`) の 2 ファイルに分離して自動生成するツールです。

### 特徴
- **読み書き双方の照合によるアクセス権限自動判定**: 書込み回路（`w_en`, `w_data`）と読出し回路（`r_data`）の双方に現れるレジスタを `RW`、読出し側のみを `RO`、書込み側のみを `WO` と自動識別。
- **ベースアドレスとオフセットのクラスタリング**: 4KB 境界でアドレス空間を自動クラスタリングし、複数ペリフェラルが存在する場合も個別の Device ノードとして分離。
- **統合 CLI 連携**: `fbb import <file.v>` でワンコマンド実行可能（`v2gtr.py` スタンドアロン実行にも対応）。

### 使用方法
```bash
# レジスタ空間を解析しテーブル表示
fbb import tests/scenarios/01_standard_uio/vfpga_top.v

# 指定ディレクトリへ config.dts と config.gtr を一括生成
fbb import my_rtl.v -o tests/scenarios/my_scenario/

# 生成された DTS/GTR を標準出力へダンプ
fbb import my_rtl.v --stdout
```

## 3. ユニットテスト

生成エンジンおよびインポーターの信頼性を担保するため、Python コード自体のユニットテストを用意しています。

```bash
# ジェネレータ層のユニットテスト
python3 scripts/test_gen_vfpga.py

# DTS パーサー層のユニットテスト
python3 -m unittest scripts/tests/test_dts_parser.py

# Verilog インポーター・GTR エミッター層のユニットテスト
python3 -m unittest scripts/tests/test_v2gtr.py

# AXI バス競合・Plant-in-the-Loop ブリッジのユニットテスト
python3 -m unittest scripts/tests/test_axi_chaos.py
python3 -m unittest scripts/tests/test_plant_bridge.py

# Ollama /api/chat ヘルパー・GDB 拡張生成のユニットテスト
python3 -m unittest scripts/tests/test_fbb_ollama.py
python3 -m unittest scripts/tests/test_gdb_generator.py

# 仮想 ALSA / evdev / u-dma-buf のユニットテスト
python3 -m unittest scripts/tests/test_alsa.py
python3 -m unittest scripts/tests/test_evdev.py
python3 -m unittest scripts/tests/test_udmabuf.py
```

## 4. uart_bridge.py (The Bridge)

UART（シリアル通信）のエミュレーションを担当するスタンドアロン・スクリプトです。

- **役割**: Shim が作成した PTY (Pseudo Terminal) デバイスを監視し、その入出力を TCP ポート（標準: 2000）へブリッジします。
- **備考**: **現在、この機能は `vlogic_controller.py` の中に統合されており**、システム起動時に自動的に検出・ブリッジ処理が並行実行されます。また、直近最大 64KB のコンソールログをプロセス内メモリのリングバッファ（`history_buffer`）として保持するため、Web ダッシュボードの再読み込みやシナリオの再起動、後からのクライアント接続時にも過去の UART 出力が失われず即座にリプレイ・復元されます。そのため、本スクリプトを手動で起動する必要はありません（個別のデバッグ用途などのために残されています）。
- **意義**: これにより、ホストPCから Tera Term や telnet、ダッシュボードのシリアル端末を使って、仮想FPGA上のコンソールへリアルタイムにアクセス可能になります。
