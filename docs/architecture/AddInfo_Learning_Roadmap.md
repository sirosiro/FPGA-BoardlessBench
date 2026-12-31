# FPGA & 組み込みLinux ステップアップ学習プラン

本ドキュメントは、FPGA-BoardlessBench（F-BB）に収録されているテストシナリオを活用し、初学者が無理なく段階的にステップアップして学習を進められるように体系化したロードマップです。

「まずは動かして楽しむ（基礎）」→「周辺機器を繋ぐ（シリアル通信・表示）」→「高速転送と実践制御（プロトコル検証・DMA・CAN・カオス耐性）」→「マルチコアとRTOS（AMP）」→「モダン組み込み（Rust / C++ / ロボティクス）」→「製品レベル協調（HAL / 自律移動ロボット）」という6段階（Stage 1〜6）で無理なく進められるように設計しています。

```mermaid
flowchart TD
    S1["Stage 1: はじめてのFPGA制御\n(レジスタ・割り込み・GPIO)"]
    S2["Stage 2: 周辺機器と通信しよう\n(I2C, SPI, ディスプレイ表示)"]
    S3["Stage 3: 実践的なハードウェア制御\n(プロトコル検証・DMA・CAN)"]
    S4["Stage 4: ヘテロジニアスマルチコア (AMP)\n(Linux + RTOS / OpenAMP)"]
    S5["Stage 5: モダン組み込み (Rust / C++ / ロボティクス)\n(Embassy, RTIC, ros2_control)"]
    S6["Stage 6: 実践フラッグシップ (製品レベル協調)\n(i.MX HAL, 自律移動ロボット AMR)"]

    S1 --> S2 --> S3 --> S4 --> S5 --> S6
```

---

## Stage 1: はじめてのFPGA制御（レジスタと入出力の基本）
**目標**: CPU（C言語）からFPGA回路を直接コントロールする基礎を身につける。

| 順番 | シナリオ名 | 学ぶこと | なぜこの順番か |
| :--- | :--- | :--- | :--- |
| **1-1** | [01_standard_uio](../../tests/scenarios/01_standard_uio/README.md) | レジスタ読み書き (MMIO) | **【現在地・スタート】** すべての基本となる共有メモリ（レジスタ）の概念を理解する。 |
| **1-2** | [01b_uio_irq_interrupt](../../tests/scenarios/01b_uio_irq_interrupt/README.md) | 割り込み通知 (IRQ) | `sleep` で待つのではなく、FPGAから「終わったよ」と合図をもらう方法を学ぶ。 |
| **1-3** | [06_gpio](../../tests/scenarios/06_gpio/README.md) | 入出力ピン (GPIO) | LEDの点灯やスイッチ入力など、1ビット単位の信号をやり取りする感覚を掴む。 |
| **1-4** | [05_multi_v_files](../../tests/scenarios/05_multi_v_files/README.md) | Verilogのモジュール分割 | 回路が少し複雑になったときに、ファイルを分割して綺麗に設計する方法を知る。 |

---

## Stage 2: 周辺機器と通信しよう（シリアル通信 & ディスプレイ）
**目標**: センサーや画面などの外部デバイスと会話する標準プロトコル（I2C / SPI / UART）を体験する。

| 順番 | シナリオ名 | 学ぶこと | なぜこの順番か |
| :--- | :--- | :--- | :--- |
| **2-1** | [02_multi_i2c](../../tests/scenarios/02_multi_i2c/README.md) | I2C通信の基本 | 2本の線だけで複数のデバイスと通信する組み込みの超定番プロトコルを学ぶ。 |
| **2-2** | [02e_ht16k33_7seg_i2c](../../tests/scenarios/02e_ht16k33_7seg_i2c/README.md)<br>[02d_oled_i2c](../../tests/scenarios/02d_oled_i2c/README.md) | ディスプレイ制御 | I2Cを使って実際に7セグメントLEDやOLED画面に文字・数値を出す（Webダッシュボードで視覚的に確認できて達成感が大きい）。 |
| **2-3** | [02b_multi_spi](../../tests/scenarios/02b_multi_spi/README.md)<br>[02c_pl_spi](../../tests/scenarios/02c_pl_spi/README.md) | SPI通信の基本・PLカスタムSPI | I2Cより高速なSPI通信、およびFPGA内部（PL側）ロジック主導のSPIブリッジ構成を学ぶ。 |
| **2-4** | [03_uart_console](../../tests/scenarios/03_uart_console/README.md)<br>[08_multi_uart](../../tests/scenarios/08_multi_uart/README.md) | シリアルコンソール (UART) | デバッグログの出力やコマンド受信、さらに複数ポート（3000/3001）の同時ルーティングを理解する。 |
| **2-5** | [24_hdmi_evdev_touch](../../tests/scenarios/24_hdmi_evdev_touch/README.md)<br>[25_alsa_audio_pcm](../../tests/scenarios/25_alsa_audio_pcm/README.md) | 仮想入力 (`evdev`)・音声再生 (`ALSA`) | Linux 標準の `/dev/input/event*` タッチ入力および `/dev/snd/pcmC0D0p`（`48 kHz / S16_LE / 2ch` → ブラウザ `AudioWorklet`）の最小境界を体験する。 |
| *(選択)* | [06b_hub75_matrix_64x64](../../tests/scenarios/06b_hub75_matrix_64x64/README.md)<br>[06c_hub75_matrix_daisy_chain](../../tests/scenarios/06c_hub75_matrix_daisy_chain/README.md) | LEDマトリクス表示 | ハードウェアの高速リフレッシュおよびデイジーチェーン（128x64）描画の応用体験。 |

