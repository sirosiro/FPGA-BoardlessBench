# dashboard/ ARCHITECTURE_MANIFEST.md

## Part 1: このマニフェストの取扱説明書 (Guide)

### 1.1 目的 (Purpose)
本マニフェストは、`dashboard/`（Express バックエンドおよび React 19 / Dockview フロントエンド）における非侵襲観測、DPPA 拡張規約、セキュリティ境界、および主要コンポーネント契約を規定する。

### 1.2 憲章の書き方 (Guidelines)
- 抽象原則（Decoupled Observability、Adaptive Discovery、Plugin Isolation）と、API / Context / ペインレジストリの具象仕様を分離して記述する。
- 新規 API やペイン仕様の変更時は、本マニフェストと該当コンポーネントの `@intent:responsibility` を同時に更新する。

### 1.3 リスクと対策 (Risks and Mitigations)
- **外部 ESM ペインの構文破損やサイレントフェイラー**: 事前 `node --check` 検証と `paneRegistry.jsx` の Fail-Fast 表示を必須とする。
- **ホスト本体へのプラグイン具象名混入**: `./scripts/verify_plugin_isolation.sh` で常時検証する。

---

## Part 2: マニフェスト本体 (Content)

## 1. 存在意義 (Core Value)
`dashboard/` は、物理的な計測器（オシロスコープ、ロジックアナライザ、シリアルコンソール）の仮想的な代替を提供し、学習者がハードウェアの内部状態を非侵襲的かつ直感的に把握できる **UX（ユーザー体験）の要** である。

## 2. 設計原則 (Design Principles)

### 2.1 Decoupled Observability (非侵襲・疎結合な観測)
- シミュレーションの実行ループ（Python/RTL）と可視化ループ（Node.js）をプロセスレベルで分離し、UI の描画負荷がハードウェアの論理動作に影響を与えないようにする。
- 観測は主に共有メモリ (SHM) のポーリングを通じて行い、ターゲットの実行を停止させない。定期ポーリングループ（`updateShm`）は完全な Read-Only を徹底し、共有メモリファイルへの定期書き戻しは厳禁とする。
- **`mmap` 共有メモリへの `mtimeMs` キャッシュ禁止**: `/dev/shm/fbb_*` 等の共有メモリは周辺エミュレータから `mmap(MAP_SHARED)` 経由で直接更新されるため、Linux では `st_mtime` が更新されない場合がある。`updatePeripheralShm()` 等では `stat` の `mtimeMs:size` スキップを用いず、内容のバイト差分比較（`Buffer.equals()`）で更新を検知する。

### 2.2 Adaptive Discovery (動的適応)
- ボード構成は `board_manifest.json` を唯一の正解とし、ハードウェア構成の変更（UARTの追加、GPIOビット幅の変更等）を、サーバーの再起動なしに UI へ反映する。
- **実装状況**: `server.js` 内でマニフェストファイルを定期的にポーリング・再ロードすることで、シナリオ切り替えや DTS 変更に即座に追従する動的環境適応を実現している。

### 2.3 Bridge Integration (統合された操作系)
- ログの閲覧だけでなく、UART を介した入力や、マクロによる操作自動化をサポートし、対話的なデバッグを可能にする。

## 3. 主要コンポーネント仕様

