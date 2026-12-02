# Scenario 17: Rust Embassy 非同期ランタイム - 詳細設計 & アーキテクチャ解説

本ドキュメントは、非同期駆動型組み込み Rust フレームワーク **Embassy**、`embassy-executor`（[m_core/Cargo.toml](m_core/Cargo.toml#L7) の `features = ["platform-std", "executor-thread"]` によるホスト POSIX バックエンド）、および非同期コルーチンによるタスクスケジューリングの詳細仕様書です。

---

## 1. Embassy 非同期パイプラインアーキテクチャ

```mermaid
graph TD
    subgraph "A-Core (Linux / C)"
        App["a_core/main.c (Request Client)"]
    end

    subgraph "Shared Memory Registers"
        VFPGA["Virtual MMIO Registers (SHM @ 0x40000000)"]
    end

    subgraph "M-Core (Rust Embassy)"
        Executor["Embassy Executor (platform-std / executor-thread)"]
        TaskCmd["#[embassy_executor::task]\nasync fn command_processor_task()"]
        Delay["host_bsp::DelayMs (Future)\nTimer Target & IRQ Polling"]
    end

    App -->|"Write DATA_IN (12345) & CMD (0xA1)"| VFPGA
    VFPGA -->|"Read CMD & DATA_IN"| TaskCmd
    Executor -->|"spawner.spawn()"| TaskCmd
    TaskCmd -->|".await"| Delay
    Delay -->|"Write TIMER_TARGET / Poll TIMER_IRQ"| VFPGA
    TaskCmd -->|"Write DATA_OUT (data * 3) & STATUS (0x01)"| VFPGA
```

---

## 2. Embassy の特徴と利点

- **スタックレス非同期コルーチン**: 各タスクに巨大なコールスタックを割り当てる必要がなく、RAM が極端に少ないマイコンでも複数の並行タスクを省メモリで動作可能。
- **待機処理とホストエミュレーション実装**: 実機マイコン上では、すべてのタスクが待機中になると自動的に CPU が省電力スリープ（`wfi` 等）へ移行します。本シナリオのホスト PC 向け実装（[m_core/src/host_bsp.rs](m_core/src/host_bsp.rs#L23-L38)）では、F-BB RTL タイマーの完了フラグ `vfpga.timer_irq` をポーリングするため、`DelayMs::poll` 内で `cx.waker().wake_by_ref()` を呼び出しつつ `std::thread::sleep(std::time::Duration::from_micros(100))` によってホスト CPU の 100% 占有を抑制しています。
