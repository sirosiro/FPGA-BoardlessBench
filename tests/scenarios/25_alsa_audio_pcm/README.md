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

## 実行方法
```bash
# バッチ実行
./run.sh

# 対話ラボ（HDMI Output の Audio: ON で 48kHz 再生、GPIO B0: 440/660Hz、GPIO B1: XRUN 再現）
bin/fbb lab 25_alsa_audio_pcm
```