---

## Stage 3: 高速転送と実践制御（DMA / 車載通信）
**目標**: CPUに負担をかけずに大量データをやり取りする技術や、業界標準の通信を学ぶ。

| 順番 | シナリオ名 | 学ぶこと | なぜこの順番か |
| :--- | :--- | :--- | :--- |
| **3-1** | [01c_protocol_assertion](../../tests/scenarios/01c_protocol_assertion/README.md) | ハードウェアの自動検証 | 回路がプロトコル違反（おかしな動き）をしていないかを自動で検知するテスト手法。 |
| **3-2** | [20_dma_cdma](../../tests/scenarios/20_dma_cdma/README.md)<br>[20c_axi_dma_stream](../../tests/scenarios/20c_axi_dma_stream/README.md)<br>[20d_udmabuf_dma_stream](../../tests/scenarios/20d_udmabuf_dma_stream/README.md) | DMA転送 (AXI CDMA / AXI DMA / `u-dma-buf`) | CPUが1個ずつコピーするのではなく、専用ハードウェア（DMA）にメモリ間・ストリーム転送をオフロードする高速化技術、および `u-dma-buf` キャッシュ同期検証を学ぶ。 |
| **3-3** | [21_can_socketcan_ecu](../../tests/scenarios/21_can_socketcan_ecu/README.md) | 車載CAN通信 & OBD-II | 自動車や産業機械の標準ネットワーク（CAN）と、LinuxのSocketCANスタックを体験する。 |
| **3-4** | [01d_chaos_fault_injection](../../tests/scenarios/01d_chaos_fault_injection/README.md)<br>[01e_axi_contention_audio](../../tests/scenarios/01e_axi_contention_audio/README.md) | 決定論的カオス・AXIバス競合 | 通信エラーやビット反転、およびAXIバス遅延・メモリストールに対する耐障害性とデッドライン設計を検証する。 |
| **3-5** | [19_acore_sd](../../tests/scenarios/19_acore_sd/README.md) | 仮想SDカード (ブロックデバイス) | Linux Aコアにおける `mount`/`umount` フックと仮想SDカードファイルの透過的アクセス・プレビューを体験する。 |

---

## Stage 4: ヘテロジニアスマルチコア & リアルタイムOS（AMP）
**目標**: メインのLinux（Aコア）と、リアルタイム制御用のマイコン（Mコア）を同時並行で動かす。

