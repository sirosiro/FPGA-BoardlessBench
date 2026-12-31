# Scenario 20: Zynq AXI CDMA - 詳細設計 & アーキテクチャ解説

本ドキュメントは、Xilinx AXI CDMA IP (`xlnx,axi-cdma-1.00.a`) の PG034 Simple-Mode 機能エミュレーション、各種エラー検知（`DMADecErr` / `DMAIntErr`）、割り込み・W1C クリア、および実機ポーティングに関する詳細仕様書です。

---

## 1. AXI CDMA 転送パイプラインアーキテクチャ

[main.c](main.c) の全 6 テスト（`Test 1〜6`）は、FW 側の `memcpy()` や `CDMASR` ステータス直書きを一切行わず、`cdma_soft_reset()` および `cdma_kick_and_poll()`（[main.c](main.c#L50-L88)）を介して `CDMACR` / `SA` / `DA` / `BTT` レジスタのみを操作します。`BTT` (`0x28`) への書き込みをトリガーとして、Verilator シミュレータ（`sim_main.cpp`）側の `process_simple_cdma()` 機能モデルが転送・境界検査・エラービット更新・割り込み通知（`eventfd`）を一貫して処理します。

```mermaid
flowchart TD
    FW["Firmware Application (main.c)"]

    FW -->|"1. open('/dev/mem') / mmap()"| SHIM["libfpgashim.so (C-Shim)\n物理アドレスを POSIX SHM へマップ"]
    FW -->|"2. cdma_soft_reset()\nCDMACR.Reset (bit 2) → Idle 待ち"| SIM["sim_main.cpp\nprocess_simple_cdma()"]
    FW -->|"3. CDMACR / SA / DA / BTT(0x28) 書込み"| SIM

    SIM --> ALIGN{"4. 32-bit アライメント検査\n(sa % 4 == 0 && da % 4 == 0)"}
    ALIGN -->|"Unaligned"| E_INT["CDMASR.DMAIntErr (bit 4) = 1\n(Err_IrqEn 時 Err_Irq bit 14)"]
    ALIGN -->|"Aligned"| MAP{"5. SA/DA マップ範囲検査"}
    MAP -->|"Unmapped (例: 0xDEADC000)"| E_DEC["CDMASR.DMADecErr (bit 6) = 1\n(Err_IrqEn 時 Err_Irq bit 14)"]
    MAP -->|"Valid"| COPY["memmove(dst, src, btt)\nCDMASR.Idle (bit 1) = 1\n(IOC_IrqEn 時 IOC_Irq bit 12 + UIO IRQ)"]

    E_INT --> SHM["POSIX Shared Memory (SHM)"]
    E_DEC --> SHM
    COPY --> SHM
    SHM --> DASH["Web Dashboard (Registers / Tracer / UART / GPIO)"]
```

---

## 2. AXI CDMA レジスタマップ (`config.dts` / `config.gtr`)

```text
ベースアドレス : 0x40002000 (サイズ: 4KB)
デバイスノード : /dev/uio0 (main.c では MMIO を /dev/mem、IRQ 待機を /dev/uio0 で利用)
```

| オフセット | レジスタ名 | 主なビット・属性 | 機能説明 |
| :--- | :--- | :--- | :--- |
| `0x00` | `CDMACR` | `bit 2`: Reset（自己クリア）<br>`bit 12`: `IOC_IrqEn`<br>`bit 14`: `Err_IrqEn` | CDMA 制御レジスタ |
| `0x04` | `CDMASR` | `bit 1`: `Idle` (RO)<br>`bit 4`: `DMAIntErr` (RO)<br>`bit 5`: `DMASlvErr` (RO)<br>`bit 6`: `DMADecErr` (RO)<br>`bit 12`: `IOC_Irq` (W1C)<br>`bit 14`: `Err_Irq` (W1C) | CDMA ステータスレジスタ（PG034 準拠） |
| `0x18` | `SA` | R/W | 転送元ソース物理アドレス (Source Address: 32-bit) |
| `0x20` | `DA` | R/W | 転送先デスティネーション物理アドレス (Destination Address: 32-bit) |
| `0x28` | `BTT` | R/W | 転送バイト数 (Bytes To Transfer、書き込みで転送開始) |

---

## 3. 検証テスト一覧（Test 1〜6）とエラー検出ロジック

1. **Test 1 — 通常ハードウェア自動転送 (`test_normal_transfer`)**: `SRC_MEM_ADDR` (`0x40000000`) → `DST_MEM_ADDR` (`0x40003000`) へ `1024 B` を転送し、データ一致・`Idle=1`・エラービット 0 を確認。
2. **Test 2 — デコードエラー (`test_decode_error`)**: 未マップアドレス `SA = 0xDEADC000` を指定し、`CDMASR.DMADecErr`（**Bit 6: `0x40`**）セットと `DST[0]` 非破壊を確認。
3. **Test 3 — 部分転送 (`test_partial_transfer`)**: `1024 B` バッファへ `256 B` のみ転送し、先頭 `256 B` 更新と残り領域の既存データ保持を確認。
4. **Test 4 — 非アライメントエラー (`test_alignment_error`)**: `SA + 3` および `DA + 2` を指定し、`CDMASR.DMAIntErr`（**Bit 4: `0x10`**）セットと `DST[0]` 非破壊を確認。
5. **Test 5 — 完了割り込み＆ W1C (`test_hw_cdma_auto_transfer_and_irq`)**: `CDMACR.IOC_IrqEn`（Bit 12）を有効化して `512 B` 転送を実行。`/dev/uio0` の `poll()` / `read()` で完了 IRQ を捕捉し、`CDMASR.IOC_Irq`（Bit 12）への `1` 書き込み（W1C）でクリアされることを確認。
6. **Test 6 — エラー割り込み＆ W1C (`test_error_irq_and_w1c`)**: `CDMACR.Err_IrqEn`（Bit 14）を有効化して未マップアドレス `SA = 0xDEADC000` を実行。`/dev/uio0` のエラー IRQ、`DMADecErr`（Bit 6）＋ `Err_Irq`（Bit 14）セット、および `Err_Irq` W1C クリアを確認。

---

## 4. 実機（ARM/RISC-V）移植時の必須プラクティス：弱メモリ順序とメモリバリア（DMB/DSB）

F-BB のホスト環境（x86_64）と実機組込みSoC（ARM Cortex-A/M や RISC-V）の最も危険な構造的差異は、**「メモリ整合性モデル（Memory Consistency Model）」** です。

### 4.1. x86 TSO と ARM 弱メモリ順序の構造的差異

* **x86_64 ホスト（TSO: Total Store Order）**:
  メモリ書き込み（Store）の順序がハードウェアレベルで厳格に維持されます。バッファへデータを書き込んだ後に CDMA レジスタへトリガーを書き込んだ場合、プロセッサがその順序を逆転することはありません。
* **ARM / RISC-V 実機（Weakly-Ordered Memory）**:
  メモリアクセスの順序がハードウェア（アウトオブオーダー実行エンジンやバス・インターコネクト）によって**最適化のために自由に並べ替えられます**。

```mermaid
flowchart TD
    subgraph Buggy_Case ["❌ メモリバリアなし（ARM実機でデータ破壊が起きるケース）"]
        direction TB
        W1["1. 転送元バッファ (SRC) へデータを書き込む"]
        W2["2. CDMA の BTT レジスタへ転送開始を書き込む"]
        W1 -.->|"順序逆転の可能性あり！\n(Weak Ordering)"| W2
        W2 -->|"BTT Write が先にメモリコントローラへ届く"| HW["DMA転送が開始される"]
        HW -->|"古い（未初期化の）データが転送されてしまう！"| CORRUPT["転送先データ化け・競合バグ"]
    end

    subgraph Correct_Case ["✅ メモリバリアあり（実機透過・安全なコード）"]
        direction TB
        CW1["1. 転送元バッファ (SRC) へデータを書き込む"]
        BARRIER["2. 明示的メモリバリア: DMB (Data Memory Barrier)"]
        CW2["3. CDMA の BTT レジスタへ転送開始を書き込む"]
        CW1 --> BARRIER --> CW2
        CW2 -->|"バッファ書き込み完了が物理的に保証される"| SAFE["正常なDMA転送完了"]
    end
```

### 4.2. 実機ポーティング時の必須作法

F-BB（x86）上ではメモリバリアを書き忘れても偶然テストがパスしてしまいますが、**実機ARMで同一コードを動かすと「時々DMA転送結果が化ける」という再現困難なバグ**に直面します。実機でもそのまま動く堅牢なコードにするため、以下の作法を遵守してください。

1. **転送開始トリガー前のメモリバリア (`DMB / DSB`)**:
   ```c
   // 1. 転送元バッファの準備
   for (int i = 0; i < len; i++) src[i] = data[i];

   // 2. 実機ARMでは必須: バッファ書き込みの完了を保証するバリア
   #if defined(__arm__) || defined(__aarch64__)
       __asm__ volatile("dmb sy" ::: "memory");
   #else
       // x86/C11標準: コンパイラ最適化バリアおよびアトミックフェンス
       __atomic_thread_fence(__ATOMIC_RELEASE);
   #endif

   // 3. DMA転送トリガー
   regs[BTT / 4] = len;
   ```

2. **転送完了待ち後のメモリバリアとキャッシュ無効化**:
   実機ハードウェア上で DMA がデータをメモリに書き込んだ後、CPU がそのデータを読み出す際にもバリアとキャッシュ無効化が必要です。
   ```c
   // 1. CDMA 完了ステータス待ち (CDMASR.Idle または /dev/uio0 割り込み待機)
   while (!(regs[CDMASR / 4] & 0x02));

   // 2. メモリ読み出し前のバリア (DMAの書き込みをCPUから正しく観測する)
   #if defined(__arm__) || defined(__aarch64__)
       __asm__ volatile("dmb sy" ::: "memory");
       // キャッシュが有効な場合はキャッシュラインの無効化 (Invalidate) も必要
   #else
       __atomic_thread_fence(__ATOMIC_ACQUIRE);
   #endif

   // 3. 転送先データの検証
   verify_buffer(dst, len);
   ```

> [!TIP]
> F-BB の C-Shim 環境では `__atomic_thread_fence` を記述してもオーバーヘッドはゼロ（コンパイラ命令のみ）です。常に「実機ARMでもそのまま通用するバリア作法」を意識してファームウェアを記述することが推奨されます。
