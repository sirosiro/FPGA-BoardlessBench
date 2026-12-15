# F-BB ダッシュボード フロントエンド (Client)

このディレクトリは、仮想 FPGA 診断ダッシュボード（F-BB Web Dashboard）のフロントエンド（React / Vite）のソースコードを収めています。

## 1. 技術スタック (Tech Stack)

- **フレームワーク**: React 19
- **ビルドツール**: Vite 8
- **レイアウトエンジン**: [Dockview](https://dockview.dev/) (`dockview-react`) - VS Codeライクな分割・結合ドラッグ対応レイアウトを提供。
- **データ可視化**: Recharts (`recharts`) - レジスタ値の時系列トレースを正規化してグラフ描画。
- **リアルタイム通信**: Socket.io-client - バックエンドとの双方向 WebSocket 接続。
- **アイコン**: Lucide React (`lucide-react`)

---

## 2. コンポーネント構造 (Component Structure)

コードベースは保守性と可読性を向上させるため、機能ごとに個別コンポーネントへ分割されています。

- **`App.jsx`**: ダッシュボードのメインエントリーポイント。Dockview のインスタンス初期化と初期レイアウト定義、レイアウトリセットハンドラを管理。
- **`App.css`**: Dockview の CSS 変数のオーバーライド（F-BBダークテーマ用）および共通コンポーネントのスタイリング。
- **`components/DashboardContext.jsx`**: 
  - フロントエンド全体のグローバル状態（レジスタ値、GPIO値、UARTログ、WebSocket接続状態、およびUART設定情報など）を一元管理する React Context。
  - 各パネルからは `useDashboard()` フックを呼び出して、クリーンに状態を取得・操作可能。
- **`components/RegisterMonitor.jsx`**: ボード上の内部レジスタ名、オフセット、現在の値をリアルタイムに監視するテーブル。
- **`panes/paneRegistry.jsx`**: ビルトイン 15 ペイン定義（`BUILTIN_PANES`）、後方互換エイリアス解決、および外部 DPPA ESM ペインの動的登録レジストリ。
- **`components/GpioPanel.jsx`**: 
  - UIO/GPIOデバイスの入出力ビットピンアレイ（`ngpios` / `xlnx,gpio-width` に応じた 1〜118 チャネル動的表示、未指定時は既定 16 本）を描画するグリッドパネル。
  - 方向レジスタ（`direction_mode` および TRI / GDIR 論理名）に基づき、LED表示（出力）とトグルスイッチ表示（入力・インジェクション対応）を切り替え。
- **`components/UartTerminal.jsx`**: 
  - UARTデバイス（シリアルコンソール）ごとのタブ切り替えとログ出力、およびコマンド送信を行うターミナル。
  - ヘッダー右端に現在のボーレートなどの設定状況を表示（明示的に設定されていない場合は赤色で `Baud: Unconfigured` と警告表示）。
- **`components/RegisterTracer.jsx`**: 
  - 観測対象レジスタの変化履歴を Recharts で可視化した時系列ラインチャート。凡例クリックによる表示トグル・タイムトラベル静止シークをサポート。
- **`components/TransactionLoggerPane.jsx`**: C-Shim アクセストラッカーのミリ秒単位アクセスログとプロトコル違反監視ペイン。
- **`components/CanAnalyzerPane.jsx`**: 仮想 SocketCAN フレーム送受信モニター＆インジェクションペイン。
- **`components/ChaosPanel.jsx`**: 決定論的カオス障害注入・Strict Lockstep 同期設定・マルチコア制御ペイン。
- **`components/HdmiOutput.jsx`**: 
  - 仮想ビデオディスプレイ/HDMIコントローラから出力されるピクセルデータを画面にリアルタイム描画するパネル。
- **`components/GenericPeripheralPane.jsx`**: 
  - PPA 共通ペリフェラルパネル。OLED, 7セグメント, HUB75 RGB LEDマトリクス, SPI ADC 等の制御スライダーや 1:1 実基板ベクター SVG オーバーレイ表示を宣言型マニフェストから自動レンダリング。
- **`components/SdCardPanel.jsx`**: 
  - 仮想SDカードの挿入ステータス監視、ファイル一覧表示、および `/api/sdcard/dump` による Text / HEX プレビュー表示を提供するパネル。
- **`components/DtsVisualizer.jsx`**: 
  - 32-bitハードウェアメモリマップ（デバイス範囲・Unmapped Space Gap・新規IP配置可能空き容量）の統合メモリマップ図、およびOllama AI連携によるDTS診断・解析パネル。
- **`components/Ros2ControlStatusPane.jsx` / `Ros2JointWaveformPane.jsx` / `Ros2TeleopConsolePane.jsx` / `Ros2PoseMap2DPane.jsx`**: `ros2_control` 1kHz ジッター監視・ジョイント波形・手動操縦/E-STOP・AMR 2D オドメトリマップの4連コックピットペイン。
- **`components/PopoutWindow.jsx` / `components/DockHeaderActions.jsx` / `components/MemoryErrorModal.jsx`**: React 19 `createPortal` による別ウィンドウ切り離し（Pop-out）、タブヘッダー操作、Guard Page メモリ違反アラートモーダル。

---

## 3. 開発およびビルドコマンド

本ディレクトリ (`dashboard/client`) 内で以下の npm スクリプトを実行できます。

### 依存関係のインストール
```bash
npm install
```

### 開発用サーバーの起動
ローカルで HMR (Hot Module Replacement) を有効にして開発サーバーを立ち上げます。
```bash
npm run dev
```

### 本番用ビルドの作成
アセットをコンパイル・ミニファイし、`dist/` ディレクトリに出力します。ダッシュボードサーバー (`server.js`) はこの `dist/` ディレクトリの中身を静的ファイルとして配信します。
```bash
npm run build
```

### リンターチェックの実行
ESLint によるコード規約チェックを実行します。
```bash
npm run lint
```
