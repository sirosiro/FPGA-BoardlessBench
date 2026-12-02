# 08_multi_uart: 複数UARTポートの同時オープンと双方向通信

このシナリオでは、ファームウェア（C言語）から複数の仮想UARTポート（`/dev/ttyPS0` と `/dev/ttyPS1`）を同時にオープンし、双方向でシリアル通信を行うマルチUARTの制御とデバッグ手法を学習します。

![FPGA-BoardlessBench (F-BB) AroundView Dashboard](assets/dashboard.gif)

## アーキテクチャ概念図

```mermaid
graph TD
    subgraph "Host PC (人間との対話)"
        Term1["Tera Term / nc 等\n(localhost:3000)"]
        Term2["Tera Term / nc 等\n(localhost:3001)"]
        Dash["Web Dashboard\n(UART: serial / serial_1 / serial_2 パネル)"]
    end

    subgraph "F-BB 仮想環境 (Docker / Shim)"
        App["main.c (ファームウェア)"]
        SHM["共有メモリ/シリアル通信バッファ"]
        NodeServer["Node.js Server (Proxy)"]
    end

    App <-->|"/dev/ttyPS0"| SHM
    App <-->|"/dev/ttyPS1"| SHM
    SHM <--> NodeServer
    NodeServer <-->|Port 3000| Term1
    NodeServer <-->|Port 3001| Term2
    NodeServer <-->|WebSocket| Dash
```

## シナリオの仕組みと特徴

1. **複数UARTデバイスの仮想化**:
   - デバイスツリー定義（[config.dts](config.dts)）にて、`uart1`（`/dev/ttyPS0`）と `uart2`（`/dev/ttyPS1`）の2つのUARTコントローラが定義されています。
   - F-BBのShimライブラリ（`libfpgashim.so`）により、ファームウェアから `/dev/ttyPS0` / `/dev/ttyPS1` へのアクセスが透過的にインターセプトされ、対応する仮想シリアル回線にルーティングされます。

2. **双方向対話（Interactive Mode）**:
   - `VFPGA_INTERACTIVE=1`（対話モード）が有効な場合、ファームウェアは `select()` システムコールを用いて、双方のポートからの入力をノンブロッキングで監視します。
   - いずれかのポート（`fd0` / `fd1`）でデータを受信すると、そのデータを UART 3（`fd2`: `/dev/ttyUL0` ループバック）へ転送して応答を待ち（タイムアウト 1 秒）、受信データに `[UART 1 Loopback Echo]: ` または `[UART 2 Loopback Echo]: ` を付与して元のポートへ返送します（タイムアウト時は `[UART 1 Error]: Loopback Timeout` / `[UART 2 Error]: Loopback Timeout` を返送します。[main.c](main.c#L118-L170)）。

3. **外部端末クライアントの統合**:
   - コンテナ内で起動したNode.jsサーバーは、ダッシュボードとのWebSocket通信のほか、TCPポート **`3000`** (ttyPS0用) と **`3001`** (ttyPS1用) をリッスンしています。
   - ホスト側の端末エミュレータ（Tera Term、`nc` コマンドなど）や、Webダッシュボードの内蔵ターミナルから接続し、リアルタイムに双方のUARTポートと個別に双方向通信が可能です。

4. **ダッシュボードによるUART通信のリアルタイム監視 (モニタリング)**:
   - この複数ポートの同時オープンとNode.jsプロキシの仕組みにより、ファームウェアアプリケーションが外部や対向のUARTポートと通信を行っている最中であっても、そのすべての送受信データはバックエンドを通じてWebダッシュボードにブロードキャストされます。
   - 開発者は、本来のアプリケーションの稼働状態や通信を妨げることなく、ダッシュボード画面から通信内容をリアルタイムで透過的に監視（スヌーピング/キャプチャ）できます。

## 学習のポイント

1. **`select()` による複数I/Oの多重化**:
   - 組み込みLinux開発において、複数のシリアルポートやファイル記述子を1つのスレッドで効率よく監視するための `select()` の実装パターンを理解します。
2. **`termios` を用いたシリアル設定**:
   - `main.c` 内の `configure_raw_mode()` では、シリアルポートを「生モード（Raw Mode）」に設定し、改行コードの自動変換やエコーバックを抑制しています。これにより、エミュレート環境でも厳密なシリアルキャラクタ単位の送受信が保証されます。
3. **複数UARTポートの接続検証**:
   - 外部UARTポートから接続することで、複数のペリフェラルが干渉することなく独立して通信できていることを確認します。

## 仮想UARTループバック (uart_loopback) の統合

本シナリオでは、3つ目のシリアルポート **`/dev/ttyUL0`**（`uart3`）が定義されています。
このポートは、他の2つのポート（人間や外部端末との対話用）とは異なり、F-BB の共有ペリフェラル・ライブラリから **`uart_loopback`** という仮想対向プロセスに接続されています。

### ループバックの仕組みと実機透過性

1. **DTSでの記述**:
   `config.dts` 内で `uart3` ノードに `fbb,peripheral-type = "uart_loopback";` を設定。
2. **自動起動と対向接続**:
   テスト実行時、`vlogic_controller.py` がこの記述を検知し、バックグラウンドで `fbb_uart_loopback` デーモンを自動起動。
   このデーモンは `uart3` 用の PTY スレーブ端末を自動でオープンし、送信されたバイト列をそのままオウム返し（ループバック）する無限ループに入ります。
3. **自己検証 (Self-Test)**:
   ファームウェア（[main.c](main.c#L69-L86)）は起動時に `test_msg`（`"Hello F-BB UART Loopback!"`）を `/dev/ttyUL0`（`fd2`）に送信し、2秒のタイムアウト以内にループバックデータを受信できること（`rx_len > 0`）を確認して `loopback_ok` を設定します（受信文字列の内容一致比較までは行わず、データ受信の有無で判定します）。
   この検証が通ることで、F-BB の PTY 仮想化およびペリフェラル・ライフサイクル管理が正常に動作していることが証明されます。

## 実行方法

本ディレクトリに移動して、以下のスクリプトを実行してください。

```bash
./run.sh          # ビルドと実行 (デフォルトでは自動テストが走り2秒で終了します)
./run.sh --clean  # 成果物とログの削除
```

### 対話デモの動かし方 (Webダッシュボード/Tera Term接続)

1. 対話モードを有効にして起動します：
   ```bash
   # プロジェクトのルートディレクトリから実行する場合
   ./start_lab.sh tests/scenarios/08_multi_uart/
   ```
2. 起動後、ブラウザで `http://localhost:8080` にアクセスすると、`UART: serial`、`UART: serial_1`、`UART: serial_2` の3つのUARTターミナルパネルが表示されます（[fbb_layout.json](fbb_layout.json#L15-L45)、[70-104行目](fbb_layout.json#L70-L104)）。
3. または、ホストPC上の Tera Term や `nc` コマンドを使用して接続します：
   - **UART 1 (ttyPS0)**: `nc localhost 3000`
   - **UART 2 (ttyPS1)**: `nc localhost 3001`
4. ターミナルから入力した文字が UART 3 のループバックを経由し、`[UART 1 Loopback Echo]: ` または `[UART 2 Loopback Echo]: ` 付きで返送されることを確認してください。
5. **UART 1** に `exit` と入力すると、ファームウェアは終了シーケンスへ移行し、安全に終了します。
