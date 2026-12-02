# 10_amp_mcore_freertos: マイコンでOSを動かす「FreeRTOS」

マイコン側（Mコア）で複数の仕事を同時にこなすとき、ベアメタル（OSなしの単純なwhileループ）では「時間のかかる計算」をしている間に「センサーの合図」を見落としてしまう危険があります。

そこで使われるのが **「RTOS（リアルタイムOS）」** です。
世界で最も普及しているオープンソースRTOSである **「FreeRTOS」** をマイコン側で動かし、複数の仕事（タスク）を優先度順に並行処理させてみましょう。

---

## このシナリオのゴール
**「Mコア側でFreeRTOSを起動し、タスク間キュー（xQueue）を使ってAコア（Linux）からの計算リクエストを並行処理する」**

---

## 直感イメージ：CPUとFPGAのやり取り
マイコンの中で2人の職人（タスク）が役割分担して、Linuxからの依頼をこなします。

```mermaid
flowchart TD
    subgraph Linux ["Aコア (Linux: main.c)"]
        Client["「この数値（12345）を計算して！」"]
    end

    subgraph MCore ["Mコア (FreeRTOS)"]
        subgraph Worker1 ["受付係タスク (優先度: 低)"]
            T1["レジスタを見張り、\n注文を箱（キュー）に入れる"]
        end

        Queue["タスク間キュー (xQueue)"]

        subgraph Worker2 ["計算係タスク (優先度: 高)"]
            T2["箱から注文を取り出し、\n一瞬で2倍（24690）に計算！"]
        end
    end

    Client -->|"レジスタに書く"| T1
    T1 --> Queue
    Queue --> T2
    T2 -->|"計算結果を返す"| Client
```

---

## 3つの基本ステップ（コードの読み方）

[mcore_rtos.c](mcore_rtos.c) で行っていることは、以下の3ステップです。

1. **タスクとキュー（通信箱）を作る**
   - `xQueueCreate(...)` でタスク同士がデータを受け渡すキューを作成します。
   - `xTaskCreate(...)` で受付係タスクと計算係タスクの2つを作成します。
2. **OSのスケジューラをスタートする**
   - `vTaskStartScheduler();` を呼ぶと、FreeRTOSがタスクの切り替え（マルチタスク）を自動管理し始めます。
3. **Linuxからのリクエストを処理して返す**
   - 受付係がリクエストを受け取りキューに入れ、計算係が2倍に計算して結果をレジスタに書き込みます。

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。

```bash
./run.sh
```

**期待される出力例：**
```text
--- FreeRTOS AMP Multitask Test Start ---
[A-Core] Opening /dev/uio0...
[Shim M-Core] Successfully mapped 0x40000000 -> 0x40000000 with MAP_FIXED_NOREPLACE (size: 4096, offset: 0)
[M-Core] FreeRTOS firmware starting...
[M-Core] Data Processor task started.
[M-Core] FPGA Controller task started.
[A-Core] Writing test value 12345 to REG_DATA_IN...
[A-Core] Sending Command 0xA1 to REG_CMD...
[A-Core] Waiting for M-Core to set REG_STATUS to READY (0x01)...
[M-Core] Command 0xA1 detected. Data input: 12345. Sending to processing task...
[M-Core] Processing data: 12345...
[M-Core] Data processed. Result 24690 written to REG_DATA_OUT.
[A-Core] READY status received from M-Core.
[A-Core] Reading REG_DATA_OUT: 24690 (Expected: 24690)
[A-Core] SUCCESS: Data correctly processed by FreeRTOS multitasking firmware!
--- FreeRTOS AMP Multitask Test Finished ---

[Runner] RESULT: SUCCESS
```
（※ `[Shim M-Core]` および `[M-Core]` のログは `controller.log` に記録されます。）

---

## 2. ちょこっと改造チャレンジ！

理解を深めるために、計算係タスクの演算式を変えてみましょう。

- **実験:** [mcore_rtos.c](mcore_rtos.c#L65) の 65行目付近を見てみてください。
  ```c
  uint32_t result = input_val * 2;
  ```
  これを `uint32_t result = input_val + 0x1000;` や `input_val * 3;` に書き換えて `./run.sh` を実行してみてください。  
  マイコン側が計算結果を更新してAコアへ返す様子が確認できます（[main.c](main.c#L59) の期待値チェックとは不一致になりますが、受信値の変化をログ上で確認できます）！

---

## 次のステップへ
これで「マイコン側でのFreeRTOSマルチタスク制御」が身につきました！

- **次のシナリオ [11_amp_mcore_threadx](../11_amp_mcore_threadx/README.md)**:  
  次は、航空宇宙や医療機器などの高信頼分野で標準採用されているマイクロソフトの**「Eclipse ThreadX（Azure RTOS）」**を試してみましょう。

---

## さらに詳しく知りたい方へ
FreeRTOS POSIX Portの内部構造やタスク優先度プリエンプションの詳細は、**[ADVANCED.md](ADVANCED.md)** を参照してください。
