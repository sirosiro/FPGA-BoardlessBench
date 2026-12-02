# 09_remoteproc_amp: Linuxからマイコンを動かす「異種マルチコア」

現代の高度なSoC（Zynq, STM32MP1, i.MX等）には、**「リッチなLinuxを動かす大きなCPU（Aコア）」** と **「ミリ秒単位でモーターやセンサーを精密制御する小さなマイコン（Mコア）」** の2種類の頭脳が1つのチップに同居しています。
これを **「AMP（Asymmetric Multiprocessing: 非対称マルチプロセッシング）」** と呼びます。

Linux側から「マイコン側で動くファームウェア」をロードして起動・停止させる標準的な仕組みが **「remoteproc」** です。

このシナリオでは、Linuxからマイコンコアのプログラムを起動・停止し、さらに動作中に別のプログラムへ差し替える（ホットスワップ）基本を体験します！

---

## このシナリオのゴール
**「Linuxからremoteprocを操作してMコアマイコンを起動・停止し、共有メモリ経由で協調動作させる」**

---

## 直感イメージ：CPUとFPGAのやり取り
メインCPU（Linux）が「司令塔」となり、マイコン（Mコア）にプログラムを渡して仕事をさせます。

```mermaid
flowchart LR
    subgraph A_Core ["Aコア (Linux: run.sh / main.c)"]
        LinuxApp["司令塔プログラム"]
    end

    subgraph Sysfs ["Linux remoteproc インターフェース"]
        State["/sys/class/remoteproc/...\n(start / stop を書き込む)"]
    end

    subgraph M_Core ["Mコア (マイコンプログラム)"]
        MicroApp["ファームウェア (mcore_baremetal.elf)\n超高速・高精度に自律動作"]
    end

    subgraph Memory ["共有メモリ (レジスタ)"]
        Regs["データ共有領域"]
    end

    LinuxApp -->|"① start を書き込み"| State
    State -->|"② マイコン起動！"| MicroApp
    MicroApp <-->|"③ データを読み書きして連携"| Regs
    LinuxApp <-->|"④ 結果を確認"| Regs
```

---

## 3つの基本ステップ（コードの読み方）

[run.sh](run.sh) と [main.c](main.c) で行っていることは、以下の3ステップです。

1. **ファームウェア名を指定してマイコンを起動する（[run.sh](run.sh#L10-L14)）**
   - `run.sh` が事前に `mcore_baremetal.elf` を `/lib/firmware/` へコピーし、`firmware` に `mcore_baremetal.elf`、`state` に `start` を書き込んでマイコンを起動します。
   - `main.c` は起動済みの `state`（`running`）を読み取って確認するところから開始します（[main.c](main.c#L38-L59)）。
2. **共有メモリで協調動作を確認する（[main.c](main.c#L62-L92)）**
   - Aコア（Linux）が `RST`（`0x10`）と `EN`（`0x14`）を制御し、Mコア（マイコン）が同じレジスタを見ながらカウンタ `CNT`（`0x18`）を監視します。
3. **マイコンを停止し、別のプログラムに差し替える（ホットスワップ: [main.c](main.c#L95-L195)）**
   - `echo "stop" > state` 後に `offline` 遷移を待機し、`mcore_baremetal2.elf` を `firmware` に設定して `start` を書き込むことで、再起動なしにマイコンのプログラムを更新します。

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。

```bash
./run.sh
```

**期待される出力例：**
```text
--- remoteproc AMP Test Start ---
[A-Core] Initial remoteproc state: running
[A-Core] Opening /dev/uio0...
[A-Core] Resetting counter for FW1...
[A-Core] Enabling counter for FW1...
[A-Core] Waiting for FW1 to monitor counter...
[A-Core] Counter value with FW1: 10000
[A-Core] Stopping FW1...
[A-Core] Waiting for remoteproc to become offline...
[A-Core] remoteproc state is offline. FW1 stopped successfully!
[A-Core] Copying FW2 to /lib/firmware...
[A-Core] Setting firmware name to mcore_baremetal2.elf...
[A-Core] Starting FW2...
[A-Core] Resetting counter for FW2...
[A-Core] Enabling counter for FW2...
[A-Core] Waiting for FW2 to monitor counter...
[A-Core] Counter value with FW2: 10000
[A-Core] Stopping FW2...
[A-Core] Waiting for remoteproc to become offline...
[A-Core] remoteproc state is offline. FW2 stopped successfully!
--- remoteproc AMP Test Finished ---
[A-Core] remoteproc dynamic loading hot-swap test PASSED!

[Runner] RESULT: SUCCESS
```
（※ Mコア側の出力 `[M-Core]` / `[M-Core 2]` はシナリオディレクトリ内の `controller.log` に記録されます。）

---

## 2. ちょこっと改造チャレンジ！

理解を深めるために、マイコン側の動作ログを確認してみましょう。

- **実験:** [mcore_baremetal.c](mcore_baremetal.c) のコードを見てみてください。マイコン側がいかにシンプルなC言語（ベアメタル）で書かれているかが確認できます！

---

## 次のステップへ
これで「Linuxからマイコンを操る（AMP）」の第一歩を踏み出しました！

- **次のシナリオ [10_amp_mcore_freertos](../10_amp_mcore_freertos/README.md)**:  
  次は、マイコン側で本格的な**「リアルタイムOS（FreeRTOS）」**を動かしてみましょう。

---

## さらに詳しく知りたい方へ
Sysfsインターフェースの詳細仕様やホットスワップ時のレースコンディション防止設計は、**[ADVANCED.md](ADVANCED.md)** を参照してください。