### 3.1 Dashboard Backend (`server.js`)
- **責務**: 
    - マニフェストの管理（動的リロード）。
    - SHM の定期監視と WebSocket (Socket.io) へのブロードキャスト（UIO, GPIO, DMA デバイス）。
    - **Register State Tracer**: UIO/GPIO/DMA レジスタ値の変化を検知し、最大500件のスナップショットを履歴として保持・配信。`GET /api/trace-history`、`tracer:subscribe` / `tracer:update` / `tracer:reset` による選択的購読、`register-catalog`（`ghostMetas`）による未宣言レジスタ自動検出、および AI 解析向け汎用トレースエクスポート API (`POST /api/trace-export` → F-BB ルート直下の `fbb_trace.{md,json,csv}`) を提供。
    - **HDMI バイナリ配信・FPS 制御・`evdev` タッチ入力・`ALSA` 音声パイプライン**: `manifest.hdmi_output_path || '/tmp/hdmi_output.bmp'` を非同期 `fs.stat` + `fs.readFile` で監視し、`io.emit('hdmi-frame', Buffer)` で生バイナリ配信（上限 `0〜30` FPS、既定 `20`、`hdmi:config` / `hdmi:set_fps` および `_fbb_pane_state.hdmi.fps` 同期）。クライアント（`HdmiOutput.jsx`）は `Blob` + `URL.createObjectURL` で描画し、最大 2 世代を超えた旧 URL を解放する。マニフェストに `type: "evdev"` デバイスが宣言されている場合のみ、**`Touch: OFF / ON`**（既定 `OFF`、`_fbb_pane_state.hdmi.touch` でシナリオ別オプトイン可、`SYNC_HDMI_TOUCH` 同期）を表示し、`objectFit: 'contain'` のレターボックスを除いた実画像領域内の正規化座標 `{ type, nx, ny, pressed }` を `socket.emit('input:evdev', ...)` 経由でバックエンドへ送信する。`server.js` はこれを Linux 標準の 24 バイト `struct input_event`（`EV_ABS` / `EV_KEY(BTN_TOUCH)` / `EV_SYN(SYN_REPORT)`）へ変換して `/tmp/fbb_evdev_<eventN>` FIFO へ書き込み、FW 側が `/dev/input/event*` から直接 `read()` / `poll()` する単一経路に統一している（DPPA 向けの旧 `hdmiPointer` / `SYNC_HDMI_POINTER` は廃止）。また、マニフェストに `type: "alsa"` デバイスが宣言されている場合、`server.js` は `/tmp/fbb_alsa_<name>` FIFO を非同期読取してバイナリ **`audio:pcm`** を配信し、`.stats` サイドカーから **`audio:stats`**（`xrun`, `buffered_frames` 等）をブロードキャストする。クライアント（`DashboardContext.jsx`）はインライン Blob `AudioWorklet`（`fbb-pcm-player` リングバッファ、枯渇時無音挿入）で再生し、`server.js` 側では FIFO 読取時の部分フレーム再結合（`alsaRemainders`）と FW 再起動検知（`appl_ptr < prevAppl` → `restarted: true`、残余フレーム破棄および `AudioWorklet` / 参照リセット）を行う。**`Audio: OFF / ON`**（既定 `OFF`、`hasAlsa || hdmiAudioDeclared` 時のみ表示、`SYNC_HDMI_AUDIO` / `SYNC_HDMI_AUDIO_DECLARED` 同期）および `lastAudioPcmRef` / `lastRenderedAudioRef`（仮想 DAC 実出力の `~30 Hz` 非侵襲 Ref スナップショット、`renderTime`・`outputContextTime`・`baseLatencyMs`・`outputLatencyMs`・`timestampDeltaMs` 含む）/ `audioStats` / `audioPlayerStats`（ブラウザ再生側の `avail`, `primed`, `underruns`, `trims`, `drops`, `sampleRate`, `baseLatencyMs`, `outputLatencyMs`, `timestampDeltaMs`）を外部 DPPA プラグインへ公開する（非対応シナリオでは `Touch` / `Audio` の双方を非表示に統一）。
    - **DTS AI 診断 API (`POST /api/dts/diagnose`)**: Ollama 純正 `/api/chat`（`think: false`, `format: 'json'`, `keep_alive: '30m'`, `num_ctx: 8192`, `temperature: 0.1`, 15s タイムアウト、既定 `qwen3:8b`）を呼び出し、未接続・エラー時は静的フォールバック JSON を返却する。
    - **汎用ローカル AI ブリッジ API (`GET /api/ai/status`, `POST /api/ai/chat`)**: Ollama `/api/tags` 疎通確認（優先順 `qwen3` > `coder` > `gemma4` > `deepseek`）および `/api/chat` プロキシ（NDJSON ストリーミング/非ストリーミング両対応、任意の `think` / `keep_alive` 透過転送対応、最大 50 ターン・512KB・120s タイムアウト、切断時キャンセル）。
    - **DPPA 動的外部ペイン配信 API (`GET /api/plugins/panes`, `GET /api/plugins/panes/:pluginId/:filename`)**: `<scenario_dir>/panes`、`<project_root>/.fbb/panes`、`~/.fbb/panes`、`~/.fbb/plugins/*/{pane,panes}` の 4 系統を探索し、エントリおよび同階層ヘルパーモジュール（`/^[A-Za-z0-9._-]+\.(?:js|mjs)$/`）を `realpathSync` 境界検証付きで `application/javascript` 配信。`GET /api/plugins/panes` は `fbb-plugin.json` から抽出した汎用メタデータ（`source`, `pluginId`, `pluginName`, `pluginVersion`, `isActiveScenario`、`realpathSync` で現在シナリオとの包含関係を判定）を後方互換で付与し、`pane.json` 未配置時は `fbb-plugin.json` の `panes[].title` をフォールバック参照する。
    - フロントエンドからの **GPIO インジェクション**（トグル操作）のリクエストを、対象オフセットへの 4 バイト局所アトミック書き込み（`pwrite`）により SHM へ非侵襲的に反映（他レジスタへの競合・破壊を防止）。
    - **UART ブリッジ統合**: PTY <-> TCP (Port 2000~) の中継、外部ポート (Port 3000~) プロキシ、`server.js` 側 **5,000 文字**キャッシュ（`uartLogs`、なお 64KB リングバッファは `src/controller/vlogic_controller.py` が保持）、および子プロセスへの `VFPGA_INTERACTIVE=1` 環境変数透過伝播。
    - **マルチコア＆RTLシミュレータ・ライフサイクル管理 API**: 実行中のプロセス（Aコア `test_bin` / Mコア `remoteproc*` / RTL シミュレータ `vfpga_sim`）を `/tmp/fbb_app.pid`・`remoteproc*/pid`・`/tmp/fbb_sim.pid` および非同期 `pgrep` によって自動検知 (`GET /api/scenario/status`)。選択対象ごとの停止 (`POST /api/scenario/stop`)、起動 (`POST /api/scenario/start`)、および再起動 (`POST /api/scenario/restart`) を提供する。RTL 停止時は `vfpga.vcd` を安全にクローズするため `SIGTERM` を優先送信し（未終了時のみ `SIGKILL`）、全コア停止状態からの RTL 起動/再起動時は SHM の同一 inode を維持したままゼロ上書き初期化してから最新 `FBB_CHAOS_*` 環境変数付きで `vfpga_sim` を再起動し、RTL カウンタと `AxiStallEngine` 設定を完全に初期化する（FW のみ再起動時は SHM を保持）。
    - **カオス・エンジン・ログ監視**: `/tmp/fbb_chaos_injection.log` をポーリング監視し、発生した障害イベントを WebSocket (`scenario:chaos_event`) 経由でフロントエンドへ即時配信。
    - **レイアウト永続化 API**: シナリオフォルダの `fbb_layout.json`（またはスクリーン指定時は `fbb_layout_${screen}.json`）を通じてレイアウト情報をロード (`GET /api/layout?screen=...`) および保存 (`POST /api/layout?screen=...`) するエンドポイントを提供。
    - **汎用 SHM バイナリ I/O API (`GET /api/shm/read`, `POST /api/shm/write`)**: マニフェスト宣言済みの `uio` / `gpio` / `dma` / `udmabuf` 共有メモリ領域に対して、生バイト列の Pull 型読み出し（`application/octet-stream`, `Cache-Control: no-store`）および Base64 バイナリ書き込みを提供する汎用エンドポイント。宣言済みデバイス名のみ許可し、サイズ上限（`1 MiB`）・オフセット境界検証を実施する。**拡張時の禁止事項と境界条件は [Section 3.14](#314-汎用-shm-バイナリ-io-api-境界ガードレール規約-generic-shm-binary-readwrite-boundary--guardrail-protocol) を厳守すること**。
    - **シナリオファイル安全アクセス API (Generic Script Bridge)**: 実行中シナリオフォルダ内のスクリプト・ソースファイル（読取は `.py`, `.c`, `.h`, `.cpp`, `.hpp`, `.dts`, `.dtsi`, `.json`, `.txt`, `.md`, `.sh`, `.v`, `.sv` — `ALLOWED_SCENARIO_FILE_EXTENSIONS`、書込は `.sh` を除外した `WRITABLE_SCENARIO_FILE_EXTENSIONS`）を Web エディタから直接参照・編集・復元するためのセキュアなエンドポイント (`GET /api/scenario/file?name=...`, `POST /api/scenario/file`) を提供。パストラバーサル防止 (`..` / 絶対パス / NULL バイト遮断)、`fs.realpathSync()` によるシンボリックリンク脱出防御、サンドボックス境界防衛、キャッシュ無効化ヘッダー (`no-store`)、および拡張子ホワイトリスト検証を内蔵。
    - **API・WebSocket セキュリティ境界**: Express / Socket.IO の CORS を `localhost` / `127.0.0.1` / `[::1]`（および環境変数 `FBB_CORS_ORIGINS`）に制限（バインドは `FBB_BIND_HOST`、既定 `0.0.0.0` で Docker ポートフォワードを維持）。`GET /api/file` は `/tmp/`・`/dev/shm/` 配下の非隠し通常 `.json`（`realpathSync` 検証・上限 16MB）、`GET /api/sdcard/dump` は `realpathSync`・境界プレフィックス検証・通常ファイル限定・上限 2MB、`peripheral:action` は `shm_file` 正規表現（`^[A-Za-z0-9._-]{1,64}$`）・`/dev/shm/` 閉じ込め・`lstatSync` 通常ファイル確認・`shm_offset`（`0..65534`）・`rawVal`（`0..65535`）クランプ・`finally` での `fd` クローズを適用。
- **データ構造**:
    - `shmBuffer`: SHM ファイルのメモリマッピング。
    - `traceHistory`: レジスタ状態の時系列スナップショット配列。
    - `uartConnections`: アクティブな UART ブリッジへの TCP ソケット。
    - `currentChaosConfig`: カオス障害注入の動作状態（既定: `enabled: false`, `mode: 'off'`, `rate: 0.20`）・シード値・障害率・対象ペリフェラル辞書。

### 3.2 Dashboard Frontend (React)
- **技術スタック**: Vite + React 19 + Lucide-react (Icons) + Socket.io-client + **recharts** (Charting) + **three** (3D 描画) + **dockview-react** (Docking Layout)。
- **アーキテクチャ特徴**:
    - **DPPA (Dashboard Pane Plugin Architecture)**: `paneRegistry.jsx` を介した宣言的ペイン管理機構。ペインの実装・定義と Dockview ウィンドウマネージャー（`App.jsx`）を完全疎結合化。
    - **ハイブリッド・マルチスクリーン & 同一ウィンドウ最大化 (Maximize / Pop-out & Multi-Screen Cockpit)**: Dockview のタブ右上に **同一ウィンドウ内最大化 / 復帰ボタン**（`group.api.maximize()` / `group.api.exitMaximized()`、`Esc` 復帰対応、単一モニタ環境で親タブのバックグラウンド・スロットリングを発生させずに全画面表示可能）と「Pop out to separate window」アクションを統合。全ペイン（組込・外部 DPPA プラグイン共通）は **`PersistentPanelHost.jsx` の永続ポータルホスト方式**（パネル ID ごとの `hostDiv` へ 1 度だけ `createPortal` マウントし、Dockview スロット ↔ `PopoutWindow` 間で DOM ノードのみを `adoptNode` / `appendChild` 移動、遷移中は非表示退避コンテナで保持）により描画されるため、ドッキング解除／再ドッキング時に React ツリーをアンマウントせず、各ペインのローカル状態（拡大率・スクロール位置・選択中のローカル動画/ファイルハンドル等）を個別回避コードなしで完全保持する（破棄・アンマウントは `×` ボタンによる明示クローズ時および `Reset Layout` 時のみ `onDidRemovePanel` 経由で実行）。加えて `BroadcastChannel` による画面間ステート同期、および URL クエリ `?screen=<id>` / `?pane=<id>` によるモニタ別レイアウト永続化・単体全画面表示に対応。
    - **Chaos & Multi-Core Lifecycle Panel (`ChaosPanel`)**: シナリオ内の各実行要素（Aコア `test_bin` / Mコア `remoteproc*` / RTL シミュレータ `vfpga_sim`）の稼働状態表示と個別選択 Start/Stop/Restart（`vfpga_sim` はデフォルト選択 ON で一括停止・コールド再起動を既定とし、チェックを外せば FW 単独リセット検証も可能。`Fixed Seed` 時に `RTL Simulator` 未選択で再起動する場合は PRNG 状態残留を防ぐ警告ガードを表示）、シード指定モード（Off / Random / Fixed）、シード再ロール（Reroll）、Plant-in-the-Loop 厳密ステップ同期（`Strict Lockstep (Commit Sync)`、`FBB_PLANT_SYNC_MODE=commit`）トグル、CLI 再現用コマンド（`bin/fbb test <scn> --chaos --seed=<seed> --chaos-rate=<rate>` 等）のワンクリックコピー、障害率スライダー（**1〜100%**、0% 相当は `Off` モード）、ペリフェラル・インターフェース別（I2C, SPI, UIO, CAN, CDMA, AXIバス競合・メモリストール, Plant I/O ビット反転 `plant_bitflip`）障害有効化チェックボックス、および AXI 可変ストールサイクル範囲（Min〜Max サイクル）指定を統合した高機能検証ペイン。また、右側の実行ログ・障害フィード（`Scenario Execution & Injected Fault Feed`）は省スペース化のため初期状態で折りたたまれ、ヘッダーの `Feed` ボタンから必要な時に展開・格納できる（折りたたみ中もログと障害件数バッジはバックグラウンドで更新）。
    - **Register Monitor**: デバイス（モジュール）ごとにアコーディオンパネルで展開・折りたたみ可能にグルーピング表示。個別レジスタの「Trace」チェックボックスに加え、デバイスヘッダーおよびサブグループヘッダーの一括 `✓ Traced` / `Trace` トグルボタンにより、Tracerでの描画および凡例の動的フィルタリングを双方向同期。タイムトラベル中は過去スナップショットの値をシアン色で強調表示し、実機への誤操作を防ぐ安全インターロック（Read-Only ロック）を適用。
    - **GPIO / Pin Array**: GPIO をグリッド表示し、マニフェスト経由で配信される方向モード属性（`direction_mode`: `active_low_input` / `active_high_input`）や複数チャネル構成（DATA/TRI, DATA2/TRI2 等）に基づき LED（出力）とトグルスイッチ（入力）を完全なデータ駆動（SoC非依存）で動的に切り替えて描画。タイムトラベル中は過去のピン点灯状態を復元し、入力トグルを自動無効化。
    - **GTR / DTS Visualizer & AI Diagnostics**: 32-bit物理アドレス空間全体を一括俯瞰する「一体型メモリマップダイアグラム」を表示。マップ上の各デバイスブロックをクリックで直下にインライン展開し、アラインメント・レジスタ・プロパティを詳細確認可能。デバイス間の未割り当て空間（Unmapped Space Gap）をシックなグレーのパターン領域として可視化し、新規IP用空き容量バッファを提示。さらに Ollama LLM / CIP プロンプトと連動した「AI Smart GTR/DTS Check」により、コンパイルエラーの自然言語解説と推奨Fix Diffを提示。
    - **Register State Tracer**: レジスタの変化履歴を正規化表示し、微小な変化も可視化。Zero-Center（ゼロ中央50%基準）、Signed（2の補数符号付き自動レンジ）、Unsigned（絶対値0〜4.29G）のモード切替をサポート。波形上のクリック／なぞりドラッグによるタイムトラベル静止シーク、オシロスコープ式時間軸スパン切替（50pt / 100pt / 250pt / All）、キーボード左右キー（◄/►）コマ送り/コマ戻し、および別ウィンドウを含む 3D Orbit Viewer / 全計器との連動に対応。
    - **IDE-style Docking Layout (Dockview)**: VS Code互換のドッキングレイアウトを採用。パネルのドラッグ＆ドロップによる分割・結合・タブ化・フローティング化をネイティブサポートし、UI全体の配置リセット機能（Reset Layout）も完備。レガシーな手動リサイズコードを撤去し、高精度なリサイズ体験を提供。
    - **Generic Peripheral View (PPA 共通レンダリング対応)**: 公式・サードパーティを問わず全ペリフェラルプラグインを 100% 均一に扱う汎用ビューペイン。`fbb-plugin.json` 内で指定されたベクターグラフィック `board.svg` を `sanitizeSvgMarkup()` で XSS サニタイズした上で解像度低下ゼロ（500%+ 拡大耐性）でレンダリングし、その上にリアルタイムフレームバッファ（Canvas Stream）やセンサー制御スライダー等を自動オーバーレイ描画。ペリフェラル非接続時は特定機器に偏らないスタイリッシュな **`NO ACTIVE PERIPHERAL CONNECTED` (スタンバイ画面)** を表示。
    - **レイアウト状態の保存・復元と個別ペイン追加機能**: 起動時に自動でサーバーからシナリオ別レイアウトを読み込み復元し、ヘッダーの「Save Layout」ボタンから現在の配置状態および汎用ペイン表示状態（`_fbb_pane_state.panes` を含む外部 DPPA ペイン固有のカメラ・表示設定、`_fbb_pane_state.chaos` による Chaos & Fault Injection 設定（モード・シード・障害率・対象インターフェース・AXI ストール範囲・Strict Lockstep 同期モード）、`_fbb_pane_state.addPaneMenu.expandedGroups` による `+ Add Pane` アコーディオンの展開状態、ならびに `_fbb_pane_state.hdmi.fps` / `_fbb_pane_state.hdmi.touch` / `_fbb_pane_state.hdmi.audio` による HDMI ストリーム配信 FPS 上限・タッチ入力・音声出力トグルの設定）を保存・復元可能（バックエンドの `currentChaosConfig` / `hdmiTargetFps` とも双方向同期）。さらに **`+ Add Pane`** ドロップダウンメニューでは、フィルタ検索ボックス付きの 2 階層アコーディオン UI（`Built-in` / `Local / Scenario` / `Plugins`）として組込カテゴリとインストール済みプラグインを分離表示し、未保存時は「現在シナリオが属するプラグインのみ展開、組込ペイン／組込アドオン（`Add-ons & Robotics`）は使用中またはコアシナリオ時のみ自動展開」の既定動作を行う。

## 3.3 UIレイアウトライブラリ選定意思決定ログ (UI Layout Library Decision Log)
F-BBのダッシュボード刷新にあたり、3つの選択肢（GoldenLayout, FlexLayout-React, Dockview）を比較・検討し、**Dockview**を採用しました。

#### 比較・評価のまとめ:
1. **GoldenLayout (評価: B - 非推奨)**:
   - *メリット*: 定番であり、ポップアウト（別ウィンドウ化）機能が強力。
   - *デメリット*: Vanilla JS向けコアのためReact 19と描画競合を起こしやすく、jQuery依存脱却の過程でバグが多く残っている。
2. **FlexLayout-React (評価: A- - 堅牢性重視)**:
   - *メリット*: 金融取引ツールでの実績が豊富。React専用設計で状態同期が完璧、堅牢で安定。
   - *デメリット*: デザインや操作性が少しクラシックであり、柔軟なアニメーションやVS Codeライクな直感性は劣る。
3. **Dockview (評価: A+ - 将来性・デザイン重視 / 採用)**:
   - *メリット*: HTML5のドラッグ＆ドロップAPIベースで、VS Codeとほぼ同等の非常に滑らかで洗練されたUXを実現。Vite + React 19のモダン環境に公式サポート。
   - *デメリット*: 比較的新しいライブラリであるため、超長期の枯れた安定性ではFlexLayoutに劣る。

#### 採用理由と将来へのトレードオフ:
F-BBは個人開発および教育的意義（お勉強）を持つプロダクトであり、「物理開発をソフトウェアに変革する」というモダンかつ先進的なコンセプトを掲げています。そのため、カチッとした堅牢性（FlexLayout）よりも、**VS Codeと同一の使用感・未来的なデザイン性（Dockview）がもたらす開発体験（DX）と学習のモチベーション**を最優先としました。
将来的にプロダクトのエンタープライズ化などで絶対的な堅牢性が求められる場合、またはReactの状態同期の完全性を高める場合は、コンポーネント構成はコンテキスト（`DashboardContext`）を介して既に抽象化・分離されているため、ドックのラッパー部分を **FlexLayout-React** へ移行するトレードオフが検討可能です。

## 3.4 複数UART外部接続方式の選定意思決定ログ (Multi-UART Connection Decision Log)
シリアルポート（UART）にTera Term等の外部ターミナルクライアントから直接接続しつつ、Webダッシュボード側でも通信内容を同時監視（スニッフィング）する要件に対し、2つのアーキテクチャ案を比較・検討し、**案B（Node.jsプロキシ方式）** を採用しました。

### 比較・評価のまとめ:
1. **案A (Pythonバックエンド・マルチキャスト方式)**:
   - *仕組み*: Python側のシリアルブリッジ (`vlogic_controller.py`) がマルチキャストサーバーとなり、Node.jsダッシュボードと外部のTelnetクライアントの双方向接続を同時に直接受け付けてブロードキャストする。
   - *メリット*: データフローの仲介者が減り、データレイテンシやNode.js側の負荷が軽減される。
   - *デメリット*: Pythonのソケット実装が複雑化し、シミュレーション側の論理動作に通信同期のオーバーヘッドや通信エラーによるブロックリスク（非侵襲性の破壊）が生じる。
2. **案B (Node.jsミドルウェア・TCPプロキシ方式 / 採用)**:
   - *仕組み*: Python側は従来のシンプルな「1ポート対1接続」を維持。Node.js (`server.js`) が外部接続ポート（`3000`/`3001`など）をリッスンするTCPサーバーとして仲介し、外部の入力データをPythonソケットへパイピングしつつ、送受信内容をWebSocket経由でブラウザへブロードキャストする。
   - *メリット*:
     - **疎結合の維持**: シミュレーション側の制御ループ (Python) は通信の複雑さから隔離され、リアルタイム性が侵されない。
     - **ダッシュボード側の機能強化**: 接続時のログ再生（リプレイ）やダッシュボード入力のエコーバック（画面同期）など、ユーザーのデバッグ体験をNode.js側で柔軟にカスタマイズ・実装できる。
     - *デメリット*: Node.jsサーバーがデータ中継のオーバーヘッドを背負う。

### 採用理由と将来へのトレードオフ:
F-BBの設計原則である **「Decoupled Observability (非侵襲・疎結合な観測)」** を守るため、通信の多重化や画面同期といった「プレゼンテーション層に近い複雑さ」はシミュレーションエンジン（Python/RTL）に持ち込まず、ミドルウェアである Node.js（`server.js`）にすべて引き受けさせるべきであると判断しました。
Node.js 側のメモリやCPUのオーバーヘッドは、組み込みデバッグ用途のシリアルデータ通信（数Kbps〜数十Kbps程度）においては無視できるほど軽微であり、アーキテクチャのクリーンさとデバッグ機能の柔軟性というメリットが大幅に勝るため、案Bを採用としました。

## 3.5 GPIO レジスタマッピングと入出力分離アーキテクチャ防護規約 (GPIO Critical Section Guard Protocol)

GPIO の方向判定およびデータレジスタ特定ロジック（`GpioPanel.jsx` / `server.js`）は、過去の歴史の中で類似のエンバグが3回発生した**最重要クリティカルセクション**である。今後の開発や AI エージェントによるリファクタリングにおいて、以下の不変条件（Invariants）を厳格に順守すること。

### 過去 3 回のエンバグの教訓 (Historical Context)
1. **第 1 世代 (SoC 固有ハードコード)**: NXP 専用のレジスタ名 `PDIR` / `PDOR` を UI に直書きしていたため、Zynq 以外の多様な SoC への拡張性を損なっていた。
2. **第 2 世代 (不完全なパターンマッチング)**: 汎用化を狙って `r.name.includes('IN')` に書き換えたが、NXP の `PDIR`（Port Data **I**nput **R**egister）には連続した `"IN"` が含まれないためマッチ失敗。`dataInReg` が常に出力レジスタ `PDOR` にフォールバックする潜在バグが発生。
3. **第 3 世代 (無差別な全体上書きバグによるマスキングと局所化での顕在化)**: 旧 `server.js` が共有メモリ全体をファイルへ定期強制上書きしていたため、`forEach` で `PDIR` にも偶然ビットが書き込まれて動いていた。DMA 破壊防止のため 4 バイト局所アトミック書き込み（`pwrite`）へ改善した際、UI が誤要求していた `PDOR` にのみ書き込まれ、FW（`imx_hal.cpp`）が監視する `PDIR` に値が届かなくなる問題として顕在化した。

### アーキテクチャ不変条件 (Invariants & Protocols)
- **Single Source of Truth (DTS 駆動)**:
  - 単一レジスタ構成（Zynq 等）: DTS では `"DATA @ 0x00"` と定義。
  - 入出力分離型構成（i.MX95 等）: DTS の括弧記法を用いて `"PDOR(DATA_OUT) @ 0x00"`, `"PDIR(DATA_IN) @ 0x04"` と論理名を明示的に宣言する。
  - 方向極性反転: DTS で `"PDDR(INV_TRI) @ 0x08"` と定義し、RTL ではなく UI 側でアクティブローとして解釈する。
- **UI のレジスタ特定責務 (`GpioPanel.jsx`)**:
  - `dataOutReg`: 論理名 `DATA_OUT`、または業界標準命名（`OUT`, `ODR`, `DOUT`）を優先。
  - `dataInReg`: 論理名 `DATA_IN`、または業界標準命名（`IN`, `IDR`, `DIN`）を優先。
  - **ピン操作時の契約**: 入力ピンのトグル操作（`handleGpioToggle`）では、必ず `dataInReg.name` を引数としてバックエンドへ渡すこと。絶対に出力レジスタ名を渡してはならない。
- **バックエンドの局所書き込み責務 (`server.js`)**:
  - `injectGpioPin` は対象オフセットの 4 バイトのみを局所更新する。
  - レジスタ特定時は、入力レジスタ（`DATA_IN`, `IN`, `IDR`, `DIN`）を優先して解決し、ファームウェアのポーリング先へ確実に値を伝達すること。

## 3.6 DPPA (Dashboard Pane Plugin Architecture) およびハイブリッド・マルチスクリーン選定意思決定ログ (DPPA & Multi-Screen Architecture Decision Log)

### 1. 背景と課題 (Why)
- **密結合の技術的負債**:
  - レガシーな `App.jsx` は、全ペインのコンポーネント（RegisterMonitor, GpioPanel, TracerPanel, UartPanel, DtsVisualizerPanel, ChaosPanel, GenericPeripheralPane）、アイコン（Lucide）、メニュー構造、Dockviewコンポーネント辞書を直接内部で抱え込んでいた。
  - ペインが1つ追加・変更されるたびに、`App.jsx` のインポート文、メニューカテゴリ配列、Dockview初期化ブロックを修正する必要があり、開放閉鎖原則（OCP: Open-Closed Principle）に著しく違反していた。
- **単一画面（シングルモニタ）の手狭さ**:
  - 物理FPGAボードの代替として高機能化するにつれ、シリアルコンソール（UART1/2）、波形ロジックアナライザ（Tracer）、レジスタ監視、メモリマップ（DTS）、カオス注入パネル、ペリフェラルビューとペイン数が倍増。
  - 複数モニタを持つ開発者が「1画面に全ペインを詰め込む」ことを強いられ、作業領域が圧迫されていた。

### 2. バックエンド PPA (ADR #005) とフロントエンド DPPA の設計思想的一致
- バックエンド側では、ADR #005（Peripheral Plugin Architecture）により、特定ペリフェラルの知識をコア（`vlogic_controller.py`）から排除し、`fbb-plugin.json` による自動探索と動的マッピングを実現した。
- 今回のフロントエンド刷新では、このプラグイン指向の設計原則をUI層へ水平展開し、**DPPA (Dashboard Pane Plugin Architecture)** を確立した。
- `App.jsx` を純粋な「Docking Window Manager & Layout Coordinator」へと責務を絞り込み、ペインの定義・カテゴリ・アイコン・ファクトリを宣言的レジストリ（`paneRegistry.jsx`）へと移譲した。

### 3. マルチスクリーン構成の比較と選定
1. **案A: Electron / Tauri 等のネイティブデスクトップアプリ化 (評価: C - 不採用)**:
   - *理由*: Docker コンテナ開発および「Web標準・ブラウザだけで即動く」という F-BB の根本設計原則（Decoupled Observability & Zero-Install）を破壊する。クロスプラットフォームのビルドやインストールの手間を学習者に強要する。
2. **案B: 単純な複数タブ/独立URLルーティング方式 (評価: B - 不採用)**:
   - *理由*: 各タブが独立したSocket.io接続とReactステートを持つため、状態同期が取れず、メインウィンドウからの「ワンクリック切り離し（Pop-out）」や「再格納（Re-dock）」というシームレスなDXが実現できない。
3. **案C: Web標準ハイブリッド・マルチスクリーン（React 19 `createPortal` + `BroadcastChannel` / 評価: A+ - 採用）**:
   - *仕組み*:
     - **動的 Pop-out (子ウィンドウ化)**: Dockview の各タブ右上に配置された「Pop-out」ボタンをクリックすると、`window.open` で新規ウィンドウを生成し、React 19 の `createPortal` を介して親ウィンドウのコンポーネントツリーから透過的に子ウィンドウのDOMへ描画。親のスタイル（CSS/ダークテーマ）を自動複製し、子ウィンドウを閉じれば親Dockviewの元位置へ自動リドック。
     - **URL クエリパラメータによるモニタ別コックピット化 (`?screen=<id>`)**: サブモニタ専用のブラウザウィンドウで `http://localhost:8080/?screen=monitor2` を開くことで、モニタごとに独立したレイアウトファイル（`fbb_layout_monitor2.json`）を永続化・ロード可能。
     - **単体ペイン全画面ビュー (`?pane=<id>`)**: プロジェクター投影や専用モニタ全画面化向けに、Dockview ヘッダーのない単一ペイン全画面モード（例: `?pane=peripheral_ssd1306`）を提供。
     - **サーバーレス画面間同期 (`BroadcastChannel`)**: 複数画面間でUI設定（Tracerの非表示キー等）を共有するため、サーバーを介さずブラウザ標準の `BroadcastChannel('fbb_dashboard_sync')` を使用。

### 4. 各ソースコードの役割と責務 (Source File Roles & Responsibilities)
- **`dashboard/client/src/panes/paneRegistry.jsx`**:
  - 宣言的ペインレジストリ。`PANE_CATEGORIES` および `BUILTIN_PANES` で全ペインのメタデータ（`id`, `title`, `category`, `icon`, `component`, `defaultParams`, および必要時 `multiInstance`）を一元定義。
  - `getPaneDefinition(id)`: エイリアス解決を含むペイン定義取得。
  - `getGroupedPanesForMenu(manifest)` / `getHierarchicalPanesForMenu(manifest)` / `computeDefaultAddPaneExpanded(hierarchy, openComponentIds)`: メニュー用ツリーの動的抽出（後方互換配列および `Built-in` / `Local / Scenario` / `Plugins` 階層構造、ならびに既定展開状態の算出）。
  - `getDockviewComponentsMap()`: Dockview 用コンポーネントマップの自動生成。
  - `registerCustomPane(descriptor)` / `loadExternalPanes(onLoaded)`: アドオン・外部 ESM ペインの動的登録・読み込みフック。
- **`dashboard/client/src/components/PopoutWindow.jsx`**:
  - React 19 `createPortal` によるマルチウィンドウポータルマネージャー。親の `<style>` / `<link>` の子ウィンドウへの完全同期、ダークテーマのクラス伝播、ヘッダーの「Re-dock to Main Window」ボタンおよび `beforeunload` での親Dockviewへの自動リドック処理をカプセル化。
- **`dashboard/client/src/components/DockHeaderActions.jsx`**:
  - Dockview の `rightHeaderActionsComponent` にマウントされるタブヘッダー拡張。現在アクティブなタブを検出し、VS Code 風の同一ウィンドウ内最大化 / 復帰ボタン（`group.api.maximize()` / `group.api.exitMaximized()`、`Esc` 復帰）および「Pop out to separate window」アイコンボタンを表示。
- **`dashboard/client/src/components/DashboardContext.jsx`**:
  - WebSocket（Socket.io）および共有メモリ状態のマスタープロバイダー（`DashboardProvider` / `TelemetryProvider` / `RegistersProvider` の 3-Context 分離構成、詳細は §3.9）。`BroadcastChannel('fbb_dashboard_sync')` を内包し、別ウィンドウとして開かれた複数画面間でのUI状態（非表示トレースキー等）のゼロレイテンシ同期を仲介。
- **`dashboard/client/src/App.jsx`**:
  - ペインの実装詳細から完全に切り離された「純粋なドッキング・ウィンドウマネージャー」。レジストリからの情報に基づき、Dockview のレイアウト制御、`PersistentPanelHost.jsx` を介した永続ポータル管理、ポップアウト状態管理（`poppedOutPanels`）、検索フィルタ付き 2 階層アコーディオンの `+ Add Pane` メニュー、URLクエリパラメータ（`?screen=`, `?pane=`）の解釈、およびレイアウト保存/復元を統括。
- **`dashboard/server.js`**:
  - `GET /api/layout` および `POST /api/layout` で `?screen=<id>` クエリパラメータを受け付け、`fbb_layout_${screen}.json` の永続化をサポート（デフォルト時は従来の `fbb_layout.json` を維持し完全な下位互換性を担保）。

### 5. 狙いと効用 (Benefits & Impact)
- **開放閉鎖原則 (OCP) の完全遵守**: 新規ペイン（P02のROS 2 AMR Nav2 Map等）を追加する際、`App.jsx` の修正は一切不要。`paneRegistry.jsx` に1エントリ追加するだけで、メニュー・Dockview・ポップアウト・個別URLの全機能が自動的に有効化される。
- **マルチモニタ作業効率の大幅向上**: シリアルコンソールや波形トレーサー、ペリフェラルモニタを物理的な別モニタへ切り離し、メイン画面のドッキングレイアウトと並行して広々とデバッグ可能。
- **軽量・追加インストール不要**: 外部ネイティブアプリのインストールが不要で、Dockerコンテナ環境およびブラウザのWeb標準機能のみで完結。

## 3.7 WebSocket ネイティブ接続固定とテレメトリ同期選定意思決定ログ (WebSocket Native Transport & Telemetry Sync Decision Log)

### 1. 背景と課題 (Why)
- **仮想化環境・クロスプラットフォームでのハンドシェイク遅延**:
  - Windows (WSL2 / Docker Desktop) および macOS (Docker Desktop / OrbStack) 環境において、Socket.IO のデフォルト動作（HTTP Long-Polling で開始し、後から WebSocket にアップグレードする方式）により、多段プロキシでのハンドシェイク停滞や約5秒のタイムアウト遅延が発生していた。
  - これにより、ロボット走行中に通信が約5秒停止し、復帰時に座標が直線ワープして描画される不具合が生じた。
- **クライアント接続順序による画面未初期化**:
  - シミュレータが先に起動した後にブラウザを後から開いた場合、最新テレメトリが自動送信されず、画面が静止したままに見える問題が存在した。

### 2. 決定事項 (Decisions)
1. **ネイティブ WebSocket トランスポートの明示固定 (`transports: ['websocket']`)**:
   - `DashboardContext.jsx` において、最初から WebSocket のみでハンドシェイクを行うよう明示。
   - macOS (Safari/Chrome)、Windows (Edge/Chrome)、Linux いずれのモダンブラウザでも 100% ネイティブサポートされており、Polling アップグレードに伴う 5秒遅延を根本排除。
2. **初期接続時のテレメトリ即時配信 (In-Memory Telemetry Replay)**:
   - `server.js` 側で最新のテレメトリ（`/tmp/fbb_scenario_telemetry.json`, `/tmp/fbb_telemetry.json`, `/tmp/fbb_amr_telemetry.json`）をメモリキャッシュし、新規ソケット接続イベント（`io.on('connection')`）内で即座にクライアントへプッシュ配信。
   - 後からブラウザを開いた場合や、ページリロード時でも、即座に最新のロボット姿勢・波形が初期表示される一貫性を担保。
3. **コア探索 (`execSync`) の非同期キャッシュ化**:
   - `getDiscoveredCores()` 内で同期的に `pgrep` を実行していた処理を、500ms 周期の非同期ポーリング（`exec`）＋インメモリキャッシュへと移行し、Node.js イベントループの健全性と低ジッター性を保証。

## 3.8 DPPA 動的外部ペインの検証プロトコルと Fail-Fast UI 防護規約 (DPPA Plugin Invariants & Fail-Fast Protocols)

DPPA（Dashboard Pane Plugin Architecture）における動的外部 ESM ペイン（`<scenario>/panes/` や `~/.fbb/panes/`）は、Vite バンドルをバイパスしてブラウザの動的 `import()` で実行時ロードされる「Zero-Rebuild」特性を持つ。この特性ゆえに、ビルド時検証の死角が生じやすいため、以下の不変条件（Invariants）と防護プロトコルを厳格に順守すること。

### 過去のエンバグの教訓 (Historical Context: 2026-10-13)
1. **ビルド検証のすり抜け**: Python 側の `py_compile` や本体の `npm run build` は正常終了していたが、外部 ESM ペインは Vite のバンドル対象外（`/* @vite-ignore */`）であるため、JavaScript 構文エラー（SyntaxError）が CI・ビルドを完全に素通りして出荷された。
2. **文字列パッチによる構文破壊**: スクリプトによる自動置換時、テンプレートリテラル内の角括弧（`[`）に誤マッチし、文字列の内部に React 要素コードが混入して SyntaxError を引き起こした。
3. **サイレントフェイラー（エラー通知なしの異常終了）の隠蔽**: `paneRegistry.jsx` の Proxy フォールバックが、動的インポート失敗時にも単に `Loading {title}...` を表示し続けたため、エラーが「読み込み中」として隠蔽され、障害原因の早期特定が阻害された。

### アーキテクチャ不変条件 (Invariants & Protocols)
- **1. 動的外部ペインの独立静的検証義務 (Validation Invariant)**:
  - 外部ペインコード（`panes/*/index.js`）を新規作成・修正・マイグレーションする際は、コミットおよびスクリプト適用前に、Node.js の構文チェッカー（`node --input-type=module --check < file.js`）に加えて ESLint `no-undef`（未定義変数の静的検出）をパスし、さらに UI ロジック変更時はブラウザでの実描画確認（`Dashboard Render Exception` およびコンソールエラー 0 件）を実施することを必須とする。未検証コードの配置は厳禁とする。
- **2. Fail-Fast UI エラーバウンダリ契約 (Error Boundary Contract)**:
  - プラグインの動的ロード失敗時（SyntaxError, ネットワークエラー, APIバージョン不整合等）、`paneRegistry.jsx` は決して `Loading...` を返し続けてはならない。
  - 必ず失敗状態（`failedPanes`）を保持し、UI 上に即座に `[DPPA Plugin Error]` とエラー詳細メッセージ、および修正ヒントを赤字で明示すること（原則5: フェイルファースト、マニフェスト 8.3: サイレントフェイラーの完全排除）。
- **3. 構造的安全規約 (No Unchecked String Patching)**:
  - UI コンポーネントをスクリプトから自動更新する際、AST（構文木）を介さない安易な正規表現や文字列 `find`/`replace` によるパッチ適用を禁止する。修正時はコンポーネント全体の再生成、または構文検証パイプラインとの結合を義務付ける。

## 3.9 統合シナリオ・テレメトリバス（Unified Scenario Telemetry Bus Protocol）

### 1. 背景と課題 (Why)
- **多重 HTTP ポーリングによる通信の輻輳とジッター**:
  - 外部プラグインや自律走行シナリオを含む各ペインが、独立して毎秒 50〜60 回の頻度で HTTP GET（`/api/file?path=/tmp/*.json`）を連打していた。
  - 外部 PC（MacBook M4 等）からポートフォワーディングや Wi-Fi 経由で接続した場合、ブラウザの同一ドメイン同時接続上限（最大 6 本）を圧迫し、パケット到着のバースト化（無音 $\to$ 一括到着）によるマイクロスタッター（表示の停止・カクつき）を構造的に引き起こしていた。
- **シナリオ間でのテレメトリ伝送方式の分断**:
  - 各シナリオや外部プラグインごとに独自の通信方式や個別 HTTP ポーリングに頼っており、統一されたテレメトリ配信機構が存在しなかった。

### 2. 決定事項 (Decisions)
1. **統合 WebSocket イベント (`scenario:telemetry`) の標準化**:
   - `dashboard/server.js` は、実行中シナリオの標準テレメトリソース（`/tmp/fbb_scenario_telemetry.json`, `/tmp/fbb_telemetry.json`, `/tmp/fbb_amr_telemetry.json`）を統括監視し、単一の WebSocket イベント `scenario:telemetry` としてプッシュ配信する（約 30Hz、`33ms` 周期）。
   - シナリオ個別の旧イベント名（`amr:telemetry` 等）は後方互換性を保ちつつ `scenario:telemetry` にエイリアス統合する。
2. **フロントエンド中央ストア（`DashboardContext`）による単一受信と分配**:
   - フロントエンド側では、`DashboardContext.jsx` が `scenario:telemetry` を 1 回だけ受信・キャッシュし、カスタムフック `useScenarioTelemetry()` を通じて全ペインへ伝播する。
   - 各ペインが個別に `fetch('/api/file')` を呼ぶ HTTP ポーリングを完全に禁止・撤廃する。
3. **最新テレメトリのインメモリ即時エコーバック**:
   - `server.js` は最新の `scenario:telemetry` ペイロードをメモリキャッシュし、新規クライアント接続時（`io.on('connection')`）や画面リロード時に即座にエコーバック配信する。
4. **高頻度テレメトリおよびレジスタ更新の 3-Context 分離 (`DashboardContext.jsx`)**:
   - `DashboardProvider` (`DashboardContext` / `useDashboard()`): WebSocket 接続・UI 状態・`BroadcastChannel` 単一チャネル同期（`syncSenderIdRef` 自己エコー防止）を管理。
   - `TelemetryProvider` (`TelemetryContext` / `useScenarioTelemetry()`): 秒間 30〜50 回到着する `scenario:telemetry` を分離し、購読ペインのみを再描画。
   - `RegistersProvider` (`RegistersContext` / `useRegisters()`): 5Hz 更新の `registers` 受信および Time-Travel 時の `effectiveRegisters` 合成を分離（`main.jsx` で `window.FBB.useRegisters` としても公開）。
5. **高頻度テレメトリ連動描画の単一フレーム同期規約 (`queueMicrotask` 回避の禁止)**:
   - `useScenarioTelemetry()` を購読する Canvas / SVG / 操作ペインにおいて、React 19 ESLint の `react-hooks/set-state-in-effect` を回避する目的で `useEffect` 内から `queueMicrotask(() => setState(...))` や `setTimeout(0)` を呼ぶことを禁止する（1 パケットで 2 段階描画が発生し、カメラ追従やアニメーションにカクつきを生じるため）。
   - 追従オフセットや表示状態は `useMemo` 等による同期派生計算で算出し、Canvas 描画バッファ（`canvas.width` / `canvas.height`）はサイズまたは `dpr` の変化時のみ更新すること。

## 3.10 ペインレジストリ・エイリアス対称性と対症療法禁止規約 (Pane Registry Alias Symmetry & Anti-Patch Protocol)

### 1. エイリアス対称性の不変条件 (Alias Symmetry Invariant)
- `dashboard/client/src/panes/paneRegistry.jsx` において、`getPaneDefinition(id)` で認識される後方互換エイリアス（例: `tracer` / `tracerPanel` → `registerTracer`, `chaosPanel` → `chaosEngine`, `canPanel` → `canAnalyzer`, `dtsPanel` → `dtsVisualizer`, および `oledDisplay` / `seg7Display` / `spiAdcPanel` → `genericPeripheralPane`）は、**必ず `getDockviewComponentsMap()` においても同一のコンポーネント実体へマッピングされなければならない**。
- 一方のみでエイリアスを解決し、他方で解決しない場合、Dockview がシリアライズされたレイアウト（`fbb_layout.json`）を復元する際にコンポーネント未登録と判定され、「`Loading {title}...`」のままエラーを出力せずハングする（サイレントフェイラー）。これを構造的に防ぐため、エイリアスの定義は常に両メソッド間で対称（Symmetric）でなければならない。

### 2. 対症療法的名前リマップの絶対禁止 (Strict Ban on Ad-Hoc Name-Remapping)
- `App.jsx` や `server.js` 内において、特定のシナリオ（例: S01 等）で発生した古い命名やタイポ（例: `vfpga_uart_1`）を救済するための `if` 文や置換コード（`remapping`）を記述してはならない。
- システムの Single Source of Truth（SSoT）は `config.dts` およびシナリオの `fbb_layout.json` であり、不整合は必ずシナリオ側の設定ファイルを修正して解決すること。ダッシュボード本体側に救済コードを入れることは、技術的負債を隠蔽し将来の静かな退行（Silent Regression）を招くため禁止とする。

### 3. Recharts 時系列グラフ描画防護規約 (Recharts Data Sanitization & Dot Rendering Contract)
- `RegisterTracer.jsx` などの時系列グラフ描画コンポーネントでは、WebSocket から受信したレジスタ値に `NaN`、`undefined`、または非数値が含まれる場合を考慮し、必ず `Number.isFinite()` による除外およびデフォルト値（0）への正規化を行うこと。
- データ点が 1 件のみ（初期状態など）の場合、Recharts の `<Line>` は線（ストローク）を描画できずグラフが不可視となる。そのため、`dot={historyData.length <= 1 ? { r: 3 } : false}` のように単一データ点でも確実に点が描画されるフォールバックを維持すること。

## 3.11 DPPA 3D レンダリング・Three.js ランタイムブリッジ仕様 (DPPA 3D WebGL Bridge & Zero-External-Dependency Protocol)

### 1. 背景と設計意図 (Why)
- **CPU 2D Canvas によるレンダリング限界の克服**:
  - `SpaceGuidance` 等の 3D 軌道ビューアにおいて、Canvas 2D API（`project3D` による手動座標変換、ループ毎の線分描画、および `ctx.shadowBlur` による発光表現）は CPU 描画負荷が高く、120 FPS / 高解像度ディスプレイ環境においてフレームドロップ（ジッター）の原因となっていた。
  - GPU ネイティブな WebGL（Three.js）エンジンへ移行することで、120 FPS 以上の安定したハードウェア描画と、`THREE.AdditiveBlending` による超低負荷なエンジン噴煙・爆発パーティクル発光を実現する。
- **外部ネットワーク非依存規約とオフライン動作の保証 (Zero-External-Dependency & Offline Invariant)**:
  - 外部プラグインペイン（`SpaceGuidance-FBB/panes/sg-orbit-viewer` 等）が個別に npm パッケージを持ったり、外部 CDN（unpkg/cdnjs 等）から Three.js をロードすることは、完全なオフライン閉域環境での動作を破綻させる。
  - そこで、ホストダッシュボード本体（`dashboard/client`）が `three` を内包・バンドルし、グローバルランタイムブリッジ（`window.FBB.THREE` および `window.THREE`）として外部ペインへ透過的に提供するアーキテクチャを採用する。

### 2. アーキテクチャ決定事項 (Decisions)
1. **ホスト側のグローバルランタイム公開 (`main.jsx`)**:
   - `dashboard/client/src/main.jsx` において、バンドルされた Three.js を `window.THREE = THREE;` および `window.FBB.THREE = THREE;` として公開。
   - 外部 ESM ペインは `const THREE = window.THREE || window.FBB?.THREE;` の 1 行で、一切のビルド・ネットワーク依存なしに GPU 3D レンダラーを利用可能とする。
2. **2層ハイブリッドレンダリング（Layered WebGL + HUD Canvas）**:
   - レイヤー 1（背面）: `THREE.WebGLRenderer` による 120 FPS 3D シーン、メッシュ、パーティクル、アディティブ噴煙描画。
   - レイヤー 2（前面）: ポインタ透過（`pointer-events: none`）の 2D オーバーレイ Canvas。Three.js の `vector.project(camera)` で 3D 空間位置を 2D 投影し、ターゲットレティクルやゲート名称等のテキスト HUD を鮮明に描画。
3. **推測航法（Dead-Reckoning）と 120 FPS 線形外挿補間の融合**:
   - 受信した物理速度ベクトル（`vel_x, vel_y, vel_z`）および角速度（`omega_x, wy, wz`）を用いた外挿（線形予測）と、受信パケット位置へのスプリング収束ブレンドを実装し、WebSocket テレメトリの到着ジッターに依存しない滑らかな 120 FPS 描画を保証。

## 3.12 プラグイン完全隔離・ハードコード禁止規約 (Plugin Isolation & No-Hardcoded-Identifiers Protocol)

### 1. 背景と規約の意義 (Why)
F-BB は、世界中のサードパーティ製ハードウェア・ゲーム・制御シミュレーションが自律的に参入可能な「ボードレス FPGA プラットフォーム」を目指すオープンアーキテクチャである。
ホストコード（`dashboard/server.js`、`start_lab.sh`、`vlogic_controller.py` 等）の内部に、特定のサードパーティ・プラグインや外部シナリオの具象名（プロセス名、バイナリ名、ファイルパス、固有共有メモリ構造体のオフセット等）を直接ハードコードすることは、**F-BB を特定プラグイン専用の実装へ密結合化させ、他のすべてのプラグインに対するポータビリティを永久に損なう重大なアーキテクチャ破壊行為**である。

### 2. 厳格な不変条件 (Invariants)
1. **F-BB コアにおける特定プラグイン具象名の完全禁止 (Strict Ban on Concrete Plugin Identifiers)**:
   - `server.js` や `start_lab.sh` 等のホスト側スクリプトにおいて、特定プラグインのプロセス名（例: `space_guidance_daemon`、`pilot.py`、`rct_z80_daemon` 等）を `pgrep` や `pkill` の引数に記述することを例外なく禁止する。
   - プロセス管理は、`start_lab.sh` およびダッシュボードが生成するプロセスグループ（`/tmp/fbb_app.pid` による PGID 追跡）と、POSIX 標準のシグナル送信（`kill -- -PGID` / `process.kill(-pid, 'SIGKILL')`）のみによって抽象的に実行しなければならない。
2. **シナリオ・テレメトリの完全抽象契約 (Generic Telemetry Contract)**:
   - ホスト側の `server.js` は、いかなる外部プラグイン固有のバイナリ構造体（例: `fbb_space_guidance_shm` のオフセット定義等）も直読・デコードしてはならない。
   - プラグインやシナリオがダッシュボードへテレメトリを提供する場合、標準規格ファイル `/tmp/fbb_scenario_telemetry.json`（または公式シナリオの `/tmp/fbb_amr_telemetry.json`）を介して JSON 形式で出力し、`server.js` はそのファイルを中立なトランスポートとして単に `scenario:telemetry` へブロードキャストする責務に限定される。
3. **プラグイン固有 SHM の自己責任カプセル化 (Self-Contained Plugin SHM Protocol)**:
   - プラグインが独自に高速な POSIX 共有メモリを使用する場合、その定義と解釈はプラグイン自身（C++ デーモンおよびプラグイン側 ESM ペイン `panes/*/index.js`）の内部に 100% カプセル化されなければならない。ホストダッシュボード本体にプラグイン専用の SHM パーサーを混入させてはならない。

## 3.13 タイムトラベル型可逆デバッグ・オシロスコープ波形シークアーキテクチャ規約 (Time-Travel Scrubbing & Oscilloscope Waveform Architecture Protocol)

### 1. 背景と設計意図 (Why)
- **非侵襲的なタイムトラベルデバッグ体験の実現**:
  物理オシロスコープや実機ハードウェアでは、異常スパイクが発生した瞬間に時間を巻き戻して内部レジスタやロボット/宇宙船の姿勢・GPIOをじっくり観察することは不可能である。F-BB は仮想化された共有メモリと時系列スナップショット配列（`traceHistory`）を活用し、シミュレーション実行中に過去の任意ポイントへ UI 全体を巻き戻して観測できる「タイムトラベルデバッグ（Time-Travel Debugging）」を提供する。
- **軽量・低負荷なオシロスコープ操作系の確立**:
  アニメーションループや SVG 矩形選択ドラッグに伴う過大な再描画負荷（60FPS再描画による CPU スパイクやブラウザハング）を完全に排除し、実機オシロスコープの `TIME/DIV` と同一の「時間軸スパン切替（Timebase Span）」、直感的なクリック/なぞりシーク、およびキーボード左右キー（◄/►）によるコマ送り/コマ戻し操作を採用することで、ノート PC 環境でも低負荷・低遅延で軽快に動作する波形解析 UX を実現する。

### 2. 厳格な不変条件とアーキテクチャ契約 (Invariants & Protocols)
1. **抽象テレメトリの履歴自動カプセル化 (Generic Telemetry in Trace Snapshot)**:
   - `server.js` はレジスタ変化検知時に生成するスナップショットへ、その時点の `cachedScenarioTelemetry` を複製した `telemetry` フィールドを付加して `traceHistory`（最大 500 件）に蓄積する。
   - F-BB コアは特定プラグインの構造体やプロパティ名に一切依存せず、完全な抽象 JSON オブジェクトとして透過的に搬送する（プラグイン完全隔離原則の遵守）。
2. **3-Context 中央ストアによる実効ステート合成 (`effectiveRegisters`, `effectiveTelemetry`)**:
   - `DashboardContext.jsx` は `timeTravelState = { isLive, selectedIndex, snapshot }` を一元管理する。
   - `RegistersProvider` が `registers` と `timeTravelState` から `effectiveRegisters` を合成し、`TelemetryProvider` が `effectiveTelemetry` を合成する。
   - 通常時（`isLive === true`）: ライブの `registers` および `scenarioTelemetry` をそのまま伝播する。
   - タイムトラベル時（`isLive === false`）: 選択されたスナップショットから `effectiveRegisters`（`isHistorical: true`）および `effectiveTelemetry` を合成し、カスタムイベント `fbb:telemetry:effective` をディスパッチして外部 ESM ペインへ過去姿勢・座標を即時反映する。
3. **安全インターロック規約（Read-Only Protection Invariant）**:
   - タイムトラベル中、`RegisterMonitor` および `GpioPanel` は上部に `🔒 TIME-TRAVEL (READ-ONLY)` バッジを明示し、**ビット書き込みおよび入力 GPIO ピンのトグル操作を強制的に無効化（インターロック）**しなければならない。
   - 「画面には過去が表示されているのに、背後のリアルタイム実機/Verilatorハードウェアへ書き込み命令が送信されてしまう」という致命的なシミュレーション状態破壊を構造的に防止する。
4. **オシロスコープ・タイムベース制御（Zero-Overhead Timebase Span Control）**:
   - `RegisterTracer.jsx` は、表示スパン切り替えプリセット `[ SPAN: 50pt / 100pt / 250pt / All ]` を提供する。
   - ズーム処理は単なる配列の切り出し（`historyData.slice(center - half, center + half)`）のみで行い、Recharts の SVG 再描画コストを最小限に抑制する。タイムトラベル中はシーク針（カーソル）を中心に、LIVE 時は最新点を右端に固定したまま自動スクロール追従（Roll 表示）を両立する。
5. **フレーム単位コマ送り・コマ戻し操作体系 (Frame-by-Frame Scrubbing)**:
   - `◄`（左キー）: 1フレーム過去へコマ戻し（`index - 1`）。LIVE 状態から押下した場合も即座に直前フレームのタイムトラベルへ移行する。
   - `►`（右キー）: 1フレーム未来へコマ送り（`index + 1`）。最右端（最新点）に到達した場合は自動的に `● LIVE` 状態へ復帰する。
   - `Shift` ＋ `◄`/`►`: 10フレーム高速ジャンプ。
   - `Esc`: 即座に `● LIVE` 復帰。
   - ターミナルや入力フォーム（`input`, `textarea`, `isContentEditable`）へのフォーカス時はキーイベントを透過させ、通常入力を阻害しない。
6. **マルチウィンドウ・別画面同期 (BroadcastChannel Time-Travel Sync)**:
   - ポップアウトされた子ウィンドウ（マルチモニタ環境の 3D ビューアや Register Monitor）に対しても、`BroadcastChannel('fbb_dashboard_sync')` を介して `SYNC_TIME_TRAVEL` メッセージをブロードキャストし、全画面間で低遅延のシーク連動を維持する。

## 3.14 汎用 SHM バイナリ I/O API 境界・ガードレール規約 (Generic SHM Binary Read/Write Boundary & Guardrail Protocol)

### 1. 背景と設計意図 (Why)
- `POST /api/shm/write`（書き込み口）のみを設けた片方向構成では、ブラウザ側の DPPA ペインが SHM を正本（Single Source of Truth）として参照できず、独自キャッシュや初期データ二重生成による不整合（リロード・ポップアウト・動画切替・リセット時の乖離）を招く。
- `GET /api/shm/read` と `POST /api/shm/write` を対称な汎用バイト列 I/O として提供することで、**共有メモリを唯一の正本**に統一しつつ、波形バッファ・DMA ダンプ・フレームバッファ検査など将来の多様なプラグインから再利用可能にする。

### 2. 厳格な境界線・不変条件 (Hard Boundaries & Invariants)
F-BB コア（`dashboard/server.js` 等）が特定プラグインの仕様を取り込んだり肥大化したりすることを防ぐため、以下 5 項目を**越えてはならない境界線**として規定する。

1. **生バイト列限定・ドメイン意味論のコア混入禁止 (Raw Bytes Only / Zero Domain Semantics)**:
   - `GET /api/shm/read` および `POST /api/shm/write` が扱うのは `deviceName`・`offset`・`length`・不透明なバイト列（`read`: `application/octet-stream`、`write`: Base64）のみとする。
   - `server.js` 内に画像・音声・動画・波形フォーマット変換（XRGB32 ↔ RGBA、BMP/PNG エンコード、`width`/`height` 指定、コーデック処理等）や特定プラグイン向けのハッシュ／更新検知ロジックを追加してはならない。
2. **Pull 型限定・定期ポーリング / WebSocket 配信への混入禁止 (Pull-on-Demand Only)**:
   - 数十 KiB〜1 MiB 級の共有メモリ領域を、定期監視ループ（`updateShm`）へ組み込んだり Socket.IO で全クライアントへブロードキャストしたりしてはならない。
   - 転送は必要なタイミングにプラグイン側が明示的に呼び出す Pull 型リクエストに限定し、通常シナリオの帯域・CPU 負荷へ影響させない（`Decoupled Observability` の維持）。
3. **宣言済み領域限定と境界・サイズ上限の強制 (Declared-Region & Bounded Security)**:
   - アクセス対象は `manifest.devices` に宣言された `uio` / `gpio` / `dma` / `udmabuf` 領域のみとし、任意物理アドレス・未宣言領域・ファイルパスの指定を許可しない。
   - `offset` / `length` は非負・正の整数に限定し、`MAX_SHM_IO_BYTES`（`1 MiB`）・`offset + length <= dev.size`・`shmOffset + length <= stats.size` の境界検証、既存 CORS 制限、および `Cache-Control: no-store` を維持する。
4. **`mmap` 共有メモリの鮮度保証（`mtimeMs` / 古い `shmBuffer` 参照禁止）**:
   - `GET /api/shm/read` は `manifest.shm_path` を `fs.openSync(..., 'r')` + `fs.readSync()` で直接読み出し、`finally` で確実にクローズする（Section 2.1 の規約通り `mtimeMs` キャッシュや古い `shmBuffer` スナップショットを返却しない）。
5. **状態管理・更新通知プロトコルのプラグイン側完結 (Plugin-Owned Protocols)**:
   - 共有メモリ領域の意味付け、モードフラグ（外部入力／内蔵切替等）、更新検知用シーケンスカウンタ（例: `SRC_SEQ` / `FRAME_SEQ`）、およびデータ生成・変換は 100% プラグイン側（FW および `panes/*/index.js`）に閉じ込める。F-BB コアはそれらを一切解釈しない。

### 3. レビュー却下基準 (PR / Change Rejection Checklist)
以下のいずれかに該当する変更は、F-BB の汎用性およびプラグイン完全隔離原則（Section 3.12）に反するため採用しない。
- [ ] `server.js` の `/api/shm/*` に `format` / `width` / `height` / `channels` / `fps` 等のドメイン固有パラメータや変換処理を追加している
- [ ] プラグイン固有のデバイス名・レジスタ名・SHM レイアウトをコアコードにハードコードしている
- [ ] `updateShm` や Socket.IO 定期配信に大容量 SHM 領域の読み取り・送信を組み込んでいる
- [ ] `MAX_SHM_IO_BYTES`（`1 MiB`）上限の撤廃・無制限化、または宣言済み領域外への読み書きを許可している

## 4. 既知の未解決課題 (Known Open Issues)
- **多重接続時の競合**: 同一の UART に対して複数のブラウザタブから入力を試みた際の排他制御。
- **外部 UART プロキシのバインド範囲**: `server.js` 内の外部 UART TCP プロキシは現状 `0.0.0.0` 固定バインド（必要に応じ `FBB_BIND_HOST` 連動を検討）。



