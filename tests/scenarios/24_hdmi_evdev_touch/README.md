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

## デバイスツリー・レジスタ構成 (`config.dts` / `config.gtr`)

| ノード / パス | アドレス | レジスタ / プロパティ |
| :--- | :--- | :--- |
| `touch0` (`/dev/input/event0`) | - | `linux,evdev-touch`, `touchscreen-size-x/y = <256>` |
| `gpio0` (`/dev/uio1`) | `0x40004000` | `DATA @ 0x00:RW`, `TRI @ 0x04:RW` |
| `uart0` (`/dev/ttyPS0`) | `0x40006000` | 対話コンソール |
| `touch_ctrl0` (`/dev/uio0`) | `0x40007000` | `TOUCH_XY @ 0x00:RW`, `TOUCH_DOWN @ 0x04:RW`, `EVENT_CNT @ 0x08:RW` |

> ※ `main.c` では `gpio0` および `touch_ctrl0` を `/dev/mem`（`O_RDWR | O_SYNC`）経由でマップします。

## 入力ブリッジと HDMI プレビュー
- ダッシュボード `HDMI Output` の `Touch: OFF / ON`（既定 `OFF`、`fbb_layout.json` の `_fbb_pane_state.hdmi.touch: true` でオプトイン）を有効にすると、画像内のクリック／ドラッグ正規化座標が Socket.IO `input:evdev` 経由で `server.js` へ送られ、24 バイトの Linux 標準 `struct input_event` として `/tmp/fbb_evdev_event0` FIFO へ書き込まれます。
- FW は `/dev/input/event0` から `poll()` / `read()` で取得し、`touch_ctrl0` レジスタと `/tmp/hdmi_output.bmp`（クロスヘア描画、アトミック `rename()`）を更新します。

## 実行方法
```bash
# バッチ実行（シナリオディレクトリ内で ./run.sh またはルートから fbb test）
./tests/scenarios/24_hdmi_evdev_touch/run.sh

# 対話ラボ（VFPGA_INTERACTIVE=1、HDMI Output の Touch: ON でクリック／ドラッグ）
fbb lab 24_hdmi_evdev_touch
```
