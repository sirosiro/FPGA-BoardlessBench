# Scenario 14: OpenAMP / RPMsg コア間通信 - 詳細設計 & アーキテクチャ解説

本ドキュメントは、オープン標準の異種マルチコア通信フレームワーク **OpenAMP (Open Asymmetric Multi-Processing)**、RPMsg (Remote Processor Messaging)、VirtIO vring、および共有メモリ（`libmetal`）の詳細仕様書です。

---

## 1. OpenAMP / RPMsg 共有メモリアーキテクチャ

```mermaid
graph TD
    subgraph "A-Core (Linux User Space)"
        App["main.c (/dev/rpmsg0 write/read)"]
    end

    subgraph "Shared Memory (0x3ee00000 / 192KB SHM_SIZE)"
        Vring0["vring0 (M -> A TX Ring / svq)"]
        Vring1["vring1 (A -> M RX Ring / rvq)"]
        Buffers["Buffer Pool (512B x 256 Buffers = 128KB)"]
    end

    subgraph "M-Core (Baremetal Firmware)"
        FW["mcore_baremetal.elf"]
        libmetal["libmetal (SHM Device Abstraction)"]
        RPMsg["RPMsg Endpoint (Echo Callback)"]
    end

    App <-->|"VirtIO vring"| Vring0 & Vring1
    Vring0 & Vring1 <--> libmetal
    libmetal <--> RPMsg
```

---

## 2. OpenAMP / RPMsg の通信手順

1. **エンドポイントの作成 (`rpmsg_create_ept`)**:
   Mコア側（[mcore_baremetal.c](mcore_baremetal.c#L200)）でサービス名 `"rpmsg-openamp-demo-channel"` をバインドし、`vring0`（`0x3ee00000`, `notifyid=100`）を送信キュー（`rvdev.svq`: M -> A）、`vring1`（`0x3ee04000`, `notifyid=101`）を受信キュー（`rvdev.rvq`: A -> M）として構成します。
2. **共有メモリ (vring) へのパケット配置**:
   Aコアが `/dev/rpmsg0` へ `write()` すると、A -> M 方向である `vring1`（`rvq`）と共有バッファプール（`0x3ee08000`）にメッセージが書き込まれ、インデックスが更新されます。
3. **IPI（コア間割り込み）Kick とエコーバック返信**:
   Aコアから `SIGUSR1`（仮想 IPI）を受信すると、メインループが `rproc_virtio_notified(rvdev.vdev, 101)`（`vring1`: A -> M）を呼び出し、受信コールバック `demo_ept_cb` が起動します。Mコアは `rpmsg_send` により `vring0`（`svq`: M -> A）へ返信メッセージを書き込み、`virtio_notify` で仮想 IPI レジスタ（`0x3ee2c000`, オフセット `0x2c000`）に書き込んで Aコアへ通知します。
