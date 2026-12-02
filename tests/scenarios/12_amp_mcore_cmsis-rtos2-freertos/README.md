# 12_amp_mcore_cmsis-rtos2-freertos: CMSIS-RTOS2 API と FreeRTOS を用いたマルチコア (AMP) 協調動作

このシナリオでは、Mコア（Coprocessor）側で標準的な抽象化APIである **CMSIS-RTOS2 API** を使用し、下層のリアルタイムOSカーネルとして **FreeRTOS**（Linux POSIX ポート版）を組み合わせた構成の動作検証を行います。

Aコア（Linux側アプリケーション）からの処理要求（コマンド）を仮想FPGAレジスタ経由で受信・キューイングし、OSのマルチタスク間連携のもとで演算処理を行って結果をAコアへ返す、本格的なマルチコア（AMP）協調システムを検証します。

---

## アーキテクチャ概念図

```mermaid
graph TD
    subgraph "A-Core (Linux / Host Space)"
        App["main.c (A-Core App)"]
        Bash["run.sh (Shell Commands)"]
    end

    subgraph "F-BB 仮想基盤 (Shim / Daemon)"
        Shim["libfpgashim.so (Path Interceptor)"]
        Daemon["vlogic_controller.py (Python Daemon)"]
        Sysfs["/tmp/fbb/sys/class/remoteproc/remoteproc0/\n(state, firmware, pid)"]
    end

    subgraph "M-Core (CMSIS-RTOS2 / FreeRTOS)"
        FW["mcore_rtos.elf (CMSIS App)"]
        subgraph "CMSIS-RTOS2 API Layer"
            CMSIS["cmsis_os2.h / cmsis_os2.c\n(CMSIS-FreeRTOS Wrapper)"]
        end
        subgraph "FreeRTOS Tasks"
            T1["vTaskFPGAController (osPriorityNormal)"]
            T2["vTaskDataProcessor (osPriorityNormal1)"]
            Queue["xQueue (CMSIS Message Queue)"]
        end
    end

    subgraph "RTL Hardware Simulator"
        Verilator["vfpga_sim (Verilator)"]
        SHM["/tmp/vfpga_reg (Shared Registers)"]
    end

    App & Bash -->|"/sys/class/remoteproc/..."| Shim
    Shim -->|Path Redirect| Sysfs
    Daemon -->|Polls state file| Sysfs
    Daemon -->|Spawns| FW
    
    T1 -->|Reads REG_CMD & REG_DATA_IN| SHM
    T1 -->|Acknowledge REG_CMD = 0| SHM
    T1 -->|osMessageQueuePut| Queue
    Queue -->|osMessageQueueGet| T2
    T2 -->|Calculates result * 2| T2
    T2 -->|Writes REG_DATA_OUT & REG_STATUS| SHM
    
    App -->|Writes REG_DATA_IN & REG_CMD| SHM
    App -->|Polls REG_STATUS| SHM
```

---

## `mcore_rtos.c` 共通ソースコードの同期メカニズム

本シナリオのMコアファームウェア `mcore_rtos.c` は、**シナリオ13 (`13_amp_mcore_cmsis-rtos2-threadx`) と完全に同一のソースコード**を使用します。

### タイムスタンプ比較による自動同期とフォールバック設計
12と13のそれぞれに `mcore_rtos.c` の実ファイルを配置しつつ、開発時の更新漏れや片方の削除に耐えられるよう、CMakeによるビルド構成時に以下の同期ロジックが自動実行されます：
1. **両方のファイルが存在する場合**: シナリオ12とシナリオ13の `mcore_rtos.c` の最終更新タイムスタンプを比較し、**より新しい（更新された）ファイルを自動的に他方へ上書きコピー（同期）**します。これにより、どちらのディレクトリのファイルを編集しても自動的に同期が維持されます。
   * **無限ループ防止策**: 同期時のタイムスタンプ更新による「再帰的な相互更新（無限ループ）」を防ぐため、コピー処理の前にファイル内容の差分（`compare_files`）を検出し、**実際に内容に差異がある場合のみ**上書きコピーを実行します。
