#!/bin/bash

export LC_ALL=C
export LANG=C

# F-BB Integrated Launcher
# Usage: ./start_lab.sh <scenario_dir> [scenario_args...]

if [ "$#" -lt 1 ]; then
    echo "Usage: $0 <scenario_dir> [scenario_args...]"
    exit 1
fi

PROJECT_ROOT=$(cd "$(dirname "$0")" && pwd)
SCENARIO_DIR=$1
if [ -f "${SCENARIO_DIR}/config.gtr" ]; then
    DTS_PATH="${SCENARIO_DIR}/config.gtr"
elif [ -f "${SCENARIO_DIR}/config.dts" ]; then
    DTS_PATH="${SCENARIO_DIR}/config.dts"
else
    echo "[Error] Configuration file (config.gtr or config.dts) not found in: ${SCENARIO_DIR}"
    exit 1
fi

# 以前の実行で設定された可能性があるLD_PRELOADを解除
unset LD_PRELOAD
unset LD_BIND_NOW

export VFPGA_INTERACTIVE=1
export FORCE_MESA_FALLBACK=1
export FORCE_HOST_DISPLAY=1

CLEANUP_DONE=0

# クリーンアップ関数
cleanup() {
    if [ "$CLEANUP_DONE" = "1" ]; then
        return
    fi
    CLEANUP_DONE=1
    trap - EXIT INT TERM
    echo ""
    echo "Stopping background processes..."
    [ -n "$CONTROLLER_PID" ] && kill $CONTROLLER_PID 2>/dev/null
    [ -n "$SIM_PID" ] && kill -TERM "$SIM_PID" 2>/dev/null
    if [ -f /tmp/fbb_sim.pid ]; then
        SAVED_SIM_PID=$(cat /tmp/fbb_sim.pid 2>/dev/null | tr -d '[:space:]')
        if [ -n "$SAVED_SIM_PID" ]; then
            kill -TERM "$SAVED_SIM_PID" 2>/dev/null || true
            sleep 0.2
            kill -9 "$SAVED_SIM_PID" 2>/dev/null || true
        fi
        rm -f /tmp/fbb_sim.pid 2>/dev/null
    fi
    pkill -9 -x vfpga_sim 2>/dev/null || true
    [ -n "$DASHBOARD_PID" ] && kill $DASHBOARD_PID 2>/dev/null
    if [ -n "$APP_PID" ]; then
        kill -TERM -- -"$APP_PID" 2>/dev/null || kill -TERM "$APP_PID" 2>/dev/null || true
        sleep 0.1
        kill -9 -- -"$APP_PID" 2>/dev/null || kill -9 "$APP_PID" 2>/dev/null || true
    fi
    if [ -f /tmp/fbb_app.pid ]; then
        SAVED_APP_PID=$(cat /tmp/fbb_app.pid 2>/dev/null | tr -d '[:space:]')
        if [ -n "$SAVED_APP_PID" ]; then
            kill -TERM -- -"$SAVED_APP_PID" 2>/dev/null || kill -TERM "$SAVED_APP_PID" 2>/dev/null || true
            kill -9 -- -"$SAVED_APP_PID" 2>/dev/null || kill -9 "$SAVED_APP_PID" 2>/dev/null || true
        fi
        rm -f /tmp/fbb_app.pid 2>/dev/null
    fi
    pkill -f "node (.*/)?dashboard/server\.js" 2>/dev/null
    pkill -f "vlogic_controller.py" 2>/dev/null
    pkill -x test_bin 2>/dev/null
    
    # remoteproc M-core processes cleanup
    for pid_file in /tmp/fbb/sys/class/remoteproc/*/pid; do
        if [ -f "$pid_file" ]; then
            M_PID=$(cat "$pid_file" 2>/dev/null)
            [ -n "$M_PID" ] && kill -9 $M_PID 2>/dev/null
        fi
    done
    pkill -f "mcore_.*\.elf" 2>/dev/null || true
    rm -rf /tmp/fbb 2>/dev/null

    # 共有メモリファイルとマニフェストの削除
    echo "Cleaning up temporary files..."
    rm -rf /tmp/fbb_can_* /tmp/fbb_udmabuf_state /dev/shm/fbb_can_* 2>/dev/null
    rm -f /tmp/fbb_evdev_* /tmp/fbb_alsa_* 2>/dev/null
    rm -f /dev/shm/spi_adc /dev/shm/fbb_* 2>/dev/null
    rm -f /tmp/gpio /tmp/vfpga_* 2>/dev/null
    rm -f /tmp/fbb_uart_* 2>/dev/null
    rm -f /tmp/fbb_memory_violation 2>/dev/null
rm -f /tmp/fbb_evdev_* /tmp/fbb_alsa_* 2>/dev/null
    rm -f /tmp/vring0 /tmp/vfpga_reg /tmp/fbb_compatible /tmp/fbb_model 2>/dev/null
    local shm_file_expected
    shm_file_expected=$(grep -oP '#define SHM_FILE "\K[^"]+' src/include/vfpga_system_config.h 2>/dev/null || true)
    if [ -n "$shm_file_expected" ]; then
        rm -f "$shm_file_expected" 2>/dev/null
    fi
    rm -f /tmp/hdmi_output.bmp 2>/dev/null
    rm -f dashboard/data/board_manifest.json dashboard/data/vfpga_uart_* dashboard/data/uart_map.json 2>/dev/null
    
    echo "Done."
    exit
}

trap cleanup EXIT INT TERM

echo "===================================================="
echo "   F-BB Integrated Launcher"
echo "   Scenario: ${SCENARIO_DIR}"
echo "===================================================="

# 1. 準備
echo "[0/3] Cleaning up previous state..."
ps -ef | grep "${PROJECT_ROOT}/build/bin/" | grep -v grep | awk '{print $2}' | xargs kill -9 2>/dev/null || true
ps -ef | grep "/tmp/fbb_build/bin/" | grep -v grep | awk '{print $2}' | xargs kill -9 2>/dev/null || true
ps -ef | grep "test_bin" | grep -v grep | awk '{print $2}' | xargs kill -9 2>/dev/null || true
pkill -9 -f "vlogic_controller" 2>/dev/null || true
pkill -9 -f "vfpga_sim" 2>/dev/null || true
rm -f /tmp/fbb_sim.pid /tmp/fbb_app.pid 2>/dev/null
rm -f dashboard/data/vfpga_uart_* 2>/dev/null
rm -f /tmp/gpio /tmp/fbb_uart_* 2>/dev/null
rm -f /tmp/fbb_memory_violation 2>/dev/null
rm -f /tmp/fbb_evdev_* /tmp/fbb_alsa_* 2>/dev/null
rm -f /tmp/vring0 /tmp/vfpga_reg /tmp/fbb_compatible /tmp/fbb_model 2>/dev/null
rm -f /tmp/hdmi_output.bmp 2>/dev/null
rm -rf /tmp/fbb 2>/dev/null
pkill -f "node (.*/)?dashboard/server\.js" 2>/dev/null
if [ -d "build" ]; then rm -rf build/* build/.[!.]* 2>/dev/null; fi
sync
sleep 1
rm -f libfpgashim.so vfpga_sim
mkdir -p /lib/firmware 2>/dev/null || true

# ダッシュボードの依存関係とビルドチェック
if [ ! -d "dashboard/node_modules" ] || [ ! -d "dashboard/client/dist" ]; then
    if ! command -v npm &> /dev/null; then
        echo "[Warning] 'npm' command not found. Skipping dashboard initialization."
        echo "          Please ensure Node.js/npm is installed to use the Web Dashboard."
    else
        echo "[Dashboard] Installing dependencies or building frontend..."
        if [ ! -d "dashboard/node_modules" ]; then
            echo "[Dashboard] Installing backend dependencies..."
            npm --prefix dashboard install || echo "[Warning] Failed to install dashboard backend dependencies!"
        fi
        if [ ! -d "dashboard/client/dist" ]; then
            if [ ! -d "dashboard/client/node_modules" ]; then
                echo "[Dashboard] Installing frontend dependencies..."
                npm --prefix dashboard/client install || echo "[Warning] Failed to install dashboard frontend dependencies!"
            fi
            echo "[Dashboard] Building frontend..."
            npm --prefix dashboard/client run build || echo "[Warning] Failed to build dashboard frontend!"
        fi
    fi
fi

# 2. 生成とビルド
echo "[1/3] Generating code and building artifacts..."

# コード生成
python3 scripts/gen_vfpga.py "${DTS_PATH}" || exit 1

# シミュレータとShimのビルド
cmake -B build -DSCENARIO_DIR="${SCENARIO_DIR}" ${CMAKE_ARGS} || { echo "[Error] CMake configuration failed!"; exit 1; }
cmake --build build --target fpgashim --target vfpga_sim || { echo "[Error] Simulator build failed!"; exit 1; }

# アプリケーションのビルド
cmake --build build || { echo "[Error] App build failed!"; exit 1; }

# 3. 起動
echo "[2/3] Starting background processes..."

# ログディレクトリの準備
LOG_DIR="logs"
mkdir -p ${LOG_DIR}

# 前回実行時の共有メモリ残留（GPIO/制御レジスタ等）を防ぐため、起動前に削除する
SHM_FILE_EXPECTED=$(grep -oP '#define SHM_FILE "\K[^"]+' src/include/vfpga_system_config.h 2>/dev/null || echo "/tmp/vfpga_reg")
rm -f "$SHM_FILE_EXPECTED" 2>/dev/null

# バックエンドプロセスの起動
python3 -u src/controller/vlogic_controller.py "${DTS_PATH}" > ${LOG_DIR}/controller.log 2>&1 &
CONTROLLER_PID=$!

# シミュレータの起動（波形出力 vfpga.vcd が有効化されている）
./vfpga_sim > ${LOG_DIR}/sim.log 2>&1 &
SIM_PID=$!
echo "$SIM_PID" > /tmp/fbb_sim.pid

node dashboard/server.js > ${LOG_DIR}/dashboard.log 2>&1 &
DASHBOARD_PID=$!

# バックエンドの準備完了を待機（SHM 作成 + Python コントローラーの初期化完了、最大5秒）
# ※ vfpga_sim が先に SHM を作成しても、vlogic_controller.py の古い vfpga_uart_* 削除完了を待つことで起動レースを防ぐ

MAX_RETRIES=50
RETRY_COUNT=0
while [ $RETRY_COUNT -lt $MAX_RETRIES ]; do
    if [ -f "$SHM_FILE_EXPECTED" ] && grep -q "Backend is ready." "${LOG_DIR}/controller.log" 2>/dev/null; then
        break
    fi
    if ! kill -0 "$CONTROLLER_PID" 2>/dev/null; then
        break
    fi
    sleep 0.1
    RETRY_COUNT=$((RETRY_COUNT+1))
done

echo "[3/3] All systems GO!"
echo "----------------------------------------------------"
echo "  Web Dashboard : http://localhost:8080"
echo "  UART Console  : localhost:2000 (if enabled)"
echo "----------------------------------------------------"
echo "Press Ctrl+C to stop the lab (after app exits)."

# FWアプリケーションの起動
echo ""
echo "   Starting firmware application..."
export VFPGA_INTERACTIVE=1
export FORCE_MESA_FALLBACK=1
export FORCE_HOST_DISPLAY=1

# Prepend ASan runtime if enabled to avoid LD_PRELOAD ordering warning/disablement
if [[ "$CMAKE_ARGS" == *"-DFBB_ENABLE_ASAN=ON"* ]] || [ "$FBB_ENABLE_ASAN" = "ON" ]; then
    ASAN_SO=$(gcc -print-file-name=libasan.so 2>/dev/null)
    if [ -f "$ASAN_SO" ]; then
        export LD_PRELOAD="$ASAN_SO:$PWD/libfpgashim.so"
    else
        export LD_PRELOAD="$PWD/libfpgashim.so"
    fi
else
    export LD_PRELOAD="$PWD/libfpgashim.so"
fi

export LD_BIND_NOW=1
export FBB_ACTIVE=1
setsid "${SCENARIO_DIR}/run.sh" "${@:2}" &
APP_PID=$!
echo "$APP_PID" > /tmp/fbb_app.pid

echo ""
echo "===================================================="
echo "  [Lab] Web Dashboard is ready!"
echo "  Manage scenario execution, selective multi-core restart,"
echo "  and chaos fault injection via the Web UI:"
echo "  http://localhost:8080"
echo "  Press Ctrl+C to terminate the lab and all background processes."
echo "===================================================="

set +e
wait "$DASHBOARD_PID" 2>/dev/null
DASH_RC=$?
set -e
if [ "$DASH_RC" -ne 0 ] && [ "$DASH_RC" -ne 130 ] && [ "$DASH_RC" -ne 143 ]; then
    echo "[Lab Error] Web Dashboard exited unexpectedly (rc=$DASH_RC). Check ${LOG_DIR}/dashboard.log." >&2
fi
cleanup
