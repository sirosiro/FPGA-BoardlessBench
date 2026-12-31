# Scenario 16: Rust によるベアメタル M コア - 詳細設計 & アーキテクチャ解説

本ドキュメントは、Embedded Rust、DTS 駆動の PAC (Peripheral Access Crate)、リンク時多態（Link-time Polymorphism）、および `MAP_FIXED_NOREPLACE` によるホスト MMIO エミュレーションの詳細仕様書です。

---

## 1. Rust PAC & リンク時多態アーキテクチャ

```mermaid
graph TD
    subgraph "Firmware Core (100% Target Independent)"
        Core["mcore.rs (Pure Logic)"]
    end

    subgraph "PAC Layer"
        PAC["fbb_pac.rs (Peripheral Access Crate)"]
    end

    subgraph "BSP Layer (Link-time Selection)"
        HostBSP["host_bsp.rs (F-BB Simulation BSP)"]
        TargetBSP["target_bsp.rs (Cortex-M Hardware BSP)"]
    end

    Core --> PAC
    Core -->|"extern C (delay_ms, etc.)"| HostBSP
    Core -.->|"extern C"| TargetBSP
```

---

## 2. PAC による型安全なレジスタアクセス

```rust
let dp = fbb_pac::Peripherals::take().unwrap();
// 生ポインタではなく型安全な Register<T> でアクセス
dp.vfpga.cmd.write(0x1);
let status = dp.vfpga.status.read();
```
GTR/DTS（`config.gtr` / `config.dts`）から自動生成された `fbb_pac.rs` により、アドレスの直打ちやポインタ演算ミスをコンパイル時に完全に排除します。

---

## 3. `MAP_FIXED_NOREPLACE` によるホスト MMIO エミュレーション

`mcore.rs`（`no_std`）は `fbb_pac.rs` を通じて実機と同じ物理アドレス（例: `0x40000000`）へ直接アクセスします。ホスト Linux 上では `LD_PRELOAD=libfpgashim.so`（`FBB_MCORE=1`）のコンストラクタが `main` 実行前に `mmap(..., MAP_FIXED_NOREPLACE, ...)` を用いて共有メモリを当該仮想アドレスへ固定マッピングし、`host_bsp.rs` と組み合わせることで Rust 業務ロジック無修正のままセグメンテーション違反を回避します。

- 既存マッピングと衝突（`EEXIST`）した場合は上書きせず安全に失敗します。
- `MAP_FIXED_NOREPLACE` を無視して別アドレスを返す旧カーネル（`< 4.17`）の場合のみ、`MAP_FIXED` へフォールバックします。