| 順番 | シナリオ名 | 学ぶこと | なぜこの順番か |
| :--- | :--- | :--- | :--- |
| **4-1** | [09_remoteproc_amp](../../tests/scenarios/09_remoteproc_amp/README.md) | リモートコア起動 | LinuxからMコアのファームウェアをロードして起動する仕組み（remoteproc）。 |
| **4-2** | [10_amp_mcore_freertos](../../tests/scenarios/10_amp_mcore_freertos/README.md)<br>[11_amp_mcore_threadx](../../tests/scenarios/11_amp_mcore_threadx/README.md) | RTOSの基礎 (POSIXポート) | Mコア側でリアルタイムOS（FreeRTOS / Eclipse ThreadX）のタスク切り替えやタイマーを動かす。 |
| **4-3** | [12_amp_mcore_cmsis-rtos2-freertos](../../tests/scenarios/12_amp_mcore_cmsis-rtos2-freertos/README.md)<br>[13_amp_mcore_cmsis-rtos2-threadx](../../tests/scenarios/13_amp_mcore_cmsis-rtos2-threadx/README.md) | CMSIS-RTOS2 抽象化 | 標準 CMSIS-RTOS2 API 経由で共通 Mコア FW を FreeRTOS / ThreadX 両カーネル上で透過実行する。 |
| **4-4** | [14_amp_mcore_OpenAMP_baremetal](../../tests/scenarios/14_amp_mcore_OpenAMP_baremetal/README.md)<br>[15_amp_mcore_OpenAMP_freertos](../../tests/scenarios/15_amp_mcore_OpenAMP_freertos/README.md) | コア間通信 (OpenAMP / RPMsg) | Linuxとマイコンコアの間で共有メモリを使って安全にメッセージをやり取りする標準フレームワーク。 |
| **4-5** | [20b_mcore_cdma](../../tests/scenarios/20b_mcore_cdma/README.md) | MコアからのDMA制御 | マイコンコア主導でFPGAのDMAを駆動する応用。 |
| **4-6** | [23_amp_mcore_sfs](../../tests/scenarios/23_amp_mcore_sfs/README.md) | 協調型スケジューラ & 割り込み | 依存ゼロ C89 協調型スケジューラ（SFS）とハードウェアタイマー割り込みリレー（`mcore_irq_out`）を体験する。 |

---

## Stage 5: モダン組み込み & 発展技術（Rust / C++ / ロボティクス）
**目標**: C言語だけでなく、安全性・生産性の高い最新技術やロボット制御フレームワーク（ros2_control）を試してみる。

| 順番 | シナリオ名 | 学ぶこと |
| :--- | :--- | :--- |
| **5-1** | [16_amp_mcore_Rust_baremetal](../../tests/scenarios/16_amp_mcore_Rust_baremetal/README.md) | MコアをRustでプログラミング |
| **5-2** | [17_amp_mcore_Rust_embassy](../../tests/scenarios/17_amp_mcore_Rust_embassy/README.md) | 非同期Rust（Embassy）による省電力・高効率な制御 |
| **5-3** | [18_amp_mcore_Rust_rtic](../../tests/scenarios/18_amp_mcore_Rust_rtic/README.md) | リアルタイムRustフレームワーク（RTIC） |
| **5-4** | [S01_cpp_lfsr_sequencer](../../tests/scenarios/S01_cpp_lfsr_sequencer/README.md) | C++によるシミュレーション検証 |
| **5-5** | [22_ros2_control_minimal](../../tests/scenarios/22_ros2_control_minimal/README.md) | ロボット制御（ros2_control）ハードウェア境界と 1kHz リアルタイム制御ループ |

---

## Stage 6: 実践フラッグシップ・プロジェクト（製品レベルの複合スタック体験）
**目標**: 実製品相当のハードウェア・ソフトウェア複合スタックを統合し、実務で直面する高度な協調デバッグを体験する。

| 順番 | シナリオ名 | 学ぶこと | なぜこの順番か |
| :--- | :--- | :--- | :--- |
| **6-1** | [P01_frdmIMX](../../tests/scenarios/P01_frdmIMX/README.md) | 車載画像処理 HAL & 4カメラ合成 | NXP i.MX95/8M Plus を想定したハードウェア抽象化層（HAL）、SoC自動判定、Mesa OpenGL ES によるサラウンドビュー4カメラ歪み補正合成を体験する。 |
| **6-2** | [P02_robot_amr_ros2](../../tests/scenarios/P02_robot_amr_ros2/README.md) | 自律移動ロボット (AMR) × ROS 2 統合制御 | Zynq UIO を用いた双輪 PWM / QEI エンコーダ、`hardware_interface`、差動二輪運動学・2D オドメトリ、および Web コックピットを統合した F-BB の集大成プロジェクト。 |

---

## 補足：スキップまたは後回しでよいシナリオ

- **`04_dev_mem_legacy` / `04b_dev_mem_violation_legacy`**:
  古いLinux開発で使われていた `/dev/mem` 直接アクセスです。現在は非推奨・セキュリティ上禁止されることが多いため、歴史的背景を知りたい場合以外はスキップして問題ありません。
- **`07_minimum_template`**:
  新しいシナリオを自分で自作するためのひな型（テンプレート）です。学習が一通り終わって「自分で新しい回路シナリオを作りたい」となったときに使います。
