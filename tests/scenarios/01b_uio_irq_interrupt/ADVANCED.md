# Scenario 01b: UIO Asynchronous Interrupt (IRQ) - 詳細設計 & アーキテクチャ解説

本ドキュメントは、組み込み Linux における標準的な Userspace I/O（UIO）ドライバの**非同期割り込み制御（IRQ ブロッキング動作）** に関する詳細な内部アーキテクチャ仕様書です。企業研修および中上級者向けの開発リファレンスとして活用できます。

---

## 1. 非同期割り込み IPC & sysfs 動的検出アーキテクチャ (Sequence Diagram)

実機ファームウェア（FW）側に条件分岐（`#ifdef`）を一切持ち込むことなく、C-Shim（`libfpgashim.so`）が `/sys/class/uio/...` への sysfs 参照と `/dev/uio*` の `open` / `read` / `write` を透過的にフックします。  
`open("/dev/uio*")` 時は Linux カーネルの `eventfd` FD 自体を直接返却する設計（`O_NONBLOCK` 指定時は `EFD_NONBLOCK` を付与、`dup`/`dup2`/`dup3` にもコンテキスト追従）を採用しているため、`read()` に加えて **`poll()` / `select()` / `epoll` や `fcntl(O_NONBLOCK)`（`EAGAIN`）がカーネルネイティブにそのまま透過動作**します。

```mermaid
sequenceDiagram
    autonumber
    participant FW as FW (main.c)
    participant Shim as C-Shim (libfpgashim.so)
    participant SysFS as Virtual Sysfs (/tmp/fbb/sys/class/uio)
    participant EFD as Linux Kernel (eventfd == uio_fd)
    participant Socket as UNIX Socket (/tmp/fbb_uio_irq_0)
    participant RTL as Verilator RTL (vfpga_top.v)

    FW->>Shim: opendir/fopen("/sys/class/uio/uio0/...")
    Shim->>SysFS: /tmp/fbb/sys/class/uio/... へリダイレクト
    SysFS-->>FW: name ("vfpga_irq_timer"), maps/map0/size (0x1000)
    FW->>Shim: open("/dev/uio0")
    Shim->>EFD: eventfd(0, EFD_CLOEXEC | ...) 作成し FD として直接返却
    Shim->>Socket: バックグラウンドリスナースレッド起動
    FW->>Shim: mmap() & write(fd, 1) [uio_unmask]
    FW->>EFD: poll(&pfd, 1, 5000) [カーネル直接待機]
    FW->>Shim: read(fd, &irq_count, 4)
    Shim->>EFD: original_read(eventfd_fd, &val, 8)
    Note over RTL: Verilog タイマーが 2000クロック後にカウント完了
    RTL->>Socket: irq_out (0 -> 1 立上りエッジ検出)
    Socket->>EFD: original_write(eventfd_fd, 1)
    EFD-->>FW: poll() 復帰 (POLLIN)
    EFD-->>Shim: original_read() 完了
    Shim-->>FW: read() 復帰 (uint32_t irq_count = 1)
    FW->>RTL: MMIO INT_ACK レジスタクリア (0x08 <= 0x1)
```

---

## 2. ハードウェア & レジスタマップ仕様 (`config.dts`, `config.gtr` & `vfpga_top.v`)

`config.dts` で UIO デバイスノード・ベースアドレス・割り込み番号を定義し、`config.gtr` の `&vfpga_irq_timer` で各レジスタのオフセットを定義しています。

```text
ベースアドレス : 0x40000000 (サイズ: 4KB)
デバイスノード : /dev/uio0
割り込み番号   : IRQ 5
```

| オフセット | レジスタ名 | 属性 | 機能説明 |
| :--- | :--- | :--- | :--- |
| `0x00` | `CTRL` | R/W | タイマー制御レジスタ (`bit 0`: タイマー有効化) |
| `0x04` | `STATUS` | R | ステータスレジスタ (`bit 0`: IRQ アサートフラグ) |
| `0x08` | `INT_ACK` | W | 割り込みクリアレジスタ (`0x1` 書き込みで IRQ クリア ※`config.gtr` では `: WO` 未指定、`vfpga_top.v` の読出時は `0` 返却) |
| `0x0C` | `CNT` | R | 32-bit カウンタレジスタ (クロック同期カウントアップ) |

---

## 3. 実務標準のファームウェアシーケンス (`main.c`)

実際の産業用組込み Linux 開発（Zynq, Cyclone V SoC 等）で使われる UIO 割込制御シーケンスに従って記述されています：

```c
#define UIO_DEV "/dev/uio0"
#define MMIO_SIZE 0x1000

#define REG_CTRL_OFFSET    0x00
#define REG_STATUS_OFFSET  0x04
#define REG_INT_ACK_OFFSET 0x08
#define REG_CNT_OFFSET     0x0C

// 1. /sys/class/uio 経由で対象デバイス (/dev/uio0) を動的検出し、open() ＆ mmap()
discover_uio_via_sysfs("vfpga_irq_timer", discovered_dev, sizeof(discovered_dev), &discovered_size);
int fd = open(discovered_dev, O_RDWR);
volatile uint32_t *regs = (volatile uint32_t *)mmap(NULL, discovered_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);

// 2. ハードウェアタイマー有効化 & 割り込み許可 (uio_unmask: 1=unmask, 0=mask)
regs[REG_CTRL_OFFSET / 4] = 0x1;
uint32_t unmask = 1;
write(fd, &unmask, sizeof(unmask));

// 3. カーネルからの割込通知を poll() + read() で待機（select / epoll / O_NONBLOCK も透過動作）
struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
poll(&pfd, 1, 5000);
uint32_t irq_count = 0;
read(fd, &irq_count, sizeof(irq_count));

// 4. 割込解除後、ステータス取得および INT_ACK クリア
printf("[FW IRQ Handler] Interrupt Received! Accumulated IRQs: %u\n", irq_count);
uint32_t status = regs[REG_STATUS_OFFSET / 4];
uint32_t cnt = regs[REG_CNT_OFFSET / 4];
regs[REG_INT_ACK_OFFSET / 4] = 0x1;
```

---

## 4. 実機ポーティング時の考慮事項

1. **DTS（デバイスツリー）の記述**:
   実機Linuxで動作させる場合、対象IPのノードに `interrupt-parent = <&gic>;` および `interrupts = <0 29 4>;`（GIC SPI 割り込み設定）を記述し、UIOドライバ（`generic-uio` または `uio_pdrv_genirq`）をバインドする必要があります。
2. **割り込みの再許可 (Unmask)**:
   Linux UIO の仕様上、割り込みを1回ハンドリングするごとに `write(uio_fd, &unmask, 4)` を実行してカーネル側に割り込み再許可を通知する必要があります。
