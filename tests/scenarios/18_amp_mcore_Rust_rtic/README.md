# 18_amp_mcore_Rust_rtic: 割り込みで瞬時に動く「Rust RTIC」

組み込みシステムにおいて、最も応答速度が求められるのは「割り込み（センサーの検知や異常信号）」が発生した瞬間です。

**RTIC（Real-Time Interrupt-driven Concurrency）** は、割り込み駆動に特化した組み込みRustフレームワークです。
タスク同士が資源を取り合ってフリーズする「デッドロック」をコンパイル時に完全に排除する驚異的な安全設計を持っています。

---

## このシナリオのゴール
**「Aコア（Linux）からの割り込み通知を受け取り、RTICの優先度タスクで即座に応答処理を行う」**

---

## 直感イメージ：CPUとFPGAのやり取り
Linuxからの仮想割り込み合図（`SIGUSR1`）が入ると、Mコア側の割り込みディスパッチ機構が待機フラグを検知してハンドラタスクを起動します。

```mermaid
flowchart LR
    subgraph A_Core ["Aコア (Linux: C言語)"]
        LinuxApp["REG_DATA_IN / REG_CMD 書込\ntrigger_mcore_interrupt() で SIGUSR1 送信"]
    end

    subgraph M_Core ["Mコア (Rust: RTICモデル実装)"]
        SigHandler["libc::signal(SIGUSR1)\nINTERRUPT_PENDING (AtomicBool) 設定"]
        Dispatcher["host_bsp::idle_delay(5)\n5ms ポーリングでディスパッチ"]
        Task["on_sigusr1_interrupt()\n計算 (data * 4) して結果を返信"]
    end

    LinuxApp -->|"SIGUSR1 仮想割り込み"| SigHandler
    SigHandler -->|"フラグ通知"| Dispatcher
    Dispatcher --> Task
    Task -->|"REG_DATA_OUT / REG_STATUS"| LinuxApp
```

---

## 3つの基本ステップ（コードの読み方）

本シナリオでは、ホスト Linux 上で RTIC 風の割り込み駆動モデルを再現するため、[m_core/Cargo.toml](m_core/Cargo.toml#L6-L7) に `rtic` クレートは含めず（依存関係は `libc = "0.2"` のみ）、POSIX シグナルと `AtomicBool` を組み合わせた実装を採用しています。

1. **割り込みハンドラ関数を定義する (`on_sigusr1_interrupt`)**
   - `#[task(priority = 2, binds = SIGUSR1)]` マクロの代わりに、[m_core/src/main.rs](m_core/src/main.rs#L11-L13) で `#[no_mangle] pub extern "C" fn on_sigusr1_interrupt()` を定義しています。
2. **POSIX シグナル登録と 5ms ポーリングでディスパッチする**
   - [m_core/src/host_bsp.rs](m_core/src/host_bsp.rs#L14-L29) の `init_interrupts()` が `libc::signal(libc::SIGUSR1, ...)` を登録し、シグナル受信時に `INTERRUPT_PENDING`（`AtomicBool`）をセットします。メインのアイドルループが `host_bsp::idle_delay(5)` を 5ms 周期で呼び出し、フラグを検出して `on_sigusr1_interrupt()` を実行します。
3. **共有レジスタを安全に更新して完了する**
   - `on_sigusr1_interrupt()` は `CMD == 0xA1` を確認すると `DATA_IN` を 4 倍（`data * 4`）して `DATA_OUT` に書き込み、`STATUS` を `0x01` (READY) に設定して `CMD` をクリアします（[m_core/src/main.rs](m_core/src/main.rs#L14-L31)）。

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。

```bash
./run.sh
```

**期待される出力例：**

Aコア側（ターミナル標準出力、[a_core/main.c](a_core/main.c#L36-L103)）：
```text
--- Rust AMP RTIC Test Start ---
[A-Core] Opening /dev/uio0...
[A-Core] Writing test value 12345 to REG_DATA_IN...
[A-Core] Sending Command 0xA1 to REG_CMD...
[A-Core] Triggering Virtual Interrupt (SIGUSR1) to M-Core...
[A-Core] Sending SIGUSR1 to M-Core PID <PID>...
[A-Core] Waiting for M-Core to set REG_STATUS to READY (0x01)...
[A-Core] READY status received from M-Core.
[A-Core] Reading REG_DATA_OUT: 49380 (Expected: 49380)
[A-Core] SUCCESS: Data correctly processed by Rust RTIC interrupt handler!
--- Rust AMP RTIC Test Finished ---
```

Mコア側（`controller.log`、[m_core/src/main.rs](m_core/src/main.rs#L19-L34)）：
```text
[M-Core RTIC] Starting RTIC Task Manager on Host PC...
[M-Core RTIC] Interrupt (SIGUSR1) handler triggered. Input: 12345
[M-Core RTIC] Processed. Result: 49380
```

---

## 2. ちょこっと改造チャレンジ！

- **実験:** `m_core/src/main.rs` 内のタスク処理を変更して `./run.sh` を実行してみてください。割り込みに対して安全に処理が実行されることが確認できます！

---

## 次のステップへ
- **次のシナリオ [S01_cpp_lfsr_sequencer](../S01_cpp_lfsr_sequencer/README.md)**:  
  ロードマップの最終シナリオとして、**「C++を用いた高度なシミュレーション検証」**に進みましょう。

---

## さらに詳しく知りたい方へ
Stack Resource Policy (SRP) によるデッドロックフリー保証の詳細は、**[ADVANCED.md](ADVANCED.md)** を参照してください。
