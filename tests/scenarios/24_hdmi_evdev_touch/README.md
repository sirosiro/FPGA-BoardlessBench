# 24_hdmi_evdev_touch: USB タッチ付き HDMI ディスプレイ想定（Linux `evdev` `/dev/input/event*`）最小検証

実機 Zynq / Linux で市販の HDMI＋USB HID タッチモニターや I2C/SPI タッチパネルが収束する **Linux 標準 `evdev`（`/dev/input/event0`）API** を、`u-dma-buf`（`20d_udmabuf_dma_stream`）と同じ「必要十分な Linux API 境界」方針で検証する最小シナリオです。

## 設計方針（完全再現を見送る理由）
- USB ホストコントローラ（xHCI/EHCI）や HID デスクリプタ列挙まで再現すると実装・保守コストが過大になります。
- 実機 Linux のアプリケーションから見た境界は `/dev/input/event*`（`struct input_event` + `ioctl`）に統一されるため、この境界を透過化することで FW の実機透過性を保ちます。

## 検証項目（バッチ 8 項目）
1. `access()` / `stat()` による `/dev/input/event0` のキャラクタデバイス確認
2. `EVIOCGVERSION` / `EVIOCGID` / `EVIOCGNAME`
3. `EVIOCGBIT`（`EV_SYN` / `EV_KEY(BTN_TOUCH)` / `EV_ABS(ABS_X, ABS_Y)`）
4. `EVIOCGABS`（`ABS_X` / `ABS_Y` の範囲 `[0..255]`）
5. 空キューでの `O_NONBLOCK` `read()` → `EAGAIN`
6. `down` イベントの `poll()` / `read()` 復号
7. `move` → `up` シーケンスおよび `BTN_TOUCH` 解除の復号
8. `dup()` / `close()` ライフサイクルと `touch_ctrl0` レジスタ更新

## 実行方法
```bash
# バッチ実行
./run.sh

# 対話ラボ（HDMI Output の Touch: ON でクリック／ドラッグ）
bin/fbb lab 24_hdmi_evdev_touch
```
