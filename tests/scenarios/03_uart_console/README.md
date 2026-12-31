# 03_uart_console: 文字列で対話する「UARTシリアル通信」

組み込み開発において、最も基本的で最もよく使われるのが **「UART（ユーアート: シリアル通信）」** です。
PCと基板をUSBケーブルで繋ぎ、Tera Termやminicomなどのターミナルソフトを開いてログを見たりコマンドを送ったりするアレです。

このシナリオでは、Linuxの標準的なシリアル通信（`/dev/ttyPS1`）を使って文字列を送受信する基本を体験します。

---

## このシナリオのゴール
**「Linux標準のシリアルポートを開き、文字列の送信（ログ出力）と受信（エコーバック）を行う」**

---

## 直感イメージ：CPUとFPGAのやり取り
UARTは、1文字ずつ順番に電線を流す「シリアル（直列）通信」です。Linux上では普通のファイルのように `write` や `read` で読み書きできます。

```mermaid
flowchart LR
    subgraph CPU ["CPU (C言語: main.c)"]
        C_App["プログラム"]
    end

    subgraph Port ["シリアルデバイス (/dev/ttyPS1)"]
        TTY["TX (送信線) / RX (受信線)"]
    end

    subgraph Terminal ["ターミナル画面 (対話モード)"]
        Screen["画面に「F-BB UART Console Shell」を表示"]
    end

    C_App -->|"① write() でバナー・応答を送る"| TTY
    TTY -->|"F-BB UART Console Shell"| Screen
    Screen -->|"② キーボード入力 (hello / exit 等)"| TTY
    TTY -->|"read() で入力を受け取る (VFPGA_INTERACTIVE)"| C_App
```

---

## 3つの基本ステップ（コードの読み方）

[main.c](main.c) で行っていることは、以下の3ステップです。

1. **シリアルポートを開く (`open`) & Rawモード設定**
   - `int fd = open(FBB_DEV_PATH_SERIAL, O_RDWR | O_NOCTTY);`（`FBB_DEV_PATH_SERIAL` は `/dev/ttyPS1`）でポートを開き、`cfmakeraw` と `tcsetattr` で Raw モードを設定します。
2. **挨拶バナーを送信する (`write`)**
   - `write(fd, msg, strlen(msg));` と書くことで、`F-BB UART Console Shell` のバナーとプロンプトをシリアル線へ送信します。
3. **対話モードでコマンドを受け取る (`read` / `write`)**
   - 環境変数 `VFPGA_INTERACTIVE` が設定されている場合のみ受信ループに入り、`read(fd, buf, sizeof(buf) - 1)` で受け取った文字に応じて応答します（`hello` で応答メッセージ、`exit` で終了、それ以外はエコーバック）。自動実行モードでは受信ループに入らずそのまま終了します。

---

## 1. まずは動かしてみよう！

ターミナルで以下のコマンドを実行します。

```bash
./run.sh
```

**期待される出力例（自動実行モード）：**
```text
--- UART Access Test Start ---
[App] Opening /dev/ttyPS1...
[App] Successfully opened /dev/ttyPS1
[App] Running in Automated Mode. Greeting sent.
--- UART Access Test End ---
```
*(※`./run.sh` 単体の自動実行モードでは、`F-BB UART Console Shell` のバナーを `/dev/ttyPS1` に送信したあと、ループバック受信や文字照合を行わずに終了します)*

> **対話モードや外部ターミナルから接続してみよう！**  
> `./start_lab.sh tests/scenarios/03_uart_console/` で起動すると `VFPGA_INTERACTIVE` モードが有効になり、Webダッシュボード（`http://localhost:8080`）の UART ターミナルや、別ターミナルからの `nc localhost 3000`（ダッシュボード TCP プロキシ経由、ログ再生・画面同期対応。内部 PTY ブリッジ直接はポート `2000`）を通じて、`F-BB UART Console Shell` への `hello` / `exit` 入力やエコーバックをリアルタイムに体験できます！

---

## 2. ちょこっと改造チャレンジ！

理解を深めるために、送信するバナーや応答メッセージを変えてみましょう。

- **実験:** [main.c](main.c#L47) の 47行目付近を見てみてください。
  ```c
  const char *msg = "\r\n"
                    "========================================\r\n"
                    "   F-BB UART Console Shell\r\n"
                    "========================================\r\n"
                    "Type 'hello' or 'exit'.\r\n"
                    "\r\n"
                    "Login: ";
  ```
  このバナー文字列（または [67行目](main.c#L67) の `"hello"` に対する応答文字列）を自分の好きなメッセージに書き換えて、もう一度 `./start_lab.sh tests/scenarios/03_uart_console/` を実行してみてください。  
  ダッシュボードの UART ターミナルや `nc localhost 3000`（TCP プロキシ経由。内部 PTY ブリッジ直接接続は `2000`）上で、バナーや応答メッセージが書き換わっていることが確認できます！  
  *(※自動テスト `./run.sh` は `VFPGA_INTERACTIVE` が無効なため、送信文字列の受信確認や標準出力への表示を行わず終了します)*

---

## 次のステップへ
これで「I2C・SPI・UART」という組み込み3大シリアル通信の基本をマスターしました！

- **次のシナリオ [06b_hub75_matrix_64x64](../06b_hub75_matrix_64x64/README.md)**:  
  Stage 2の締めくくりとして、フルカラーLEDを敷き詰めた**「LEDマトリクス表示」**に挑戦してみましょう。

---

## さらに詳しく知りたい方へ
Linux TTYサブシステムの内部構造やPTY/TCPブリッジの仕組みは、**[ADVANCED.md](ADVANCED.md)** を参照してください。
