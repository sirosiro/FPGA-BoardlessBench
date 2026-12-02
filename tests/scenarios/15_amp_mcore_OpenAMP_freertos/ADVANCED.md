# Scenario 15: OpenAMP / RPMsg with FreeRTOS - 詳細設計 & アーキテクチャ解説

本ドキュメントは、FreeRTOS タスク環境下で動作する OpenAMP / RPMsg プロトコルスタック、タスクによる通知ポーリング設計、およびコア間メッセージングの詳細仕様書です。

---

## 1. FreeRTOS + OpenAMP 協調アーキテクチャ

```mermaid
graph TD
    subgraph "A-Core (Linux)"
        App["main.c (/dev/rpmsg0)"]
    end

    subgraph "Shared Memory (0x3ee00000 / 192KB SHM_SIZE)"
        Vring["VirtIO vring0/vring1 + Buffer Pool + IPI TRIG"]
    end

    subgraph "M-Core (FreeRTOS Task)"
        RPTask["vOpenAmpTask (5ms Polling: vTaskDelay)"]
        Callback["demo_ept_cb (RPMsg Echo Callback)"]
    end

    App <--> Vring
    Vring <-->|"rproc_virtio_notified(vdev, 101) / rpmsg_send"| RPTask
    RPTask -->|"Dispatch"| Callback
```

---

## 2. FreeRTOS タスクと RPMsg コールバックの連携

本シナリオの [mcore_rtos.c](mcore_rtos.c) では、`main()` 内で `xTaskCreate(vOpenAmpTask, "vOpenAmpTask", 4096, NULL, 3, NULL);`（[L244](mcore_rtos.c#L244)）によって OpenAMP 処理タスクを起動し、`vTaskStartScheduler()` でスケジューラを開始しています。

- **5ms 周期ポーリングによる受信ディスパッチ（F-BB POSIX シミュレーション）**:
  `vOpenAmpTask`（[L115-L129](mcore_rtos.c#L115-L129)）は、`mcore_virtio_get_status(rvdev.vdev)` で `VIRTIO_CONFIG_STATUS_DRIVER_OK` を確認した上で `rproc_virtio_notified(rvdev.vdev, 101)`（`vring1`: A -> M）を呼び出し、`vTaskDelay(pdMS_TO_TICKS(5))` で 5ms 周期のポーリングを行います。
- **実機構成との違い**:
  実機ハードウェア上では、Aコアからの IPI 割り込みを受けた ISR が直接 `rproc_virtio_notified` を呼び出すか、バイナリセマフォ（`xSemaphoreGiveFromISR`）経由でタスクを起床させるイベント駆動構成が一般的です。F-BB では FreeRTOS POSIX シミュレーション上で安全かつ低負荷で動作させるため（`sigusr1_handler` は空実装の [L36-L38](mcore_rtos.c#L36-L38) としています）、5ms 周期のポーリングタスクを採用しています。
- **返信通知**:
  受信時に呼び出される `demo_ept_cb`（[L87-L105](mcore_rtos.c#L87-L105)）は、`rpmsg_send` で `[FreeRTOS Echo] ...` を送信し、`virtio_notify`（[L68-L77](mcore_rtos.c#L68-L77)）が仮想 IPI レジスタ（`VRING0_ADDR + 0x2c000`）へ `0` を書き込んで Aコアへ通知します。
