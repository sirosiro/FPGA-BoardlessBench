# 15_amp_mcore_OpenAMP_freertos: RTOS上で動かす「OpenAMP」

前回の [14_amp_mcore_OpenAMP_baremetal](../14_amp_mcore_OpenAMP_baremetal/README.md) ではベアメタルのMコアでOpenAMPを動かしました。
このシナリオでは、マイコン側で **FreeRTOS** を動かしながら、そのタスクの1つとして **OpenAMP (RPMsg)** を動作させる実践的な構成を体験します。

---

## このシナリオのゴール
**「マイコン側のFreeRTOSタスクとしてOpenAMPを稼働させ、Linux（Aコア）との双方向メッセージングを行う」**

---

## 直感イメージ：CPUとFPGAのやり取り
FreeRTOSの通信タスク（`vOpenAmpTask`）が5ms周期でVirtIOの通知を確認し、Linuxからのメッセージを安全に処理してエコーバックを返します。（※ 実機ではIPI割り込みハンドラ＋セマフォで起床させる構成が一般的ですが、F-BBのPOSIXシミュレーション環境では安全・低負荷で動作させるため5ms周期のポーリングタスクを採用しています）

```mermaid
flowchart LR
    subgraph A_Core ["Aコア (Linux: main.c)"]
        LinuxApp["Linux アプリケーション"]
    end

    subgraph SHM ["共有メモリ (OpenAMP vring)"]
        Vring["メッセージキュー"]
    end

    subgraph M_Core ["Mコア (FreeRTOS)"]
        Task["vOpenAmpTask\n(5ms周期で通知を確認)"]
    end

    LinuxApp -->|"メッセージ送信"| Vring
    Vring --> Task
    Task -->|"エコー返信"| Vring
    Vring --> LinuxApp
```

---

## 3つの基本ステップ（コードの読み方）

[mcore_rtos.c](mcore_rtos.c) で行っていることは、以下の3ステップです。

1. **FreeRTOSのOpenAMPタスクを作成する**
   - `xTaskCreate(vOpenAmpTask, "vOpenAmpTask", 4096, NULL, 3, NULL);`（[mcore_rtos.c](mcore_rtos.c#L244)）で通信専用タスクを立ち上げます。
2. **5ms周期でVirtIOの通知を確認する（F-BB POSIXシミュレーション構成）**
   - `vOpenAmpTask`（[mcore_rtos.c](mcore_rtos.c#L115-L129)）は、`rproc_virtio_notified(rvdev.vdev, 101)` で受信キュー（vring 1: A -> M）をディスパッチし、`vTaskDelay(pdMS_TO_TICKS(5))` で5ms周期のポーリングを行います。（※ 実機ではハードウェアISRとセマフォで起床させる構成が一般的ですが、F-BBのPOSIXシミュレーションでは `sigusr1_handler` を用いず5ms周期タスクとしています）
3. **エコーバックメッセージを返信する**
   - 受信コールバック `demo_ept_cb`（[mcore_rtos.c](mcore_rtos.c#L87-L105)）で `[FreeRTOS Echo] ...` を付加し、`rpmsg_send` でAコアへ返信します。

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。

```bash
./run.sh
```

**期待される出力例：**
```text
[A-Core App] Opening /dev/rpmsg0...
[A-Core App] Successfully opened /dev/rpmsg0 (fd: 3)
[A-Core App] Sending message: 'Hello OpenAMP from A-Core under FreeRTOS!'
[A-Core App] Reading echo response...
[M-Core] FreeRTOS firmware starting...
[M-Core RTOS] Ready, starting FreeRTOS scheduler...
[M-Core] OpenAMP processing task started.
[M-Core] Received message: 'Hello OpenAMP from A-Core under FreeRTOS!'
[M-Core] Sending reply: '[FreeRTOS Echo] Hello OpenAMP from A-Core under FreeRTOS!'
[M-Core] Sent reply successfully
[A-Core App] Received response: '[FreeRTOS Echo] Hello OpenAMP from A-Core under FreeRTOS!'
[A-Core App] Verification SUCCESS!
```

---

## 2. ちょこっと改造チャレンジ！

- **実験:** [main.c](main.c) の送信メッセージを変更して `./run.sh` を実行してみてください。FreeRTOSタスクが正確にメッセージを受信して処理を行う様子が確認できます！

---

## 次のステップへ
- **次のシナリオ [20b_mcore_cdma](../20b_mcore_cdma/README.md)**:  
  Stage 4の総仕上げとして、**「マイコン（Mコア）からFPGAのDMAを直接動かす制御」**に進みましょう。

---

## さらに詳しく知りたい方へ
FreeRTOS環境下でのVirtIOディスパッチやタスク構成の詳細は、**[ADVANCED.md](ADVANCED.md)** を参照してください。