2. **片方のファイルが失われている場合**: もう一方のディレクトリが存在する限り、残っている側の `mcore_rtos.c` を欠損している側へ自動的にコピーして自己修復します。
3. **相手のディレクトリ自体が削除されている場合**: コピー処理をスキップし、本ディレクトリ内にあるローカルの `mcore_rtos.c` を使ってビルドを継続します。

これにより、ポータビリティの担保（同一コードでの複数RTOS動作）と、各テストケースの独立性（片方削除時の動作継続性）を両立しています。

---

## シナリオの仕組みと特徴

1. **CMSIS-FreeRTOS 移植による標準APIの利用**:
   - ARM公式の [CMSIS-FreeRTOS](https://github.com/ARM-software/CMSIS-FreeRTOS) ラッパーを利用し、標準の `osKernelInitialize`, `osThreadNew`, `osMessageQueueNew` などの汎用APIを用いてマルチタスクおよびキュー通信を構築しています。これにより、特定のOS（FreeRTOS）の独自APIへの依存をなくしています。

2. **非同期マルチタスク協調設計**:
   - **`vTaskFPGAController` (周辺監視スレッド)**: 
     Aコアからの処理コマンド（`0xA1`）を検知すると、`REG_DATA_IN` の値を読み出し、`osMessageQueuePut` を使用してメッセージキュー（`xQueue`）へ送信します。送信後、コマンドクリアのために `REG_CMD` を `0` にリセットします。
   - **`vTaskDataProcessor` (演算処理スレッド)**: 
     キューにデータが届くまで `osMessageQueueGet` でブロック状態で待機します。データ受信後、擬似ディレイを挟んでデータを2倍にし、`REG_DATA_OUT` に結果、`REG_STATUS` に `0x01` (READY) を書き込んでAコアに完了を通知します。

3. **アセンブラ依存コードのバイパス**:
   - Linux POSIX ポート上で Cortex-M 用のアセンブラ命令（`__get_IPSR` や `__get_CONTROL` など）がビルドエラーになるのを防ぐため、ダミーの [cmsis_compiler.h](./cmsis_compiler.h) 内でこれらを安全なダミーマクロとして定義しバイパスしています。

4. **OS_Tick リンカ要件の解決（スタブ実装）**:
   - FreeRTOSのPOSIXポートを使用するにあたり、CMSIS-RTOS2ラッパーのリンクに必要なOS Tick APIスタブ関数群 (`OS_Tick_Setup`, `OS_Tick_Enable`, `OS_Tick_Disable`, `OS_Tick_AcknowledgeIRQ`, `OS_Tick_GetIRQn`, `OS_Tick_GetClock`, `OS_Tick_GetInterval`, `OS_Tick_GetCount`, `OS_Tick_GetOverflow`) を [mcore_rtos.c](./mcore_rtos.c) の末尾にダミー実装として定義し、ビルドエラーを回避しています。

5. **SystemCoreClock グローバル変数の定義**:
   - CMSIS ラッパーが参照するグローバルクロック変数である `uint32_t SystemCoreClock = 1000000U;` (1MHz想定) を定義し、リンク時の未定義シンボルエラー（`undefined reference to 'SystemCoreClock'`）を解消しています。

---

## 学習のポイント

1. **RTOSに依存しない汎用的なファームウェア設計**:
   - CMSIS-RTOS2 APIを使用することで、ソースコードに手を加えることなく下層のRTOSカーネル（FreeRTOS / ThreadX）を切り替えても全く同じ協調動作が機能することを学びます。
2. **Aコア・Mコア間の物理レジスタによる非同期通信シーケンス**:
   - Aコアによるコマンド発行、Mコア側タスクでの検知、処理、およびステータスレジスタ経由での完了通知という、実機でもそのまま使われる基本的な非同期通信ハンドシェイクフローを習得します。
3. **安全なエラーハンドリング実装**:
   - OSの初期化やスレッド起動時に異常が発生した場合、サイレントにハングアップするのを防ぐための適切なステータスチェックと出力方法を学びます。

---

## 実機で動作させるための注意点（ビルド・コンパイル構成の移行）

F-BB環境（PCシミュレーション）では、テストの利便性からFreeRTOSのPOSIXエミュレーションレイヤーを利用していますが、実機ボード（Zynqやi.MX95など）で本ファームウェアを動作させる場合は、以下の手順でビルド環境を実機用に移行します。

* **Aコア（Linux アプリ: `test_bin`）のビルド**:
   - 開発ホストPCからクロスビルドする場合は、ターゲットプロセッサに合わせたクロスコンパイラ（例: `aarch64-linux-gnu-gcc`）を使用します。
   - UIOドライバのデバイスファイル `/dev/uio0` を介してレジスタ空間にマップするため、Cソースコード（`main.c`）は実機でもそのまま無修正で動作します。

* **Mコア（FreeRTOS FW: `mcore_rtos.elf`）のビルド**:
   Bコア（コプロセッサ）専用のクロスコンパイラと移植レイヤーを指定します。
   1. **クロスコンパイラの使用**: Cortex-M向けなら `arm-none-eabi-gcc` を指定します。
   2. **FreeRTOS Portの差し替え**: シミュレータ用の `portable/ThirdParty/GCC/Posix/` を除外し、実機CPUに適した実機向けの移植（Port）レイヤー（例: `portable/GCC/ARM_CM4F/port.c` など）をビルド対象に含めます。
   3. **ヒープ管理 (Heap) の変更**: 標準 `malloc` に依存する `heap_3.c` から、ベアメタル用の静的ヒープ管理を行う `heap_4.c` などに変更します。
   4. **リンカスクリプトとスタートアップコード**: 実機の物理メモリ空間（TCMや共有SRAM、予約DDR領域など）に合わせてデータとコードを正しく配置するため、実機ボード専用のリンカスクリプト（`.ld`）およびスタートアップコードをリンクします。
   5. **ソースコードの透過性**: `mcore_rtos.c` そのものは**1文字も書き換えることなく**、上記ビルド設定の差し替えだけで実機に移植することができます。

---

## コンパイラ警告の抑制とその発生原因について

本シナリオでは、64bit Linuxのシミュレーション環境特有のミスマッチにより発生する一部の警告を抑制するため、CMakeLists.txt にて `-Wno-pointer-to-int-cast`, `-Wno-int-to-pointer-cast`, `-Wno-overflow` オプションを追加しています。これらの警告が発生していた原因と抑制目的は以下の通りです。

### 1. ポインタキャスト警告 (`-Wno-pointer-to-int-cast`, `-Wno-int-to-pointer-cast`)
* **原因**: 
  [cmsis_os2.h](CMSIS_5/CMSIS/RTOS2/Include/cmsis_os2.h#L251-L269) では、`osThreadId_t` や `osMessageQueueId_t` などの識別ハンドル自体は `void *` ポインタ型として定義されています。しかし、`ARM-software/CMSIS-FreeRTOS` のラッパー実装（[cmsis_os2.c](CMSIS-FreeRTOS/CMSIS/RTOS2/FreeRTOS/Source/cmsis_os2.c#L1220) や [1810行目](CMSIS-FreeRTOS/CMSIS/RTOS2/FreeRTOS/Source/cmsis_os2.c#L1810) 等）では Cortex-M などの 32bit マイコンを前提として、タイマーやミューテックス等の内部処理でポインタを `(uint32_t)` にキャストして下位ビットのフラグ操作やオフセット加算を行い、再びポインタ型へ戻す記述が含まれています。
  シミュレータが動作するホスト環境（64bit Linux）ではポインタのサイズが 64bit であるのに対し `uint32_t` が 32bit であるため、GCC から「ポインタと整数のサイズ不一致」を示す警告が出力されていました。
* **抑制目的**: 
  本シナリオの `mcore_rtos.c` で使用しているスレッド・メッセージキュー API ではハンドルを `void *` のまま扱うため実行時の動作に支障はなく、ビルドログをクリーンに保つ目的で抑制しています。なお、実機（Cortex-M 等の 32bit マイコン）向けビルドでは、ポインタも `uint32_t` も共に 32bit となるため、この警告は元々発生しません。

### 2. データ変換オーバーフロー警告 (`-Wno-overflow`)
* **原因**: 
  `ARM-software/CMSIS-FreeRTOS` の公式ラッパー（[cmsis_os2.c](CMSIS-FreeRTOS/CMSIS/RTOS2/FreeRTOS/Source/cmsis_os2.c#L984-L1146) の `osThreadFlags*` や [1533-1692行目](CMSIS-FreeRTOS/CMSIS/RTOS2/FreeRTOS/Source/cmsis_os2.c#L1533-L1692) の `osEventFlags*`、例えば 990・993・1019・1022・1040・1539・1644行目など）では、負の整数値をとる列挙型定数（`osErrorISR` や `osErrorParameter` 等）を `(uint32_t)` に直接キャストして 32bit の `rflags` 変数へ代入するエラーハンドリングが記述されています。
  このようなサードパーティ公式コード内の負数から符号なし 32bit 整数への変換や定数表現に伴うオーバーフロー／切り捨て系のコンパイラ警告を回避するため、[CMakeLists.txt](CMakeLists.txt#L134) で `-Wno-overflow` を指定しています。
* **抑制目的**: 
  CMSIS-RTOS2 仕様で定められたエラーコード表現（上位ビットが立った 32bit フラグ値）を返すための意図的なキャストであり、動作上の問題はありません。サードパーティ公式コードの保守性を考慮し、ファイルを書き換えることなくコンパイルオプション側で抑制しています。

---

## 実行方法

F-BB環境において本ディレクトリに移動して、以下のスクリプトを実行してください。

```bash
./run.sh          # ビルドと実行 (自動テストが走り、AコアとFreeRTOSマルチタスクMコアの協調がパスします)
./run.sh --clean  # ビルド成果物とログの削除
```

### 期待される出力ログの例
実行が成功すると、以下のようにMコア（`[M-Core]`）のCMSIS-RTOS2マルチタスク起動ののち、Aコア（`[A-Core]`）との間で正常にデータのやり取りが行われ、テストが成功します。

```text
--- FreeRTOS AMP Multitask Test Start ---
[A-Core] Opening /dev/uio0...
[Shim M-Core] Successfully mapped 0x40000000 -> 0x40000000 with MAP_FIXED_NOREPLACE (size: 4096, offset: 0)
[M-Core] CMSIS-RTOS2 firmware starting...
[M-Core] Data Processor thread started.
[M-Core] FPGA Controller thread started.
[A-Core] Writing test value 12345 to REG_DATA_IN...
[A-Core] Sending Command 0xA1 to REG_CMD...
[A-Core] Waiting for M-Core to set REG_STATUS to READY (0x01)...
[M-Core] Command 0xA1 detected via CMSIS-RTOS2 thread. Data input: 12345. Sending to processing queue...
[M-Core] Processing data: 12345...
[M-Core] Data processed. Result 24690 written to REG_DATA_OUT.
[A-Core] READY status received from M-Core.
[A-Core] Reading REG_DATA_OUT: 24690 (Expected: 24690)
[A-Core] SUCCESS: Data correctly processed via CMSIS-RTOS2!
--- FreeRTOS AMP Multitask Test Finished ---

[Runner] RESULT: SUCCESS
```
