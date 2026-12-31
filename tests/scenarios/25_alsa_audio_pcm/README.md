# 25_alsa_audio_pcm: 最小 Linux `ALSA` (`/dev/snd/pcmC0D0p`) 再生検証

実機 Zynq / Linux で HDMI 音声・I2S DAC・USB オーディオが収束する **Linux 標準 `ALSA` PCM 再生デバイス（`/dev/snd/pcmC0D0p`）** を、`u-dma-buf`（`20d_udmabuf_dma_stream`）・`evdev`（`24_hdmi_evdev_touch`）と同じ「必要十分な Linux API 境界」方針で検証する最小シナリオです。

## 設計方針（完全版 `alsa-lib` 互換を見送る理由）
- `alsa-lib` 全機能（ミキサー・プラグイン層・任意フォーマット変換・録音）まで再現すると保守コストが過大になります。
- コンテナ標準の `/usr/include/sound/asound.h` を用いて、**固定 `48 kHz / S16_LE / 2ch` 再生・最小 `ioctl`・`write()`・実時間消費ベースの `XRUN (EPIPE)` 検知** に絞ることで、追加パッケージゼロで実機透過性を検証します。

## 検証項目（バッチ 8 項目）
1. `access()` / `stat()` による `/dev/snd/pcmC0D0p` キャラクタデバイス確認
2. `SNDRV_PCM_IOCTL_PVERSION` / `INFO`
3. `HW_PARAMS`（`48 kHz / S16_LE / 2ch` 受理 & 不正レート `44100` を `EINVAL` 拒否）
4. `SW_PARAMS` / `PREPARE`
5. `SNDRV_PCM_IOCTL_WRITEI_FRAMES`（440 Hz ステレオサイン波 `512` フレーム書込み）
6. `write()` 生バイト書込み（`2,048 bytes`）
7. `DELAY` / `STATUS`（`RUNNING`）および枯渇後の `XRUN (EPIPE)` 発生・`PREPARE` 復旧
8. `DRAIN` / `DROP` / `dup()` / `close()` ライフサイクルと `audio_ctrl0` レジスタ更新

## デバイスツリー・レジスタ構成 (`config.dts` / `config.gtr`)

| ノード / パス | アドレス | レジスタ / プロパティ |
| :--- | :--- | :--- |
| `audio_out` (`/dev/snd/pcmC0D0p`) | - | `fbb,sample-rate = <48000>`, `fbb,channels = <2>`, `fbb,period-frames = <512>` |
| `gpio0` (`/dev/uio1`) | `0x40004000` | `DATA @ 0x00:RW`, `TRI @ 0x04:RW` |
| `uart0` (`/dev/ttyPS0`) | `0x40006000` | 対話コンソール |
| `audio_ctrl0` (`/dev/uio0`) | `0x40007000` | `TONE_FREQ @ 0x00:RW`, `XRUN_CNT @ 0x04:RW`, `FRAMES_SENT @ 0x08:RW`, `PLAY_STATE @ 0x0C:RW` |

> ※ `main.c` では `gpio0` および `audio_ctrl0` を `/dev/mem`（`O_RDWR | O_SYNC`）経由でマップします。

## 音声再生パイプライン・可視化
- **C-Shim 仮想 ALSA**: 小数サンプル誤差を累積する `frac_rem` アキュムレータによりクロックドリフトを防止し、`open()` / `DROP` 時の `alsa_drain_fifo()` で前回再生残りを破棄します。
- **ダッシュボード中継 (`server.js`)**: FIFO から `audio:pcm` バイナリと `.stats` サイドカー（`audio:stats`）を配信し、部分フレーム再結合（`alsaRemainders`）および `appl_ptr` 巻き戻しによる FW 再起動検知（`restarted: true`）を行います。
- **ブラウザ `AudioWorklet` (`fbb-pcm-player`)**: `HDMI Output` の `Audio: OFF / ON`（既定 `OFF`、`_fbb_pane_state.hdmi.audio` 連動）で再生し、外部 DPPA ペイン向けに `lastRenderedAudioRef`（`renderTime` / `outputContextTime` 含む）および `audioPlayerStats`（`avail`, `primed`, `underruns`, `trims`, `drops`, `sampleRate`, `baseLatencyMs`, `outputLatencyMs`, `timestampDeltaMs`）を公開します。
- **波形プレビュー**: `main.c` が `/tmp/hdmi_output.bmp` に波形を描画します（XRUN 発生時は赤色アラート表示）。

## 実行方法
```bash
# バッチ実行（シナリオディレクトリ内で ./run.sh またはルートから fbb test）
./tests/scenarios/25_alsa_audio_pcm/run.sh

# 対話ラボ（VFPGA_INTERACTIVE=1、HDMI Output の Audio: ON で 48kHz 再生、GPIO B0: 440/660Hz、GPIO B1: XRUN 再現）
fbb lab 25_alsa_audio_pcm
```
