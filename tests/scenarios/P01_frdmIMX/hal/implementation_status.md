# GPU画像処理HAL実装ステータス (GPU Image Processing HAL Implementation Status)

## 概要
`IVideoProcessor` インタフェースの実装である `ImxGlesProcessorBase`（および派生クラス `Imx8mpGlesProcessor`, `Imx95GlesProcessor`）には、**GBM / EGLImage / DMA-BUF / GLSL 描画パイプライン、`glFinish()`、`glReadPixels()`（および i.MX95 向け AFBC modifier・`DMA_BUF_IOCTL_SYNC`）が実装済み**です。ネイティブ GBM が利用できない環境のみ、`else` 分岐のモックフォールバック（`memcpy` パススルー）へ遷移します。
一方、ホスト環境用の `HostGlesProcessor` は Mesa / llvmpipe（サーフェスレス EGL）上で GLSL 歪み補正・4 カメラ合成を実行します。

---

## 1. 現状の実装状況

| クラス名 | ターゲット環境 | 実装ステータス | 詳細 |
| :--- | :--- | :--- | :--- |
| `HostGlesProcessor` | ホスト（Mesa/llvmpipe） | **完全実装 (Production-ready simulation)** | サーフェスレス EGL、GLSL による 4 画像合成および歪み補正をエミュレート。 |
| `Imx8mpGlesProcessor` | i.MX 8M Plus 実機 | **実装済み（GBM 不在時はフォールバック）** | `ImxGlesProcessorBase` による GBM / EGLImage / DMA-BUF / GLSL 描画・`glFinish()`・`glReadPixels()` を実装。GBM 不在環境のみ `memcpy` モック経路を実行。 |
| `Imx95GlesProcessor` | i.MX 95 実機 | **実装済み（GBM 不在時はフォールバック）** | 上記に加え、AFBC modifier（`setupEglImageAttribs()`）および `DMA_BUF_IOCTL_SYNC`（`preDrawSync()` / `postDrawSync()`）を実装。 |

---

## 2. シミュレーション（ホスト）ビルドを維持する解決策（モック・アーキテクチャ）

実機SDKやヘッダーをF-BBリポジトリにコミットしたり、ホスト環境のビルドを破壊したりすることなく実機コードを書き進めるため、以下の設計を導入しました。

### ① `__has_include` によるヘッダーの自動判定
C++17の `#if __has_include(<gbm.h>)` 等を使用し、コンパイル環境に `<gbm.h>` などの実機用ヘッダーがあるか自動判定します。ホスト環境などのヘッダーが存在しない環境では、コンパイルを通すための最小限のダミー構造体・定数が自動定義されます。

### ② GBM / DRM 関数の動的ロード（`dlopen` / `dlsym`）
ビルド時に `libgbm.so` への依存（`-lgbm` による静的リンク）を無くすため、実機機能に関連する API は実行時に `dlopen("libgbm.so")`（失敗時は `"libgbm.so.1"` へフォールバック）を用いて動的にシンボルをロードします。ホスト環境ではライブラリが存在しないため自動的にモックフォールバックモードで実行され、実機環境ではロードが成功して本物のパスが起動します。

### ③ 実機における同期保証（`glFinish` によるGPU/CPU同期）
実機ボード上のGPU（Vivante / Mali）特有の不確定要素として、GPUの描画完了を待たずに `glReadPixels` が実行されてしまい、ピクセルデータの読み出しに時間的なズレ（同期ラグ）やキャッシュコヒーレンシの不整合が発生することがあります。これを防ぐため、`glReadPixels` の直前で明示的に `glFinish()` を呼び出し、描画が100%完了するまでCPUスレッドを確実にブロックさせてから読み戻すように設計しています。

---

## 3. 今後の検証計画 (ロードマップ)

実機へのデプロイおよび動作確認を行うフェーズにおいて、以下の手順で Production パスを検証・調整します。

### Step 1: 実機上での GBM / EGLImage パイプラインの実機検証
実装済みの `ImxGlesProcessorBase` / `Imx95GlesProcessor`（DMA-BUF fd・`eglCreateImageKHR`・AFBC modifier・`DMA_BUF_IOCTL_SYNC`）を実機ハードウェア上で検証し、ボード固有のドライバ要件に合わせて調整します。

### Step 2: 実機SDK環境への移行とビルド
NXPのYoctoベースSDK（あるいは対応する実機クロスコンパイル環境）でビルドを実行します。実機上では自動的に本物のヘッダーが検出され、動的ロードが有効化されます。

### Step 3: ゼロコピー描画の同期制御デバッグ
CPU/GPU間のアクセスレースを防ぐためのフェンス制御や、メモリキャッシュの一貫性（キャッシュフラッシュ）処理を追加・確認し、実機ハードウェア上での安定動作を検証します。
