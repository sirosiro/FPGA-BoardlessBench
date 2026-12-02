# 17_amp_mcore_Rust_embassy: 非同期で省電力な「Rust Embassy」

RTOS（FreeRTOS等）では、タスクごとに「スタックメモリ」という専用のメモリ領域を確保する必要があり、マイコンの貴重なメモリ（RAM）をたくさん消費してしまいます。

そこで最新の組み込みRust開発で大注目されているのが **「Embassy（エンバシー）」** です。
Rust言語標準の **「非同期処理（async / await）」** を使うことで、メモリをほとんど消費せずに複数のタスクを超省電力で並行処理できます。

---

## このシナリオのゴール
**「Rust Embassyの非同期エグゼキュータ上でタスクを動かし、Linux（Aコア）からの要求をasync/awaitで処理する」**

---

## 直感イメージ：CPUとFPGAのやり取り
タスクが「待機中（await）」になると、CPUは自動的に完全に休止（省電力スリープ）に入ります。

```mermaid
flowchart LR
    subgraph A_Core ["Aコア (Linux: C言語)"]
        LinuxApp["計算リクエストを送信"]
    end

    subgraph M_Core ["Mコア (Rust Embassy)"]
        Task["非同期タスク (async fn)\n① 要求が来るまで await で休止\n② 届いたら起床して計算！"]
    end

    LinuxApp -->|"レジスタ書き込み"| Task
    Task -->|"計算結果を返す"| LinuxApp
```

---

## 3つの基本ステップ（コードの読み方）

1. **非同期タスクを定義する (`async fn`)**
   - [m_core/src/main.rs](m_core/src/main.rs#L12-L13) で `#[embassy_executor::task]` を付けた非同期関数 `command_processor_task()` を定義します。
2. **待機処理を `await` で書く**
   - `embassy-time` の `Timer` ではなく、[m_core/src/host_bsp.rs](m_core/src/host_bsp.rs#L6-L39) で定義したカスタム `Future` の `DelayMs::new(100).await` や `DelayMs::new(10).await`（[m_core/src/main.rs](m_core/src/main.rs#L25), [39行目](m_core/src/main.rs#L39)）を用い、F-BB RTL タイマー割り込みフラグ（`vfpga.timer_irq`）の完了を非同期に待機します。
3. **エグゼキュータでタスクを起動する**
   - `executor.run(|spawner| { spawner.spawn(command_processor_task().unwrap()); });`（[m_core/src/main.rs](m_core/src/main.rs#L46-L48)）で `command_processor_task` を起動します。

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。

```bash
./run.sh
```

**期待される出力例：**

Aコア側（ターミナル標準出力、[a_core/main.c](a_core/main.c#L27-L81)）：
```text
--- Rust AMP Embassy Test Start ---
[A-Core] Opening /dev/uio0...
[A-Core] Writing test value 12345 to REG_DATA_IN...
[A-Core] Sending Command 0xA1 to REG_CMD...
[A-Core] Waiting for M-Core to set REG_STATUS to READY (0x01)...
[A-Core] READY status received from M-Core.
[A-Core] Reading REG_DATA_OUT: 37035 (Expected: 37035)
[A-Core] SUCCESS: Data correctly processed by Rust Embassy executor!
--- Rust AMP Embassy Test Finished ---
```

Mコア側（`controller.log`、[m_core/src/main.rs](m_core/src/main.rs#L15-L44)）：
```text
[M-Core Embassy] Starting Embassy Executor on Host PC...
[M-Core Embassy] Command processor task started.
[M-Core Embassy] Received command 0xA1, data: 12345
[M-Core Embassy] Processed. Result: 37035
```

---

## 2. ちょこっと改造チャレンジ！

- **実験:** `m_core/src/main.rs` 内の非同期タイマー値や演算処理を変更して `./run.sh` を実行してみてください。モダンな非同期Rustが即座にビルドされて動く様子が体験できます！

---

## 次のステップへ
- **次のシナリオ [18_amp_mcore_Rust_rtic](../18_amp_mcore_Rust_rtic/README.md)**:  
  次は、優先度付き並行処理でデッドロックを完全に排除するもう一つの注目フレームワーク**「RTIC」**に進みましょう。

---

## さらに詳しく知りたい方へ
Embassy（`platform-std` / `executor-thread` フィーチャ）のホスト POSIX 実行基盤やスタックメモリ削減の仕組みは、**[ADVANCED.md](ADVANCED.md)** を参照してください。
