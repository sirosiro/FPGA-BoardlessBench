# Scenario 03: UART Serial Console - 詳細設計 & アーキテクチャ解説

本ドキュメントは、Linux TTY サブシステム、Zynq PS UART1 コントローラ (`xlnx,xuartps`)、および PTY/TCP ソケットブリッジング機構に関する詳細仕様書です。

---

## 1. UART PTY/TCP リダイレクトアーキテクチャ

```mermaid
graph TD
    subgraph "Processor (ARM / Linux User Space)"
        App["main.c (FW App)"]
        TTY["Linux TTY Driver (/dev/ttyPS1)"]
    end
    
    subgraph "Interception Layer"
        Shim["libfpgashim.so (C-Shim)"]
    end

    subgraph "Backend / Host OS"
        PTY["POSIX Pseudo Terminal (PTY /dev/pts/X)"]
        TCP["Python PTY Bridge (Port 2000) -> Dashboard Proxy (Port 3000)"]
    end
    
    App -->|"write() / read()"| TTY
    TTY -->|"open /dev/ttyPS1"| Shim
    Shim -->|"Redirect to PTY"| PTY
    PTY <-->|"Network Bridge"| TCP
```

---

## 2. デバイスツリー定義 (`config.dts`)

```dts
uart2: serial@e0001000 {
    /* 【解説】 Zynq PS UART 互換であることを示します */
    compatible = "xlnx,xuartps";
    reg = <0xe0001000 0x1000>;
    /* 【解説】 Linuxから見えるデバイスファイル名 (/dev/ttyPS1) */
    label = "/dev/ttyPS1";
};
```
実機 Linux では Zynq PS UART 用ドライバ（`xuartps` / `xilinx_uartps`）がロードされ、シリアル設定は `termios`（`main.c` では `cfmakeraw()` による Raw モード設定）経由で制御されます。また、このノード定義から `vfpga_device_config.h`（`FBB_DEV_PATH_UART2` / `FBB_DEV_PATH_SERIAL`）および `fbb_gdb.py`（デバイス名 `uart2`）が自動生成されます。

---

## 3. TCP ソケット（ポート3000 / 2000）での外部接続

F-BB では、内部 Python PTY ブリッジ（ポート `2000`）を介して UART 入出力を転送し、さらに Web ダッシュボード（`dashboard/server.js`）が外部接続用 TCP プロキシ（ポート `3000`、履歴再生・ブラウザ画面エコー同期対応）を提供しています。ホスト PC から `nc localhost 3000` や `telnet localhost 3000`（または Python ブリッジ直結時は `2000`）を実行することで、実機のシリアルケーブル（FTDI USB-UART 変換）を接続したのと全く同じ感覚で外部からシリアルターミナルを開くことができます。
