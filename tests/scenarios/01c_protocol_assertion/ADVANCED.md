# Scenario 01c: Protocol Assertion Engine - 詳細設計 & アーキテクチャ解説

本ドキュメントは、F-BB トランザクション・ロガー、プロトコル・アサーション・エンジン、および RO/WO アクセス違反リアルタイム検知機構の詳細仕様書です。

---

## 1. プロトコル検証アーキテクチャ

```mermaid
graph TD
    subgraph "Application Layer"
        App["main.c (FW App)"]
    end

    subgraph "Assertion & Interception Layer"
        Shim["libfpgashim.so (C-Shim)"]
        Engine["Protocol Assertion Engine\n(Access Permission Checker)"]
    end

    subgraph "Outputs & Logging"
        LogFile["/tmp/fbb_protocol_violations.log"]
        Stderr["stderr (Assertion Warning)"]
        Dash["Web Dashboard (Transaction Logger Pane)"]
    end

    App -->|"MMIO Access"| Shim
    Shim --> Engine
    Engine -->|"Invalid Access (RO Write / WO Read)"| LogFile
    Engine -->|"Invalid Access (RO Write / WO Read)"| Stderr
    Engine -->|"Real-time WebSocket Event"| Dash
```

---

## 2. GTR レジスタパーミッション属性定義 (`config.gtr`)

`config.dts` で各ペリフェラルのデバイスノード（`vfpga_reg`: `/dev/uio0`、`vfpga_gpio`: `/dev/uio1`、`vfpga_uart`: `/dev/ttyUL0`）を定義し、[config.gtr](config.gtr#L4-L17) でレジスタごとのオフセットとアクセス権属性（`: RW` / `: RO` / `: WO`）を付与しています。

```dts
&vfpga_reg {
    registers = 
            "CTRL   @ 0x00 : RW",
            "STATUS @ 0x04 : RO",
            "TRIG   @ 0x08 : WO";
};

&vfpga_gpio {
    registers = 
            "GPIO_DATA  (DATA_IN) @ 0x00 : RO",
            "GPIO_TRI   (INV)     @ 0x04 : RW",
            "GPIO2_DATA (DATA_IN) @ 0x08 : RO",
            "GPIO2_TRI  (INV)     @ 0x0C : RW";
};
```

- **`: RO` (Read-Only)**: 読み出しのみ許可。書き込みが発生した場合 `WRITE_TO_RO` 違反をトリガー。
- **`: WO` (Write-Only)**: 書き込みのみ許可。読み出しが発生した場合 `READ_FROM_WO` 違反をトリガー。
- **`: RW` (Read-Write)**: 読み書き両方を許可。
