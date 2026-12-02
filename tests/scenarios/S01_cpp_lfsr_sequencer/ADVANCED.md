# Scenario S01: C++ LFSR シーケンサー - 詳細設計 & アーキテクチャ解説

本ドキュメントは、C++ オブジェクト指向 HAL 設計、カスタム Verilog LFSR (線形帰還シフトレジスタ) パターンエンジン、およびシステム統合ショーケースの詳細仕様書です。

---

## 1. システム統合アーキテクチャ

```mermaid
graph TD
    subgraph "Application Layer (C++)"
        App["main.cpp (Interactive Shell)"]
        RegClass["Register Model Hierarchy (OOA/OOD)"]
    end

    subgraph "Interception Layer"
        Shim["libfpgashim.so (C-Shim)"]
    end

    subgraph Hardware ["Hardware Layer (RTL / Shared Memory)"]
        subgraph "Standard IP"
            UART["UART Lite (/dev/ttyUL0)"]
            GPIO["AXI GPIO (0x41200000)"]
        end
        subgraph "Custom Verilog IP"
            Engine["pattern_engine.v"]
            LFSR["LFSR PRNG Core (Fibonacci LFSR)"]
        end
    end

    subgraph "Observation Layer"
        Dash["Web Dashboard (Port 8080)"]
        Wave["GTKWave (vfpga.vcd)"]
    end

    App --> RegClass
    RegClass -->|"MMIO"| Shim
    Shim --> Hardware
    Hardware <--> Dash
    Hardware <--> Wave
```

---

## 2. C++ ファームウェアクラス設計

- **`MemoryMappedDevice`**: 物理 MMIO アクセスを抽象化した基底クラス（[`main.cpp`](main.cpp#L23-L28)）。
- **`UioDevice`**: `/dev/uioX` の `open` / `mmap` / `munmap` / `close` を RAII パターンで管理するカプセル化クラス（[`main.cpp`](main.cpp#L33-L59)）。
- **`GpioPeripheral`**: AXI GPIO（`DATA` / `TRI`）を制御する周辺回路ドライバクラス（[`main.cpp`](main.cpp#L64-L75)）。
- **`LfsrEngine`**: パターン生成の実行制御（`CTRL`）・更新速度（`SPEED`）・状態取得（`STATUS`）を担当する高水準ドライバクラス（[`main.cpp`](main.cpp#L80-L104)）。
- **`SystemShell`**: UART（[`FBB_DEV_PATH_VFPGA_UART`](vfpga_device_config.h#L6-L11) = `/dev/ttyUL0`）を標準入出力へリダイレクトし、`help`、`mode [seq|bin|lfsr|off]`、`speed [1-10]`、`status`、`exit` のテキスト CLI コマンドを処理する対話シェル（[`main.cpp`](main.cpp#L109-L160)）。

---

## 3. Fibonacci LFSR 回路の数学的仕様とレジスタマップ

### 3.1 Fibonacci LFSR の構成と生成多項式

[`pattern_engine.v`](pattern_engine.v#L39-L47) に実装されている擬似乱数生成コアは、帰還タップの XOR をシフトレジスタの最下位ビット（LSB）へ戻す **16-bit Fibonacci LFSR（外部 XOR 型）** です。

- **原始多項式（Primitive Polynomial）**:
  $$P(x) = x^{16} + x^{14} + x^{13} + x^{11} + 1$$
- **初期シード値**:
  リセット時（`!rst_n`）に **`16'hACE1`** へ固定初期化されます（[`pattern_engine.v`](pattern_engine.v#L43)）。ソフトウェアからシード値を書き換えるレジスタは存在しません。
- **状態遷移（Verilog 実装）**:
  `tick && mode == 2'd2` のタイミングで、bit 15, 13, 12, 10 の XOR を LSB に帰還して左シフトします（[`pattern_engine.v`](pattern_engine.v#L45)）：
  ```verilog
  lfsr_reg <= {lfsr_reg[14:0], lfsr_reg[15] ^ lfsr_reg[13] ^ lfsr_reg[12] ^ lfsr_reg[10]};
  ```
- **周期**: 非ゼロ初期シード（`16'hACE1`）から最大周期 $2^{16} - 1 = 65{,}535$ ステップの M 系列（Maximum Length Sequence）を生成します。

### 3.2 動作モードと出力マルチプレクサ

`CTRL[2:1]` により以下の 4 つのモードが選択されます（[`pattern_engine.v`](pattern_engine.v#L67-L75)）：

| `CTRL[2:1]` | CLI コマンド引数 | 動作仕様 | `STATUS` 出力 |
| :---: | :---: | :--- | :--- |
| `2'd0` (`SEQUENTIAL`) | `seq` | 8-bit 巡回シフト（初期値 `8'h01` を左回転） | `{24'h0, seq_reg}` |
| `2'd1` (`BINARY`) | `bin` | 8-bit バイナリカウンタ（`+1` インクリメント） | `{24'h0, bin_counter}` |
| `2'd2` (`LFSR`) | `lfsr` | 16-bit Fibonacci LFSR（初期シード `16'hACE1`） | `{16'h0, lfsr_reg}` |
| `2'd3` (`OFF`) | `off` | パターン出力停止 | `32'h0` |

### 3.3 MMIO レジスタマップ

[`config.dts`](config.dts)、[`config.gtr`](config.gtr)、および [`vfpga_top.v`](vfpga_top.v#L42-L64) で定義されているレジスタ配置は以下のとおりです：

| デバイス (UIO / ベースアドレス) | オフセット | レジスタ名 | 属性 | 仕様 |
| :--- | :---: | :--- | :---: | :--- |
| `vfpga_gpio` (`/dev/uio0`, `0x41200000`) | `0x00` | **`DATA`** | RW | 書き込みは `DATA` 保持。読み出しは `CTRL[0]==1` 時に `engine_out`、それ以外は `DATA` |
| `vfpga_gpio` (`/dev/uio0`, `0x41200000`) | `0x04` | **`TRI`** | RW | GPIO 方向マスク（`0` = 出力、`1` = 入力） |
| `vfpga_custom` (`/dev/uio1`, `0x42000000`) | `0x00` | **`CTRL`** | RW | `bit[0]`: `RUN`、`bit[2:1]`: `MODE` |
| `vfpga_custom` (`/dev/uio1`, `0x42000000`) | `0x04` | **`SPEED`** | RW | ティック間隔（`LfsrEngine::set_speed()` は `(11 - speed_val) * 1000` を設定） |
| `vfpga_custom` (`/dev/uio1`, `0x42000000`) | `0x08` | **`STATUS`** | RO | 現在のパターンエンジン出力値（`engine_out`） |
