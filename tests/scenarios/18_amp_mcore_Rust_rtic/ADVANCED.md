# Scenario 18: Rust RTIC ハードリアルタイム制御 - 詳細設計 & アーキテクチャ解説

本ドキュメントは、ハードリアルタイム並行処理フレームワーク **RTIC (Real-Time Interrupt-driven Concurrency)** の設計概念（Stack Resource Policy: SRP）と、本シナリオにおけるホスト Linux 上での仮想割り込みディスパッチ実装の詳細仕様書です。

> [!NOTE]
> 本シナリオではホスト Linux 環境上で RTIC 風の割り込み駆動モデルを再現するため、[m_core/Cargo.toml](m_core/Cargo.toml#L6-L7) には `rtic` クレートを含めず（`libc = "0.2"` のみに依存）、[m_core/src/host_bsp.rs](m_core/src/host_bsp.rs#L14-L29) にて `libc::signal(SIGUSR1, ...)` と `AtomicBool` の 5ms ポーリングを用いて [m_core/src/main.rs](m_core/src/main.rs#L12-L13) の `#[no_mangle] pub extern "C" fn on_sigusr1_interrupt()` を呼び出す構成としています。

---

## 1. RTIC モデル仮想割り込み駆動アーキテクチャ

```mermaid
graph TD
    subgraph "A-Core (Linux / C)"
        App["a_core/main.c\n(trigger_mcore_interrupt)"]
    end

    subgraph "Interrupt & Shared Memory Layer"
        VFPGA["Virtual Registers (SHM @ 0x40000000)"]
        Sig["POSIX SIGUSR1 (Virtual IRQ)\nkill(pid, SIGUSR1)"]
    end

    subgraph "M-Core (Rust: RTIC Model on Host Linux)"
        SigHandler["libc::signal(SIGUSR1, handle_sigusr1)\nINTERRUPT_PENDING.store(true)"]
        Dispatcher["host_bsp::idle_delay(5)\nAtomicBool 5ms Polling"]
        Task["#[no_mangle] pub extern \"C\" fn\non_sigusr1_interrupt()"]
    end

    App -->|"MMIO Write (DATA_IN=12345, CMD=0xA1)"| VFPGA
    App -->|"trigger_mcore_interrupt()"| Sig
    Sig --> SigHandler
    SigHandler -->|"AtomicBool"| Dispatcher
    Dispatcher -->|"Call Handler"| Task
    Task -->|"Write DATA_OUT (49380) & STATUS (0x01)"| VFPGA
```

- **Aコア側の割り込み送信 (`trigger_mcore_interrupt`)**: [a_core/main.c](a_core/main.c#L28-L42) の `trigger_mcore_interrupt()` は、`/tmp/fbb/sys/class/remoteproc/remoteproc0/pid` から Mコアプロセスの PID を読み取り、`kill(pid, SIGUSR1)` によって仮想 IPI（プロセッサ間割り込み）を送信します。
- **Mコア側のシグナル受信とディスパッチ**: [m_core/src/host_bsp.rs](m_core/src/host_bsp.rs#L9-L29) で登録された `handle_sigusr1` が非同期シグナル安全な `AtomicBool`（`INTERRUPT_PENDING`）を立て、アイドルループ内の `idle_delay(5)` が 5ms ごとにフラグを検証・クリアして `on_sigusr1_interrupt()` を実行します。

---

## 2. RTIC (SRP) によるデッドロックフリー保証

実機マイコン向けの RTIC は **Stack Resource Policy (SRP)** に基づいて共有リソースのアクセス優先度を制御するため、ミューテックス（Mutex）によるデッドロック（相互待ち）が数学的に発生しないことが保証されています。本シナリオでは、この割り込み駆動型の制御フローと Aコア/Mコア間のレジスタ同期プロトコルをホスト PC 上で軽量に検証できます。
