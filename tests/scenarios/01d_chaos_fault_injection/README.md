# Scenario 01d: Automated Chaos & Fault Injection Verification

## 概要 (Overview)
本シナリオは、F-BB の**決定論的カオス・障害注入エンジン（Deterministic Chaos Engine）** の動作検証シナリオです。
ハードウェアバス（I2C/SPI/UIO/CAN等）におけるパケットドロップ、I2C NACK、データビット反転といった実機特有の通信障害をシード値ベース（`xorshift128+` PRNG）で決定論的に再現し、ファームウェアのリトライ・耐障害性ロジックをテストします。

![FPGA-BoardlessBench (F-BB) Chaos & Fault Injection Dashboard](assets/dashboard.gif)

## 特徴
1. **決定論的再現性 (Deterministic Reproduction)**:
   同じ `--seed` を指定すれば、OS やライブラリバージョンに関わらず 100% 同一のタイミング・順序で障害が発生します。
2. **実質ゼロ・オーバーヘッド (Virtually Zero Overhead)**:
   通常実行（`--chaos` 未指定時）は分岐予測最適化（`__builtin_expect`）により条件分岐1回のみで処理を通過します。
3. **安全な障害注入 (Safe Injection)**:
   メモリポインタの破壊などによる OS/ホストクラッシュを起こさず、実機バス仕様に準拠したプロトコルレベルのエラー（I2C NACK / `ENXIO` 等）のみを注入します。

## 実行方法

### 1. 通常実行（カオス注入なし、100% 成功）
```bash
./run.sh
# または（プロジェクトルートから）
./fbb test 01d
# Web ダッシュボード対話モード（プロジェクトルートから）
./start_lab.sh tests/scenarios/01d_chaos_fault_injection/
```

### 2. カオスモード実行（ランダムシード）
```bash
./run.sh --chaos
```

### 3. カオスモード実行（特定シード指定による決定論的デバッグ）
```bash
./run.sh --chaos --seed=12345
```
