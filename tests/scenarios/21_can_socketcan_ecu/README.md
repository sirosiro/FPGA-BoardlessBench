# 21_can_socketcan_ecu: クルマを動かす通信「車載CAN & 診断」

自動車の中には、エンジン、ブレーキ、メーター、エアコンなど100個以上のマイコン（ECU）が搭載されており、ノイズに強く信頼性の高い **「CAN（Controller Area Network: キャン）」** という専用ネットワークで結ばれています。

また、車の整備工場でテスターを繋いで「車速」や「エンジンの回転数」を読み取る点検規格を **「OBD-II（オン・ボード・ダイアグノーシクス）」** と呼びます。

このシナリオでは、Linuxの標準的なネットワーク機能（SocketCAN）を使って、車載ECUと診断テスターの通信を体験します！

![FPGA-BoardlessBench (F-BB) SocketCAN ECU Dashboard](assets/dashboard.gif)

---

## このシナリオのゴール
**「SocketCANソケットを開き、ECUスレッドから車両テレメトリ（車速・RPM等）を定期送信するとともに、テスター側からOBD-II診断リクエストを送って車両状態を取得する」**

---

## 直感イメージ：CPUとFPGAのやり取り
Linuxの標準ネットワークソケット（`socket(PF_CAN, ...)`）を使って、車内ネットワーク（`can0`）にパケットを投げます。

```mermaid
flowchart LR
    subgraph Tester ["テスター (診断クライアント)"]
        Req["「現在の車速を教えて！」\n(ID 0x7DF: PID 0D)"]
    end

    subgraph CAN_Bus ["CAN バス (can0)"]
        Broadcast["定期テレメトリ (ID 0x100)\n時速 80km/h, 3200 RPM..."]
    end

    subgraph ECU ["車載ECU (エンジン制御)"]
        Ans["「時速 80km/h です」\n(ID 0x7E8)"]
    end

    Tester -->|"診断要求を送信"| CAN_Bus
    CAN_Bus --> ECU
    ECU -->|"診断結果を返信"| CAN_Bus
    CAN_Bus --> Tester
```

---

## 3つの基本ステップ（コードの読み方）

[main.c](main.c) で行っていることは、以下の3ステップです。

1. **CANソケットを開き、受信フィルタを設定する (`socket` & `bind` & `CAN_RAW_FILTER`)**
   - ECUスレッド（`ecu_server_thread`）とテスター側（`setup_tester_socket`）がそれぞれ `socket(PF_CAN, SOCK_RAW, CAN_RAW)` でソケットを作成し、`can0` に接続します。`CAN_RAW_FILTER` により、ECU側の `read()` は `0x7DF` のみ、テスター側の `read()` は `0x7E8` のみを受信します（[main.c:L104-L107](main.c#L104-L107), [L279-L282](main.c#L279-L282)）。
2. **ECUが定期的な車両データ（テレメトリ）を `write()` で送信する**
   - ECUスレッドが 40ms 周期（約25Hz）で ID `0x100`（車速・エンジン回転数）および ID `0x101`（水温・バッテリー電圧）のパケットを `write()` でブロードキャスト送信します（[main.c:L124-L147](main.c#L124-L147)）。これらのテレメトリはダッシュボードの「CAN Bus Analyzer」でリアルタイム観察できます。
3. **OBD-II 診断リクエストを送受信する**
   - テスター側が診断ID `0x7DF` へ「車速を教えて（PID 0D）」を `write()` で送信すると、ECU側が `read()` で受け取って ID `0x7E8` に「80 km/h（`0x50`）」を `write()` で返信し、テスター側が `read()` で応答を検証します（[main.c:L157-L196](main.c#L157-L196), [L210-L250](main.c#L210-L250)）。

---

## 1. まずは動かしてみよう！

Webダッシュボードで車載ネットワークの通信パケットをリアルタイム観察するため、以下を実行します。

```bash
./start_lab.sh tests/scenarios/21_can_socketcan_ecu/
```

ブラウザで **`http://localhost:8080`** を開くと、**「CAN Bus Analyzer」** ペインに大量の車載パケット（`0x100`, `0x101`）が流れる様子を確認できます！
ターミナル（またはUART Console）で `1` を押すと車速診断、`3` を押すと加速（スピードアップ）などの対話操作が可能です。

*(※CLIで自動テストだけ実行したい場合は `./run.sh` を実行します)*

---

## 2. ちょこっと改造チャレンジ！

対話メニューで車のアクセルを踏んでみましょう。

- **実験:** `./start_lab.sh` 起動中の画面で `3`（Accelerate）を数回入力してみてください。  
  車速が `80 km/h` $\rightarrow$ `90 km/h` $\rightarrow$ `100 km/h` と上がり、エンジン回転数も上昇する様子がリアルタイムに確認できます！

---

## 次のステップへ
これで **Stage 3: 高速転送と実践制御（プロトコル検証・DMA・車載CAN）** は完了です！

- **次のステージ [09_remoteproc_amp](../09_remoteproc_amp/README.md)**:  
  **Stage 4: ヘテロジニアスマルチコア & RTOS (AMP)** に進みます。メインのLinuxとリアルタイム制御用のマイコン（Cortex-M等）を同時に動かす最新の組み込みアーキテクチャを学びましょう。

---

## さらに詳しく知りたい方へ
SocketCANのフィルタリング設定やOBD-II / UDSの詳細フォーマット仕様は、**[ADVANCED.md](ADVANCED.md)** を参照してください。
