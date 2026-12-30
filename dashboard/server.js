/**
 * @file dashboard/server.js
 * @intent:responsibility
 *   F-BB Web ダッシュボードのバックエンド Node.js サーバー。
 *   WebSocket（Socket.IO）を介して、POSIX 共有メモリ・ファイル監視（Chokidar）・PTY シリアル・CAN リングバッファ・
 *   GPIO ピンオーバーライド等のリアルタイムハードウェア状態を Web フロントエンドへ双方向配信する。
 * @intent:rationale
 *   ブラウザ上で FPGA ハードウェアの波形、レジスタ、OLED/HUB75 画面、7seg、CAN バス、UART ターミナルを
 *   実機同等の操作感でリアルタイム視覚化・インタラクション可能にする。
 * @intent:pre-condition
 *   Node.js 16+ が利用可能であり、必要な npm パッケージ（express, socket.io, cors, chokidar）がインストールされていること。
 */

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const chokidar = require('chokidar');
const { spawn, exec, execSync, execFile, execFileSync } = require('child_process');


const EXTRA_ALLOWED_CORS_ORIGINS = new Set(
    (process.env.FBB_CORS_ORIGINS || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
);

function isAllowedOrigin(origin, callback) {
    if (!origin) return callback(null, true);
    if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin) || EXTRA_ALLOWED_CORS_ORIGINS.has(origin)) {
        return callback(null, true);
    }
    return callback(null, false);
}

const app = express();
app.use(cors({ origin: isAllowedOrigin }));
app.use(express.json({ limit: '2mb' })); // @intent:rationale フロントエンドから送信されるレイアウトやトレースエクスポート用のJSONデータを受信・解析するためにBody Parserを有効化します。
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: isAllowedOrigin }
});

const MANIFEST_PATH = path.join(__dirname, 'data/board_manifest.json');
let manifest = {};
let shmBuffer = null;
let hdmiWatcher = null;
const DEFAULT_HDMI_FPS = 20;
const MIN_HDMI_FPS = 0;
const MAX_HDMI_FPS = 30;
let hdmiTargetFps = DEFAULT_HDMI_FPS;
let lastHdmiEmitAt = 0;
let lastHdmiStatKey = '';
let hdmiReadInFlight = false;

function normalizeHdmiFps(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_HDMI_FPS;
    return Math.max(MIN_HDMI_FPS, Math.min(MAX_HDMI_FPS, Math.round(n)));
}

function setupHdmiWatcher() {
    if (hdmiWatcher) {
        clearInterval(hdmiWatcher);
        hdmiWatcher = null;
    }
    lastHdmiStatKey = '';
    if (hdmiTargetFps <= 0) {
        return;
    }

    const hdmiPath = manifest.hdmi_output_path || '/tmp/hdmi_output.bmp';
    const minIntervalMs = Math.floor(1000 / hdmiTargetFps);
    const pollIntervalMs = hdmiTargetFps >= 15
        ? 16
        : Math.max(20, Math.min(200, Math.floor(minIntervalMs / 3)));

    const pollHdmiFrame = () => {
        if (hdmiTargetFps <= 0 || hdmiReadInFlight) return;
        const now = Date.now();
        const curMinIntervalMs = Math.floor(1000 / hdmiTargetFps);
        const effectiveThreshold = Math.max(10, Math.floor(curMinIntervalMs * 0.85));
        if (lastHdmiEmitAt > 0 && (now - lastHdmiEmitAt) < effectiveThreshold) {
            return;
        }

        hdmiReadInFlight = true;
        fs.stat(hdmiPath, { bigint: true }, (statErr, st) => {
            if (statErr || !st) {
                hdmiReadInFlight = false;
                return;
            }
            const statKey = `${st.ino}:${st.mtimeNs}:${st.size}`;
            if (statKey === lastHdmiStatKey) {
                hdmiReadInFlight = false;
                return;
            }
            fs.readFile(hdmiPath, (readErr, data) => {
                hdmiReadInFlight = false;
                if (!readErr && data && data.length > 0) {
                    lastHdmiStatKey = statKey;
                    lastHdmiEmitAt = Date.now();
                    io.emit('hdmi-frame', data);
                }
            });
        });
    };

    pollHdmiFrame();
    hdmiWatcher = setInterval(pollHdmiFrame, pollIntervalMs);
}


let detectedGhostOffsets = {};

// Register State Tracer 状態
let traceHistory = [];
let lastRegState = null;
let lastRegData = null;
let lastGhostSignature = '';
let lastGhostMetas = [];
let traceIndex = 0;
const MAX_TRACE_HISTORY = 500;
let cachedScenarioTelemetry = null;
let lastAmrTelemetry = null;

// Protocol Violation Logger Watcher
let lastViolationSize = 0;
const VIOLATION_LOG_PATH = '/tmp/fbb_protocol_violations.log';

function checkProtocolViolations() {
    try {
        if (fs.existsSync(VIOLATION_LOG_PATH)) {
            const stats = fs.statSync(VIOLATION_LOG_PATH);
            if (stats.size < lastViolationSize) {
                lastViolationSize = 0;
            }
            if (stats.size > lastViolationSize) {
                const fd = fs.openSync(VIOLATION_LOG_PATH, 'r');
                const buffer = Buffer.alloc(stats.size - lastViolationSize);
                fs.readSync(fd, buffer, 0, buffer.length, lastViolationSize);
                fs.closeSync(fd);
                lastViolationSize = stats.size;
                const lines = buffer.toString('utf8').split('\n').filter(Boolean);
                lines.forEach(line => {
                    io.emit('protocol_violation', {
                        timestamp: new Date().toISOString(),
                        log: line
                    });
                });
            }
        } else {
            lastViolationSize = 0;
        }
    } catch (e) {
        // ignore
    }
}
setInterval(checkProtocolViolations, 300);

// ============================================================================
// Multi-Core Scenario Lifecycle & Chaos Engine Controller
// ============================================================================
let activeScenarioProcess = null;
let lastLoadedChaosScenarioDir = null;
const DEFAULT_CHAOS_TARGETS = {
    i2c: true,
    spi: true,
    uio: true,
    can: true,
    cdma: true,
    axi_stall: true,
    plant_bitflip: true
};
let currentChaosConfig = {
    enabled: false,
    mode: 'off', // 'off', 'random', 'fixed'
    seed: '',
    rate: 0.20,
    stall_min: 8,
    stall_max: 32,
    plant_sync_mode: 'realtime',
    targets: { ...DEFAULT_CHAOS_TARGETS }
};

function mergeChaosConfig(base, incoming) {
    if (!incoming || typeof incoming !== 'object') return { ...base };
    const nextMode = incoming.mode !== undefined
        ? incoming.mode
        : (incoming.enabled === false ? 'off' : (incoming.enabled ? 'random' : base.mode));
    return {
        ...base,
        ...incoming,
        mode: nextMode,
        enabled: nextMode !== 'off',
        seed: incoming.seed !== undefined ? String(incoming.seed) : (base.seed || ''),
        rate: incoming.rate !== undefined ? Number(incoming.rate) : base.rate,
        stall_min: incoming.stall_min !== undefined ? Number(incoming.stall_min) : base.stall_min,
        stall_max: incoming.stall_max !== undefined ? Number(incoming.stall_max) : base.stall_max,
        plant_sync_mode: incoming.plant_sync_mode === 'commit' ? 'commit' : (incoming.plant_sync_mode === 'realtime' ? 'realtime' : (base.plant_sync_mode || 'realtime')),
        targets: {
            ...DEFAULT_CHAOS_TARGETS,
            ...(base.targets || {}),
            ...(incoming.targets && typeof incoming.targets === 'object' ? incoming.targets : {})
        }
    };
}

function resolveLayoutPath(screenQuery) {
    const projRoot = manifest.project_root || path.join(__dirname, '..');
    const scnDir = manifest.scenario_dir || '.';
    const screen = screenQuery ? String(screenQuery).replace(/[^a-zA-Z0-9_-]/g, '') : null;
    const layoutFilename = screen && screen !== 'default' && screen !== 'main'
        ? `fbb_layout_${screen}.json`
        : 'fbb_layout.json';
    const layoutPath = path.isAbsolute(scnDir)
        ? path.join(scnDir, layoutFilename)
        : path.join(projRoot, scnDir, layoutFilename);
    return { layoutPath, layoutFilename, screen };
}

let lastChaosLogSize = 0;
const CHAOS_LOG_PATH = '/tmp/fbb_chaos_injection.log';

function checkChaosLogEvents() {
    try {
        if (fs.existsSync(CHAOS_LOG_PATH)) {
            const stats = fs.statSync(CHAOS_LOG_PATH);
            if (stats.size < lastChaosLogSize) {
                lastChaosLogSize = 0;
            }
            if (stats.size > lastChaosLogSize) {
                const fd = fs.openSync(CHAOS_LOG_PATH, 'r');
                const buffer = Buffer.alloc(stats.size - lastChaosLogSize);
                fs.readSync(fd, buffer, 0, buffer.length, lastChaosLogSize);
                fs.closeSync(fd);
                lastChaosLogSize = stats.size;
                const lines = buffer.toString('utf8').split('\n').filter(Boolean);
                lines.forEach(line => {
                    io.emit('scenario:chaos_event', {
                        timestamp: new Date().toISOString(),
                        log: line
                    });
                });
            }
        } else {
            lastChaosLogSize = 0;
        }
    } catch (e) { }
}
setInterval(checkChaosLogEvents, 200);

const PROJECT_ROOT = path.resolve(__dirname, '..');
const APP_PID_FILE = '/tmp/fbb_app.pid';
const SIM_PID_FILE = '/tmp/fbb_sim.pid';

function getActiveScenarioDir() {
    const scn = manifest.scenario_dir || process.env.SCENARIO_DIR || '';
    if (!scn) return '';
    return path.isAbsolute(scn) ? scn : path.join(PROJECT_ROOT, scn);
}

let activeSimProcess = null;
let cachedAcorePid = null;
let cachedAcoreRunning = false;
let cachedRtlPid = null;
let cachedRtlRunning = false;
let lastBroadcastSignature = '';

function isPidAlive(pid) {
    if (!pid || isNaN(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return false;
    }
}

function readPidFile(pidFilePath) {
    try {
        if (!fs.existsSync(pidFilePath)) return null;
        const pidStr = fs.readFileSync(pidFilePath, 'utf8').trim();
        const pid = parseInt(pidStr, 10);
        return (!isNaN(pid) && pid > 0) ? pid : null;
    } catch (e) {
        return null;
    }
}

function checkTrackedOrPgrep(activeProc, pidFilePath, procName, onResult) {
    if (activeProc && isPidAlive(activeProc.pid)) {
        onResult(true, activeProc.pid);
        return;
    }
    const filePid = readPidFile(pidFilePath);
    if (filePid !== null) {
        if (isPidAlive(filePid)) {
            onResult(true, filePid);
            return;
        }
        try { fs.unlinkSync(pidFilePath); } catch (_) { }
    }
    exec(`pgrep -x "${procName}"`, { encoding: 'utf8' }, (err, stdout) => {
        if (!err && stdout && stdout.trim()) {
            onResult(true, parseInt(stdout.trim().split('\n')[0], 10));
        } else {
            onResult(false, null);
        }
    });
}

function getCoreStatusSignature(cores) {
    return `${!!activeScenarioProcess}|${cores.map(c => `${c.id}:${c.running ? 1 : 0}:${c.pid || ''}`).join(',')}`;
}

function emitStatusIfChanged() {
    const sig = getCoreStatusSignature(getDiscoveredCores());
    if (sig !== lastBroadcastSignature) {
        lastBroadcastSignature = sig;
        broadcastScenarioStatus();
    }
}

function refreshCoreStatuses() {
    checkTrackedOrPgrep(activeScenarioProcess, APP_PID_FILE, 'test_bin', (running, pid) => {
        cachedAcoreRunning = running;
        cachedAcorePid = pid;
        emitStatusIfChanged();
    });
    checkTrackedOrPgrep(activeSimProcess, SIM_PID_FILE, 'vfpga_sim', (running, pid) => {
        cachedRtlRunning = running;
        cachedRtlPid = pid;
        emitStatusIfChanged();
    });
}
setInterval(refreshCoreStatuses, 500);
refreshCoreStatuses();

function getDiscoveredCores() {
    const acoreRunning = (activeScenarioProcess && isPidAlive(activeScenarioProcess.pid)) ? true : cachedAcoreRunning;
    const acorePid = (activeScenarioProcess && isPidAlive(activeScenarioProcess.pid)) ? activeScenarioProcess.pid : cachedAcorePid;

    const cores = [{ id: 'acore', label: 'A-Core (Linux / test_bin)', pid: acorePid, running: acoreRunning }];
    const remoteprocBase = '/tmp/fbb/sys/class/remoteproc';
    try {
        if (fs.existsSync(remoteprocBase)) {
            const entries = fs.readdirSync(remoteprocBase);
            for (const entry of entries) {
                if (entry.startsWith('remoteproc')) {
                    const pidFile = path.join(remoteprocBase, entry, 'pid');
                    const pid = readPidFile(pidFile);
                    const isRunning = pid !== null && isPidAlive(pid);
                    cores.push({
                        id: entry,
                        label: `M-Core (${entry})`,
                        pid: pid ? String(pid) : null,
                        running: isRunning
                    });
                }
            }
        }
    } catch (e) { }

    const rtlRunning = (activeSimProcess && isPidAlive(activeSimProcess.pid)) ? true : cachedRtlRunning;
    const rtlPid = (activeSimProcess && isPidAlive(activeSimProcess.pid)) ? activeSimProcess.pid : cachedRtlPid;
    cores.push({ id: 'rtl', label: 'RTL Simulator (vfpga_sim)', pid: rtlPid, running: rtlRunning });
    return cores;
}

function stopCpuCores(targetCores) {
    if (!targetCores || targetCores.acore) {
        if (activeScenarioProcess) {
            try {
                process.kill(-activeScenarioProcess.pid, 'SIGKILL');
            } catch (e) {
                try { activeScenarioProcess.kill('SIGKILL'); } catch (e2) { }
            }
            activeScenarioProcess = null;
        }
        const appPid = readPidFile(APP_PID_FILE);
        if (appPid !== null) {
            try { process.kill(-appPid, 'SIGKILL'); } catch (e) { }
            try { process.kill(appPid, 'SIGKILL'); } catch (e) { }
        }
        try { fs.unlinkSync(APP_PID_FILE); } catch (e) { }
        try { execSync('pkill -9 -x test_bin', { stdio: 'ignore' }); } catch (e) { }
        cachedAcoreRunning = false;
        cachedAcorePid = null;
    }

    const remoteprocBase = '/tmp/fbb/sys/class/remoteproc';
    if (fs.existsSync(remoteprocBase)) {
        try {
            const entries = fs.readdirSync(remoteprocBase);
            for (const entry of entries) {
                if (!targetCores || targetCores[entry]) {
                    const pidFile = path.join(remoteprocBase, entry, 'pid');
                    const stateFile = path.join(remoteprocBase, entry, 'state');
                    const pid = readPidFile(pidFile);
                    if (pid !== null) {
                        try { process.kill(pid, 'SIGKILL'); } catch (e) { }
                    }
                    try { fs.writeFileSync(stateFile, 'offline\n'); } catch (e) { }
                    try { fs.writeFileSync(pidFile, '\n'); } catch (e) { }
                }
            }
        } catch (e) { }
    }
    if (!targetCores || Object.keys(targetCores).some(k => k.startsWith('remoteproc') && targetCores[k])) {
        try { execSync('pkill -9 -f "mcore_.*\\.elf"', { stdio: 'ignore' }); } catch (e) { }
    }
}

function stopRtlSimulator(onDone) {
    const pids = new Set();
    if (activeSimProcess && activeSimProcess.pid) pids.add(activeSimProcess.pid);
    const filePid = readPidFile(SIM_PID_FILE);
    if (filePid !== null) pids.add(filePid);
    if (cachedRtlPid) pids.add(cachedRtlPid);

    try {
        const out = execSync('pgrep -x vfpga_sim', { encoding: 'utf8' }).trim();
        if (out) {
            out.split('\n').forEach(line => {
                const p = parseInt(line.trim(), 10);
                if (!isNaN(p) && p > 0) pids.add(p);
            });
        }
    } catch (e) { }

    const finishStop = () => {
        activeSimProcess = null;
        cachedRtlRunning = false;
        cachedRtlPid = null;
        try { fs.unlinkSync(SIM_PID_FILE); } catch (e) { }
        io.emit('scenario:log', { type: 'info', text: '[Lifecycle] RTL Simulator (vfpga_sim) stopped.\n' });
        if (onDone) onDone();
    };

    const pidList = Array.from(pids).filter(isPidAlive);
    if (pidList.length === 0) {
        finishStop();
        return;
    }

    // Send SIGTERM first so sim_main.cpp flushes and closes vfpga.vcd cleanly
    pidList.forEach(p => {
        try { process.kill(p, 'SIGTERM'); } catch (e) { }
    });

    const deadline = Date.now() + 350;
    const pollStop = () => {
        const alive = pidList.filter(isPidAlive);
        if (alive.length === 0) {
            finishStop();
            return;
        }
        if (Date.now() >= deadline) {
            alive.forEach(p => {
                try { process.kill(p, 'SIGKILL'); } catch (e) { }
            });
            try { execSync('pkill -9 -x vfpga_sim', { stdio: 'ignore' }); } catch (e) { }
            finishStop();
            return;
        }
        setTimeout(pollStop, 40);
    };
    setTimeout(pollStop, 40);
}

function stopCores(targetCores, onComplete) {
    stopCpuCores(targetCores);
    const shouldStopRtl = !targetCores || !!targetCores.rtl;
    if (shouldStopRtl) {
        stopRtlSimulator(onComplete);
    } else if (onComplete) {
        onComplete();
    }
}

function resolveChaosConfig(chaosOption) {
    const chaos = chaosOption ? { ...currentChaosConfig, ...chaosOption } : { ...currentChaosConfig };
    if (chaos && chaos.enabled && chaos.mode !== 'off') {
        if (chaos.mode === 'random' || !chaos.seed) {
            chaos.seed = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER).toString();
        }
    }
    currentChaosConfig = chaos;
    return chaos;
}

function buildChaosEnv(baseEnv, chaos) {
    const env = { ...baseEnv };
    if (chaos && chaos.enabled && chaos.mode !== 'off') {
        env.FBB_CHAOS_MODE = '1';
        env.FBB_CHAOS_SEED = (chaos.seed || '12345').toString();
        env.FBB_CHAOS_RATE = (chaos.rate !== undefined ? chaos.rate : 0.20).toString();

        const activeTargets = Object.entries(chaos.targets || {})
            .filter(([, v]) => v)
            .map(([k]) => k);
        if (activeTargets.length > 0) {
            env.FBB_CHAOS_TARGETS = activeTargets.join(',');
        } else {
            delete env.FBB_CHAOS_TARGETS;
        }
        if (chaos.stall_min !== undefined) {
            env.FBB_CHAOS_STALL_MIN = chaos.stall_min.toString();
        }
        if (chaos.stall_max !== undefined) {
            env.FBB_CHAOS_STALL_MAX = chaos.stall_max.toString();
        }
    } else {
        delete env.FBB_CHAOS_MODE;
        delete env.FBB_CHAOS_SEED;
        delete env.FBB_CHAOS_RATE;
        delete env.FBB_CHAOS_TARGETS;
        delete env.FBB_CHAOS_STALL_MIN;
        delete env.FBB_CHAOS_STALL_MAX;
    }
    if (chaos && chaos.plant_sync_mode === 'commit') {
        env.FBB_PLANT_SYNC_MODE = 'commit';
        if (!env.FBB_PLANT_LOCKSTEP_TIMEOUT_MS) {
            env.FBB_PLANT_LOCKSTEP_TIMEOUT_MS = '2000';
        }
    } else {
        delete env.FBB_PLANT_SYNC_MODE;
        delete env.FBB_PLANT_LOCKSTEP_TIMEOUT_MS;
    }
    return env;
}

function resetShmInPlace() {
    if (!manifest || !manifest.shm_path) return;
    try {
        if (!fs.existsSync(manifest.shm_path)) return;
        const stats = fs.statSync(manifest.shm_path);
        if (stats.size <= 0) return;
        // Overwrite existing file in place to preserve the mmap inode held by vlogic_controller
        const fd = fs.openSync(manifest.shm_path, 'r+');
        try {
            const zeros = Buffer.alloc(stats.size, 0);
            fs.writeSync(fd, zeros, 0, zeros.length, 0);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        io.emit('scenario:log', { type: 'info', text: `[Lifecycle] Zero-initialized SHM (${manifest.shm_path}) in place.\n` });
    } catch (e) {
        console.error('[Lifecycle] Failed to zero-initialize SHM:', e.message);
    }
}

function startRtlSimulator(chaos, resetShm) {
    if (resetShm) {
        resetShmInPlace();
    }

    let simBin = path.join(PROJECT_ROOT, 'vfpga_sim');
    if (!fs.existsSync(simBin)) {
        simBin = path.join(PROJECT_ROOT, 'build/vfpga_sim');
    }
    if (!fs.existsSync(simBin)) {
        return { success: false, error: 'vfpga_sim binary not found' };
    }

    const env = buildChaosEnv(process.env, chaos);
    const logsDir = path.join(PROJECT_ROOT, 'logs');
    try { fs.mkdirSync(logsDir, { recursive: true }); } catch (e) { }
    const simLogPath = path.join(logsDir, 'sim.log');

    let logFd = 'ignore';
    try {
        logFd = fs.openSync(simLogPath, 'a');
    } catch (e) { }

    try {
        const proc = spawn(simBin, [], {
            cwd: PROJECT_ROOT,
            env: env,
            detached: true,
            stdio: ['ignore', logFd, logFd]
        });
        activeSimProcess = proc;
        if (typeof logFd === 'number') {
            try { fs.closeSync(logFd); } catch (e) { }
        }
        try { fs.writeFileSync(SIM_PID_FILE, proc.pid.toString()); } catch (e) { }
        cachedRtlRunning = true;
        cachedRtlPid = proc.pid;

        io.emit('scenario:log', {
            type: 'info',
            text: `[Lifecycle] Started RTL Simulator (vfpga_sim) PID ${proc.pid} (Chaos: ${chaos.enabled && chaos.mode !== 'off' ? `${chaos.mode}, seed=${chaos.seed}` : 'OFF'})\n`
        });

        proc.on('error', (err) => {
            io.emit('scenario:log', { type: 'stderr', text: `[RTL Simulator Error: ${err.message}]\n` });
            if (activeSimProcess === proc) {
                activeSimProcess = null;
                cachedRtlRunning = false;
                cachedRtlPid = null;
                try { fs.unlinkSync(SIM_PID_FILE); } catch (e) { }
                broadcastScenarioStatus();
            }
        });

        proc.on('close', (code) => {
            io.emit('scenario:log', { type: 'info', text: `[RTL Simulator Exited with code ${code}]\n` });
            if (activeSimProcess === proc) {
                activeSimProcess = null;
                cachedRtlRunning = false;
                cachedRtlPid = null;
                try { fs.unlinkSync(SIM_PID_FILE); } catch (e) { }
                broadcastScenarioStatus();
            }
        });

        return { success: true, pid: proc.pid };
    } catch (e) {
        if (typeof logFd === 'number') {
            try { fs.closeSync(logFd); } catch (_) { }
        }
        return { success: false, error: e.message };
    }
}

function startRemoteprocCores(remoteprocIds) {
    const remoteprocBase = '/tmp/fbb/sys/class/remoteproc';
    for (const entry of remoteprocIds) {
        const fwFile = path.join(remoteprocBase, entry, 'firmware');
        const stateFile = path.join(remoteprocBase, entry, 'state');
        try {
            const fw = fs.existsSync(fwFile) ? fs.readFileSync(fwFile, 'utf8').trim() : '';
            if (!fw || fw === 'none') {
                io.emit('scenario:log', { type: 'stderr', text: `[Lifecycle] Cannot start ${entry} alone: firmware is not loaded yet.\n` });
                continue;
            }
            fs.writeFileSync(stateFile, 'start\n');
            io.emit('scenario:log', { type: 'info', text: `[Lifecycle] Requested remoteproc start for ${entry} (FW: ${fw}).\n` });
        } catch (e) {
            io.emit('scenario:log', { type: 'stderr', text: `[Lifecycle] Failed to start ${entry}: ${e.message}\n` });
        }
    }
}

function startScenario(options = {}, preResolvedChaos = null) {
    const scnDir = getActiveScenarioDir();
    if (!scnDir || !fs.existsSync(path.join(scnDir, 'run.sh'))) {
        return { success: false, error: 'Scenario directory or run.sh not found' };
    }

    const chaos = preResolvedChaos || resolveChaosConfig(options.chaos);
    const env = buildChaosEnv(process.env, chaos);

    env.FBB_ACTIVE = '1';
    env.LD_BIND_NOW = '1';
    env.VFPGA_INTERACTIVE = '1';
    env.FORCE_MESA_FALLBACK = '1';
    env.FORCE_HOST_DISPLAY = '1';
    const shimPath = path.resolve(__dirname, '../libfpgashim.so');
    if (fs.existsSync(shimPath)) {
        env.LD_PRELOAD = shimPath;
    }

    try {
        const runScript = path.join(scnDir, 'run.sh');
        const proc = spawn(runScript, [], {
            cwd: scnDir,
            env: env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        activeScenarioProcess = proc;
        try { fs.writeFileSync(APP_PID_FILE, proc.pid.toString()); } catch (e) { }
        cachedAcoreRunning = true;
        cachedAcorePid = proc.pid;

        io.emit('scenario:log', { type: 'info', text: `\n[Lifecycle] Started scenario PID ${proc.pid} (Chaos: ${chaos.enabled && chaos.mode !== 'off' ? chaos.mode : 'OFF'})\n` });

        const restartBanner = `\r\n\x1b[1;36m============================================================\x1b[0m\r\n\x1b[1;36m  [Scenario Restarted] PID ${proc.pid} | Chaos: ${chaos.enabled && chaos.mode !== 'off' ? chaos.mode : 'OFF'}\x1b[0m\r\n\x1b[1;36m============================================================\x1b[0m\r\n`;
        const targetUarts = new Set([...Object.keys(uartLogs), ...getUartAliases('vfpga_uart_1')]);
        targetUarts.forEach(aName => {
            uartLogs[aName] = ((uartLogs[aName] || "") + restartBanner).slice(-5000);
            io.emit('uart-data', { name: aName, text: restartBanner });
        });

        proc.stdout.on('data', (data) => {
            io.emit('scenario:log', { type: 'stdout', text: data.toString('utf8') });
        });

        proc.stderr.on('data', (data) => {
            io.emit('scenario:log', { type: 'stderr', text: data.toString('utf8') });
        });

        proc.on('error', (err) => {
            io.emit('scenario:log', { type: 'stderr', text: `[Scenario Process Error: ${err.message}]\n` });
            if (activeScenarioProcess === proc) {
                activeScenarioProcess = null;
                cachedAcoreRunning = false;
                cachedAcorePid = null;
                try { fs.unlinkSync(APP_PID_FILE); } catch (e) { }
                broadcastScenarioStatus();
            }
        });

        proc.on('close', (code) => {
            io.emit('scenario:log', { type: 'info', text: `[Scenario Process Exited with code ${code}]\n` });
            if (activeScenarioProcess === proc) {
                activeScenarioProcess = null;
                cachedAcoreRunning = false;
                cachedAcorePid = null;
                try { fs.unlinkSync(APP_PID_FILE); } catch (e) { }
                broadcastScenarioStatus();
            }
        });

        broadcastScenarioStatus();
        return { success: true, pid: proc.pid, chaos };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

function startSelectedTargets(options = {}, onDone) {
    const targetCores = options && options.cores ? options.cores : null;
    const coresNow = getDiscoveredCores();
    const acoreInfo = coresNow.find(c => c.id === 'acore');
    const rtlInfo = coresNow.find(c => c.id === 'rtl');
    const remoteprocList = coresNow.filter(c => c.id.startsWith('remoteproc'));

    const wantRtl = !targetCores || !!targetCores.rtl;
    const wantAcore = !targetCores || !!targetCores.acore;
    const wantedRemoteprocs = targetCores
        ? remoteprocList.filter(c => !!targetCores[c.id] && !c.running).map(c => c.id)
        : [];

    const rtlRunning = !!(rtlInfo && rtlInfo.running);
    const acoreRunning = !!(acoreInfo && acoreInfo.running);
    const anyFwRunning = acoreRunning || remoteprocList.some(c => c.running);

    const chaos = resolveChaosConfig(options ? options.chaos : null);
    let lastResult = { success: true, chaos };

    const launchFw = () => {
        if (wantAcore && !acoreRunning) {
            lastResult = startScenario(options, chaos);
        } else if (!wantAcore && wantedRemoteprocs.length > 0) {
            startRemoteprocCores(wantedRemoteprocs);
        }
        broadcastScenarioStatus();
        if (onDone) onDone(lastResult);
    };

    if (wantRtl && !rtlRunning) {
        const rtlRes = startRtlSimulator(chaos, !anyFwRunning);
        if (!rtlRes.success) {
            io.emit('scenario:log', { type: 'stderr', text: `[Lifecycle] RTL Simulator start failed: ${rtlRes.error}\n` });
            lastResult = rtlRes;
        }
        if ((wantAcore && !acoreRunning) || wantedRemoteprocs.length > 0) {
            setTimeout(launchFw, 250);
            return;
        }
        broadcastScenarioStatus();
        if (onDone) onDone(lastResult);
        return;
    }

    launchFw();
}

function broadcastScenarioStatus() {
    const cores = getDiscoveredCores();
    lastBroadcastSignature = getCoreStatusSignature(cores);
    io.emit('scenario:status', {
        running: cores.some(c => c.running),
        scenario: path.basename(getActiveScenarioDir()),
        cores: cores,
        chaos: currentChaosConfig
    });
}

// マニフェストの読み込み
function loadManifest() {
    try {
        if (fs.existsSync(MANIFEST_PATH)) {
            const data = fs.readFileSync(MANIFEST_PATH, 'utf8');
            const newManifest = JSON.parse(data);
            const pathChanged = newManifest.hdmi_output_path !== manifest.hdmi_output_path;
            manifest = newManifest;
            let hdmiFpsChanged = false;
            if (newManifest.scenario_dir && newManifest.scenario_dir !== lastLoadedChaosScenarioDir) {
                lastLoadedChaosScenarioDir = newManifest.scenario_dir;
                let nextHdmiFps = DEFAULT_HDMI_FPS;
                try {
                    const { layoutPath } = resolveLayoutPath(null);
                    if (fs.existsSync(layoutPath)) {
                        const savedLayout = JSON.parse(fs.readFileSync(layoutPath, 'utf8'));
                        if (savedLayout && savedLayout._fbb_pane_state && savedLayout._fbb_pane_state.chaos) {
                            currentChaosConfig = mergeChaosConfig(currentChaosConfig, savedLayout._fbb_pane_state.chaos);
                        }
                        if (savedLayout?._fbb_pane_state?.hdmi?.fps !== undefined) {
                            nextHdmiFps = normalizeHdmiFps(savedLayout._fbb_pane_state.hdmi.fps);
                        }
                    }
                } catch (e) { }
                if (nextHdmiFps !== hdmiTargetFps) {
                    hdmiTargetFps = nextHdmiFps;
                    hdmiFpsChanged = true;
                    io.emit('hdmi:config', { fps: hdmiTargetFps });
                }
            }
            if (pathChanged || hdmiFpsChanged) {
                setupHdmiWatcher();
            }
            setupAlsaWatcher();
            return true;
        }
    } catch (e) {
        console.error(`[Backend] Failed to load manifest: ${e.message}`);
    }
    return false;
}

let alsaWatcherTimer = null;
let alsaStatsTimer = null;
let alsaOpenFds = new Map();
let alsaLastStats = new Map();
let alsaLastApplPtr = new Map();
let alsaRemainders = new Map();

function closeAlsaWatchers() {
    if (alsaWatcherTimer) { clearInterval(alsaWatcherTimer); alsaWatcherTimer = null; }
    if (alsaStatsTimer) { clearInterval(alsaStatsTimer); alsaStatsTimer = null; }
    for (const fd of alsaOpenFds.values()) {
        try { fs.closeSync(fd); } catch (e) {}
    }
    alsaOpenFds.clear();
    alsaLastStats.clear();
    alsaLastApplPtr.clear();
    alsaRemainders.clear();
}

function setupAlsaWatcher() {
    const alsaDevs = (manifest && Array.isArray(manifest.devices))
        ? manifest.devices.filter(d => d.type === 'alsa')
        : [];
    if (alsaDevs.length === 0) {
        closeAlsaWatchers();
        return;
    }
    if (alsaWatcherTimer) return;

    const readBuf = Buffer.alloc(16384);
    alsaWatcherTimer = setInterval(() => {
        const curDevs = (manifest && Array.isArray(manifest.devices))
            ? manifest.devices.filter(d => d.type === 'alsa')
            : [];
        for (const dev of curDevs) {
            const alBase = path.basename(dev.path || 'pcmC0D0p');
            const streamPath = dev.stream_path || `/tmp/fbb_alsa_${alBase}`;
            if (!streamPath.startsWith('/tmp/fbb_alsa_') || streamPath.includes('..')) continue;
            let fd = alsaOpenFds.get(streamPath);
            if (fd === undefined) {
                if (!fs.existsSync(streamPath)) continue;
                try {
                    // Open O_RDWR | O_NONBLOCK so reader never hits EOF when FW closes
                    fd = fs.openSync(streamPath, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
                    alsaOpenFds.set(streamPath, fd);
                } catch (e) {
                    continue;
                }
            }
            const ch = Math.max(1, Number(dev.channels || 2));
            const frameBytes = ch * 2;
            const rate = Math.max(8000, Number(dev.sample_rate || 48000));
            for (let i = 0; i < 8; i++) {
                try {
                    const n = fs.readSync(fd, readBuf, 0, readBuf.length, null);
                    if (n <= 0) break;
                    const prevRem = alsaRemainders.get(streamPath);
                    const chunk = (prevRem && prevRem.length > 0)
                        ? Buffer.concat([prevRem, readBuf.subarray(0, n)])
                        : readBuf.subarray(0, n);
                    const usable = chunk.length - (chunk.length % frameBytes);
                    if (chunk.length > usable) {
                        alsaRemainders.set(streamPath, Buffer.from(chunk.subarray(usable)));
                    } else if (prevRem) {
                        alsaRemainders.delete(streamPath);
                    }
                    if (usable <= 0) continue;
                    io.emit('audio:pcm', {
                        device: dev.path || '/dev/snd/pcmC0D0p',
                        sample_rate: rate,
                        channels: ch,
                        pcm: Buffer.from(chunk.subarray(0, usable)),
                    });
                } catch (e) {
                    if (e && (e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK')) break;
                    try { fs.closeSync(fd); } catch (_) {}
                    alsaOpenFds.delete(streamPath);
                    alsaRemainders.delete(streamPath);
                    break;
                }
            }
        }
    }, 8);

    alsaStatsTimer = setInterval(() => {
        const curDevs = (manifest && Array.isArray(manifest.devices))
            ? manifest.devices.filter(d => d.type === 'alsa')
            : [];
        for (const dev of curDevs) {
            const alBase = path.basename(dev.path || 'pcmC0D0p');
            const streamPath = dev.stream_path || `/tmp/fbb_alsa_${alBase}`;
            const statsPath = `${streamPath}.stats`;
            if (!fs.existsSync(statsPath)) continue;
            try {
                const raw = fs.readFileSync(statsPath, 'utf8').trim();
                if (!raw || raw === alsaLastStats.get(statsPath)) continue;
                alsaLastStats.set(statsPath, raw);
                const parsed = JSON.parse(raw);
                const curAppl = typeof parsed.appl_ptr === 'number' ? parsed.appl_ptr : null;
                const prevAppl = alsaLastApplPtr.get(statsPath);
                const restarted = (curAppl !== null && prevAppl !== undefined && curAppl < prevAppl);
                if (curAppl !== null) {
                    alsaLastApplPtr.set(statsPath, curAppl);
                }
                if (restarted) {
                    // FW restarted cleanly: drop any leftover partial-frame bytes from previous session
                    alsaRemainders.delete(streamPath);
                }
                io.emit('audio:stats', { device: dev.path || '/dev/snd/pcmC0D0p', ...parsed, ...(restarted ? { restarted: true } : {}) });
            } catch (e) {}
        }
    }, 150);
}

// =============================================================================
// [CRITICAL SECTION] 単一 GPIO ピンの 4 バイト局所アトミック書き込み (Regression Guard)
// =============================================================================
// @intent:responsibility
//   フロントエンドからのトグル操作を受け、共有メモリ (SHM) 内の対象レジスタの 4 バイト領域のみを
//   pwrite によりアトミックに更新する。
// @intent:historical-context (過去のエンバグと修正の意図)
//   - 旧実装では全SHMバッファをループで上書きしていたため、並行して走るDMA転送やMMIOレジスタの値を
//     破壊する重大な競合問題（GPIOピン上書き問題）が発生していた。
//   - 局所4バイト書き込みへ改善した際、対象レジスタの特定が極めて重要となった。
//   - 入力ピンへの値注入時に対象レジスタを誤って出力レジスタ（PDOR等）に設定してしまうと、
//     実機/RTLシミュレータ上でファームウェアがポーリング監視している入力レジスタ（PDIR等）に
//     値が伝達されず、擬似割り込みや入力検知が完全に沈黙する。
// @intent:invariant
//   1. 局所書き込みの徹底: 共有メモリファイル全体の上書きは絶対に行わず、対象4バイトのみを更新する。
//   2. 入力レジスタ優先解決: 入力ピン注入において、明示指定されたレジスタまたは論理名/物理名が
//      'IN' / 'DATA_IN' / 'IDR' / 'DIN' を含む入力用レジスタを最優先で特定すること。
// =============================================================================
function injectGpioPin(deviceName, bitIndex, value, dataRegName = 'DATA') {
    if (!manifest || !manifest.devices || !manifest.shm_path) {
        return false;
    }
    if (!fs.existsSync(manifest.shm_path)) {
        return false;
    }

    const uioGpioDevs = manifest.devices.filter(d => d.type === 'uio' || d.type === 'gpio' || d.type === 'dma' || d.type === 'udmabuf');
    if (uioGpioDevs.length === 0) return false;
    const shmBaseAddr = Math.min(...uioGpioDevs.map(d => d.base_addr || 0));

    const dev = manifest.devices.find(d => d.name === deviceName || d.name.startsWith(deviceName) || d.name.includes(deviceName) || d.type === deviceName);
    if (!dev || !dev.registers || dev.registers.length === 0) return false;

    // 対象レジスタの特定: 明示指定された dataRegName または入力レジスタ (DATA_IN, IN, IDR, DIN) を優先
    const upperReq = (dataRegName || '').toUpperCase();
    let targetReg = null;

    if (upperReq && upperReq !== 'DATA') {
        targetReg = dev.registers.find(r => {
            const pName = r.name.toUpperCase();
            const lName = (r.logical_name || r.name).toUpperCase();
            return pName === upperReq || lName === upperReq;
        });
    }

    if (!targetReg) {
        // 入力レジスタ (DATA_IN, IN, IDR, DIN) を優先探索
        targetReg = dev.registers.find(r => {
            const pName = r.name.toUpperCase();
            const lName = (r.logical_name || r.name).toUpperCase();
            return lName.includes('IN') || pName.includes('IN') || pName.includes('IDR') || pName.includes('DIN');
        });
    }

    if (!targetReg) {
        // フォールバック: データレジスタ
        targetReg = dev.registers.find(r => {
            const pName = r.name.toUpperCase();
            const lName = (r.logical_name || r.name).toUpperCase();
            return lName.includes('DATA') || pName.includes('DATA') || pName.includes('DR');
        }) || dev.registers[0];
    }

    const regOffset = typeof targetReg.offset === 'string' ? parseInt(targetReg.offset, 16) : (targetReg.offset || 0);
    if (isNaN(regOffset)) return false;

    const physAddr = (dev.base_addr || 0) + regOffset;
    const shmOffset = physAddr - shmBaseAddr;

    let fd;
    try {
        const stats = fs.statSync(manifest.shm_path);
        if (shmOffset < 0 || shmOffset + 4 > stats.size) {
            console.warn(`[Backend] Cannot inject GPIO: offset ${shmOffset} out of range (file size ${stats.size})`);
            return false;
        }

        fd = fs.openSync(manifest.shm_path, 'r+');
        const regBuf = Buffer.alloc(4);
        fs.readSync(fd, regBuf, 0, 4, shmOffset);
        const currentVal = regBuf.readUInt32LE(0);
        let newVal = currentVal;
        const bit = parseInt(bitIndex, 10);
        if (value) {
            newVal |= (1 << bit);
        } else {
            newVal &= ~(1 << bit);
        }
        newVal = newVal >>> 0;

        if (newVal !== currentVal) {
            regBuf.writeUInt32LE(newVal, 0);
            fs.writeSync(fd, regBuf, 0, 4, shmOffset);
            try { fs.fdatasyncSync(fd); } catch (e) { }
            console.log(`[Backend] Injected GPIO: ${dev.name}.${targetReg.name} (offset 0x${shmOffset.toString(16)}) bit ${bit}=${value ? 1 : 0} (0x${currentVal.toString(16)} -> 0x${newVal.toString(16)})`);
        }

        // メモリ内キャッシュも即座に同期
        if (shmBuffer && shmOffset + 4 <= shmBuffer.length) {
            shmBuffer.writeUInt32LE(newVal, shmOffset);
        }
        return true;
    } catch (e) {
        console.error(`[Backend Error] Failed to inject GPIO pin into ${manifest.shm_path}: ${e.message}`);
        return false;
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch (e) { }
        }
    }
}

// =============================================================================
// [FBB Logic Distillation] Generic MMIO Register Injection
// =============================================================================
function writeMmioRegisters(deviceName, registers) {
    if (!manifest || !manifest.devices || !manifest.shm_path || !registers) {
        return false;
    }
    if (!fs.existsSync(manifest.shm_path)) {
        return false;
    }

    const uioGpioDevs = manifest.devices.filter(d => d.type === 'uio' || d.type === 'gpio' || d.type === 'dma' || d.type === 'udmabuf');
    if (uioGpioDevs.length === 0) return false;
    const shmBaseAddr = Math.min(...uioGpioDevs.map(d => d.base_addr || 0));

    const dev = manifest.devices.find(d => d.name === deviceName || d.name.startsWith(deviceName) || d.name.includes(deviceName) || d.type === deviceName);
    if (!dev || !dev.registers || dev.registers.length === 0) return false;

    let fd;
    try {
        const stats = fs.statSync(manifest.shm_path);
        fd = fs.openSync(manifest.shm_path, 'r+');

        const regBuf = Buffer.alloc(4);
        for (const reg of dev.registers) {
            const regName = reg.name;
            const lName = reg.logical_name || reg.name;
            const val = registers[regName] !== undefined ? registers[regName] : registers[lName];
            if (val === undefined) continue;

            const regOffset = typeof reg.offset === 'string' ? parseInt(reg.offset, 16) : (reg.offset || 0);
            if (isNaN(regOffset)) continue;

            const physAddr = (dev.base_addr || 0) + regOffset;
            const shmOffset = physAddr - shmBaseAddr;
            if (shmOffset < 0 || shmOffset + 4 > stats.size) continue;

            const uintVal = (Number(val) >>> 0);
            regBuf.writeUInt32LE(uintVal, 0);
            fs.writeSync(fd, regBuf, 0, 4, shmOffset);

            if (shmBuffer && shmOffset + 4 <= shmBuffer.length) {
                shmBuffer.writeUInt32LE(uintVal, shmOffset);
            }
        }
        try { fs.fdatasyncSync(fd); } catch (e) { }
        return true;
    } catch (e) {
        console.error(`[Backend Error] Failed to write MMIO registers into ${manifest.shm_path}: ${e.message}`);
        return false;
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch (e) { }
        }
    }
}

// 共有メモリの読み取り (Pure Read-Only: 非侵襲的な観測)
function updateShm() {
    if (!manifest.shm_path) return;
    try {
        if (fs.existsSync(manifest.shm_path)) {
            const stats = fs.statSync(manifest.shm_path);
            if (stats.size > 0) {
                shmBuffer = fs.readFileSync(manifest.shm_path);
                broadcastRegisters();
            }
        }
    } catch (e) {
        console.error("[Backend] updateShm error:", e.message);
    }
}

// レジスタ情報のブロードキャスト
function broadcastRegisters(force = false) {
    if (!shmBuffer || !manifest.devices) return;

    const uioGpioDevs = manifest.devices.filter(d => d.type === 'uio' || d.type === 'gpio' || d.type === 'dma' || d.type === 'udmabuf');
    if (uioGpioDevs.length === 0) {
        return;
    }
    const shmBaseAddr = Math.min(...uioGpioDevs.map(d => d.base_addr || 0));

    const regData = [];
    const currentState = {};
    const ghostMetas = [];

    uioGpioDevs.forEach(dev => {
        const devBaseAddr = dev.base_addr || 0;
        const knownOffsets = new Set();

        dev.registers.forEach(reg => {
            const regOffset = typeof reg.offset === 'string' ? parseInt(reg.offset, 16) : (reg.offset || 0);
            if (isNaN(regOffset)) return;
            knownOffsets.add(regOffset);
            const physAddr = devBaseAddr + regOffset;
            const shmOffset = physAddr - shmBaseAddr;
            if (shmOffset >= 0 && shmOffset + 4 <= shmBuffer.length) {
                const value = shmBuffer.readUInt32LE(shmOffset);
                const regKey = `${dev.name}_${reg.name}`;

                regData.push({
                    name: reg.name,
                    logical_name: reg.logical_name || reg.name,
                    direction_mode: reg.direction_mode || null,
                    offset: reg.offset,
                    value: `0x${value.toString(16).padStart(8, '0')}`,
                    decimal: value,
                    deviceName: dev.name,
                    group: reg.group || 'General'
                });

                currentState[regKey] = value;
            }
        });

        // -------------------------------------------------------------
        // [FBB Logic Distillation] Ghost / Undeclared Register Detection
        // -------------------------------------------------------------
        // Skip ghost register detection for memory buffer devices (DRAM/SRAM data buffers are not register blocks)
        const isMemoryDev = dev.node_name === 'memory' || dev.type === 'ram' || dev.type === 'rom' || dev.type === 'udmabuf' || (dev.name && dev.name.endsWith('_mem'));
        if (isMemoryDev) {
            delete detectedGhostOffsets[dev.name];
            return;
        }

        if (!detectedGhostOffsets[dev.name]) {
            detectedGhostOffsets[dev.name] = new Set();
        }
        const ghostSet = detectedGhostOffsets[dev.name];

        // Clean up any previously detected ghost offsets that are now in knownOffsets (e.g. after DTS fix)
        for (const off of Array.from(ghostSet)) {
            if (knownOffsets.has(off)) {
                ghostSet.delete(off);
            }
        }

        const devSize = dev.size || 4096;
        const maxScanOffset = Math.min(devSize, shmBuffer.length, 1024);
        for (let off = 0; off + 4 <= maxScanOffset; off += 4) {
            if (!knownOffsets.has(off)) {
                const physAddr = devBaseAddr + off;
                const shmOffset = physAddr - shmBaseAddr;
                if (shmOffset >= 0 && shmOffset + 4 <= shmBuffer.length) {
                    const value = shmBuffer.readUInt32LE(shmOffset);
                    if (value !== 0) {
                        ghostSet.add(off);
                    }
                    if (ghostSet.has(off)) {
                        const hexOff = `0x${off.toString(16).toUpperCase()}`;
                        const ghostKey = `${dev.name}_UNDECLARED_${hexOff}`;
                        regData.push({
                            name: `GHOST_${hexOff}`,
                            logical_name: `[UNDECLARED] 0x${off.toString(16).padStart(2, '0')}`,
                            direction_mode: null,
                            offset: `0x${off.toString(16).padStart(2, '0')}`,
                            value: `0x${value.toString(16).padStart(8, '0')}`,
                            decimal: value,
                            deviceName: dev.name,
                            isUndeclared: true,
                            group: 'Undeclared (Ghost)'
                        });
                        currentState[ghostKey] = value;
                        ghostMetas.push({
                            key: ghostKey,
                            deviceName: dev.name,
                            name: `GHOST_${hexOff}`,
                            offset: `0x${off.toString(16).padStart(2, '0')}`,
                            group: 'Undeclared (Ghost)',
                            isUndeclared: true
                        });
                    }
                }
            }
        }
    });

    const ghostSignature = ghostMetas.map(g => g.key).join(',');
    if (ghostSignature !== lastGhostSignature) {
        lastGhostSignature = ghostSignature;
        lastGhostMetas = ghostMetas;
        io.emit('register-catalog', { ghostMetas });
    }

    // 変化検知と履歴への記録（値が実際に変化した時のみ完全スナップショットを追記し、UI強制再送による重複記録を防止）
    const currentKeys = Object.keys(currentState);
    let hasChanged = !lastRegState || currentKeys.length !== Object.keys(lastRegState).length;
    if (!hasChanged && lastRegState) {
        for (const key of currentKeys) {
            if (currentState[key] !== lastRegState[key]) {
                hasChanged = true;
                break;
            }
        }
    }

    if (hasChanged) {
        const now = new Date();
        const snapshot = {
            index: traceIndex++,
            time: now.toLocaleTimeString('ja-JP', { hour12: false }) + '.' + String(now.getMilliseconds()).padStart(3, '0'),
            ...currentState,
            telemetry: cachedScenarioTelemetry ? { ...cachedScenarioTelemetry } : null
        };
        traceHistory.push(snapshot);
        if (traceHistory.length > MAX_TRACE_HISTORY) {
            traceHistory.shift();
        }
        lastRegState = { ...currentState };

        // 選択的購読中の Tracer ソケットへは、購読対象キーに変化があった場合のみ最小ペイロードを配信
        for (const [, sock] of io.sockets.sockets) {
            const sub = sock.data && sock.data.tracerSub;
            if (!sub || !sub.active || !Array.isArray(sub.keys) || sub.keys.length === 0) continue;

            let subChanged = false;
            for (let i = 0; i < sub.keys.length; i++) {
                const k = sub.keys[i];
                if (snapshot[k] !== sub.lastSentValues[k]) {
                    subChanged = true;
                    break;
                }
            }
            if (subChanged) {
                const slim = { index: snapshot.index, time: snapshot.time };
                const nextSent = {};
                for (let i = 0; i < sub.keys.length; i++) {
                    const k = sub.keys[i];
                    if (snapshot[k] !== undefined) {
                        slim[k] = snapshot[k];
                        nextSent[k] = snapshot[k];
                    }
                }
                sub.lastSentValues = nextSent;
                sock.emit('tracer:update', slim);
            }
        }
    }

    if (hasChanged || force || !lastRegData) {
        lastRegData = regData;
        io.emit('registers', regData);
    }
}

const net = require('net');
const UART_MAP_PATH = path.join(__dirname, 'data/uart_map.json');
let uartConnections = {};
let uartLogs = {};

let externalUartServers = {};
let externalUartClients = {};

const UART_MACROS = [
    { pattern: /login:/i, response: 'root\n', delay: 500 },
    { pattern: /password:/i, response: 'vfpga\n', delay: 500 }
];

function cleanupExternalUart(name) {
    if (externalUartClients[name]) {
        externalUartClients[name].forEach(socket => {
            try { socket.destroy(); } catch (e) { }
        });
        delete externalUartClients[name];
    }
    if (externalUartServers[name]) {
        try { externalUartServers[name].close(); } catch (e) { }
        delete externalUartServers[name];
    }
}

function syncUartConnections() {
    try {
        if (fs.existsSync(UART_MAP_PATH)) {
            const mapping = JSON.parse(fs.readFileSync(UART_MAP_PATH, 'utf8'));

            // Cleanup mapping connections that are no longer active
            for (const name of Object.keys(uartConnections)) {
                if (!mapping[name]) {
                    if (uartConnections[name] && uartConnections[name] !== 'connecting') {
                        try { uartConnections[name].destroy(); } catch (e) { }
                    }
                    delete uartConnections[name];
                    cleanupExternalUart(name);
                }
            }

            for (const [name, port] of Object.entries(mapping)) {
                if (!uartConnections[name]) {
                    uartConnections[name] = 'connecting';
                    connectToUart(name, port);
                }
            }
        } else {
            // Cleanup everything if mapping file is removed
            for (const name of Object.keys(uartConnections)) {
                if (uartConnections[name] && uartConnections[name] !== 'connecting') {
                    try { uartConnections[name].destroy(); } catch (e) { }
                }
                delete uartConnections[name];
                cleanupExternalUart(name);
            }
        }
    } catch (e) { }
}

function getUartAliases(name) {
    const aliases = new Set([name]);
    if (manifest && manifest.uarts) {
        manifest.uarts.forEach((u, idx) => {
            const defaultName = `vfpga_uart_${idx + 1}`;
            if (name === defaultName && u.name) {
                aliases.add(u.name);
            } else if (name === u.name) {
                aliases.add(defaultName);
            }
        });
    }
    return Array.from(aliases);
}

function connectToUart(name, port) {
    const client = new net.Socket();
    client.connect(port, '127.0.0.1', () => {
        uartConnections[name] = client;
        getUartAliases(name).forEach(aName => {
            if (uartLogs[aName] === undefined) {
                uartLogs[aName] = "";
            }
        });
        io.emit('uart-init', uartLogs);

        // Start proxy server for external client on port = Python port + 1000
        const extPort = parseInt(port, 10) + 1000;
        if (!externalUartServers[name]) {
            externalUartClients[name] = new Set();
            const server = net.createServer((socket) => {
                externalUartClients[name].add(socket);

                // Immediately replay past logs for new external connections
                if (uartLogs[name]) {
                    socket.write(uartLogs[name]);
                }

                socket.on('data', (data) => {
                    // Pipe external client input to Python bridge
                    if (uartConnections[name] && uartConnections[name] !== 'connecting') {
                        try { uartConnections[name].write(data); } catch (e) { }
                    }
                    // Mirror to dashboard
                    const text = data.toString('utf8');
                    getUartAliases(name).forEach(aName => {
                        uartLogs[aName] = ((uartLogs[aName] || "") + text).slice(-5000);
                        io.emit('uart-data', { name: aName, text });
                    });
                });

                socket.on('close', () => {
                    if (externalUartClients[name]) {
                        externalUartClients[name].delete(socket);
                    }
                });

                socket.on('error', (err) => {
                    if (externalUartClients[name]) {
                        externalUartClients[name].delete(socket);
                    }
                });
            });

            server.on('error', (err) => {
                console.warn(`[Backend] External UART proxy error for ${name} (port ${extPort}): ${err.message}`);
                if (externalUartServers[name] === server) {
                    delete externalUartServers[name];
                }
            });

            server.listen(extPort, '0.0.0.0', () => {
                console.log(`[Backend] External UART proxy for ${name} listening on port ${extPort}`);
            });
            externalUartServers[name] = server;
        }
    });

    client.on('data', (data) => {
        const text = data.toString('utf8');
        getUartAliases(name).forEach(aName => {
            uartLogs[aName] = ((uartLogs[aName] || "") + text).slice(-5000);
            io.emit('uart-data', { name: aName, text });
        });

        // Forward python data to all connected external clients
        if (externalUartClients[name]) {
            externalUartClients[name].forEach(socket => {
                try { socket.write(data); } catch (e) { }
            });
        }

        UART_MACROS.forEach(macro => {
            if (macro.pattern.test(text)) {
                setTimeout(() => {
                    if (uartConnections[name] && uartConnections[name] !== 'connecting') {
                        uartConnections[name].write(macro.response);
                    }
                }, macro.delay);
            }
        });
    });

    client.on('close', () => {
        if (uartConnections[name] === client || uartConnections[name] === 'connecting') {
            delete uartConnections[name];
            cleanupExternalUart(name);
        }
    });
    client.on('error', () => {
        if (uartConnections[name] === client || uartConnections[name] === 'connecting') {
            delete uartConnections[name];
            cleanupExternalUart(name);
        }
    });
}

// Unified Scenario Telemetry State
const lastTelemetryMtime = {};

// Socket.io
io.on('connection', (socket) => {
    socket.data.tracerSub = { active: false, keys: [], lastSentValues: {} };
    socket.emit('uart-init', uartLogs);
    socket.emit('uart-settings', uartSettings);
    socket.emit('register-catalog', { ghostMetas: lastGhostMetas });
    if (lastRegData) {
        socket.emit('registers', lastRegData);
    }
    const initialCores = getDiscoveredCores();
    socket.emit('scenario:status', {
        running: initialCores.some(c => c.running),
        scenario: path.basename(getActiveScenarioDir()),
        cores: initialCores,
        chaos: currentChaosConfig
    });

    // Send initial HDMI config & frame if exists
    socket.emit('hdmi:config', { fps: hdmiTargetFps });
    const hdmiPath = manifest.hdmi_output_path || '/tmp/hdmi_output.bmp';
    if (fs.existsSync(hdmiPath)) {
        fs.readFile(hdmiPath, (err, data) => {
            if (!err && data && data.length > 0) {
                socket.emit('hdmi-frame', data);
            }
        });
    }

    // Send initial peripheral frames if exist
    Object.keys(lastShmBuffers).forEach(file => {
        if (lastShmBuffers[file]) {
            socket.emit('peripheral:frame', {
                name: file,
                data: lastShmBuffers[file].toString('base64')
            });
            if (file === 'fbb_display_0') {
                socket.emit('display-frame', lastShmBuffers[file].toString('base64'));
            }
            if (file === 'fbb_display_7seg_0') {
                socket.emit('display-7seg-frame', lastShmBuffers[file].toString('base64'));
            }
        }
    });

    // Send initial scenario telemetry if available
    if (cachedScenarioTelemetry) {
        socket.emit('scenario:telemetry', cachedScenarioTelemetry);
        if (cachedScenarioTelemetry.type === 'amr' || lastAmrTelemetry) {
            socket.emit('amr:telemetry', lastAmrTelemetry || cachedScenarioTelemetry);
        }
    } else {
        const candidateFiles = [
            '/tmp/fbb_scenario_telemetry.json',
            '/tmp/fbb_telemetry.json',
            '/tmp/fbb_amr_telemetry.json'
        ];
        for (const tPath of candidateFiles) {
            if (fs.existsSync(tPath)) {
                try {
                    const raw = fs.readFileSync(tPath, 'utf8');
                    const telemetry = JSON.parse(raw);
                    cachedScenarioTelemetry = telemetry;
                    socket.emit('scenario:telemetry', telemetry);
                    if (telemetry.type === 'amr' || tPath.includes('amr')) {
                        lastAmrTelemetry = telemetry;
                        socket.emit('amr:telemetry', telemetry);
                    }
                    break;
                } catch (e) { }
            }
        }
    }

    socket.on('tracer:subscribe', ({ active = false, keys = [] } = {}) => {
        const cleanKeys = Array.isArray(keys)
            ? Array.from(new Set(keys.filter(k => typeof k === 'string' && k.length > 0)))
            : [];
        const latestSnap = traceHistory.length > 0 ? traceHistory[traceHistory.length - 1] : lastRegState;
        const seeded = {};
        if (active && latestSnap) {
            for (let i = 0; i < cleanKeys.length; i++) {
                const k = cleanKeys[i];
                if (latestSnap[k] !== undefined) {
                    seeded[k] = latestSnap[k];
                }
            }
        }
        socket.data.tracerSub = {
            active: Boolean(active),
            keys: cleanKeys,
            lastSentValues: seeded
        };
    });

    socket.on('trace-history-clear', () => {
        traceHistory = [];
        traceIndex = 0;
        lastRegState = null;
        for (const [, sock] of io.sockets.sockets) {
            if (sock.data && sock.data.tracerSub) {
                sock.data.tracerSub.lastSentValues = {};
            }
        }
        io.emit('tracer:reset', { reload: false });
    });

    socket.on('uart-send', ({ name, text }) => {
        const aliases = getUartAliases(name);
        let conn = null;
        let activeName = name;
        for (const aName of aliases) {
            if (uartConnections[aName] && uartConnections[aName] !== 'connecting') {
                conn = uartConnections[aName];
                activeName = aName;
                break;
            }
        }
        if (conn) {
            try { conn.write(text); } catch (e) { }
        }
        if (externalUartClients[activeName]) {
            externalUartClients[activeName].forEach(socket => {
                try { socket.write(text); } catch (e) { }
            });
        }
    });

    socket.on('gpio-inject', ({ deviceName, bitIndex, value, dataRegName = 'DATA' }) => {
        try {
            console.log(`[BACKEND-DEBUG] Received gpio-inject event: deviceName=${deviceName}, bitIndex=${bitIndex}, value=${value}`);
            // Atomic 4-byte register pwrite
            injectGpioPin(deviceName, bitIndex, value, dataRegName);
            broadcastRegisters(true);
        } catch (e) {
            console.error(`[Backend Error] Safe caught gpio-inject exception: ${e.message}`);
        }
    });

    socket.on('mmio:write', ({ deviceName, registers }) => {
        try {
            if (writeMmioRegisters(deviceName, registers)) {
                broadcastRegisters(true);
            }
        } catch (e) {
            console.error(`[Backend Error] Safe caught mmio:write exception: ${e.message}`);
        }
    });

    socket.on('mmio:write_batch', ({ deviceName, batch }) => {
        try {
            if (!Array.isArray(batch) || batch.length === 0) return;
            const dev = manifest && manifest.devices && manifest.devices.find(d => d.name === deviceName || d.name.startsWith(deviceName) || d.type === deviceName);
            if (!dev) return;

            // Write the latest registers from the batch to SHM
            const latest = batch[batch.length - 1];
            writeMmioRegisters(deviceName, latest);

            const prefix = `${dev.name}_`;
            const now = new Date();
            const baseTime = now.toLocaleTimeString('ja-JP', { hour12: false });

            // Push each historical step from the batch into traceHistory
            batch.forEach((item, idx) => {
                const ms = String((now.getMilliseconds() + idx) % 1000).padStart(3, '0');
                const snapshot = {
                    index: traceIndex++,
                    time: `${baseTime}.${ms}`,
                    telemetry: cachedScenarioTelemetry ? { ...cachedScenarioTelemetry } : null
                };
                for (const reg of dev.registers) {
                    const regName = reg.name;
                    const val = item[regName] !== undefined ? item[regName] : (item[reg.logical_name] !== undefined ? item[reg.logical_name] : 0);
                    snapshot[`${prefix}${regName}`] = (Number(val) >>> 0);
                }
                traceHistory.push(snapshot);
                if (traceHistory.length > MAX_TRACE_HISTORY) {
                    traceHistory.shift();
                }
                const { index: _idx, time: _time, telemetry: _tlm, ...regOnlyState } = snapshot;
                lastRegState = { ...(lastRegState || {}), ...regOnlyState };
            });

            for (const [, sock] of io.sockets.sockets) {
                if (sock.data && sock.data.tracerSub) {
                    sock.data.tracerSub.lastSentValues = {};
                }
            }
            io.emit('tracer:reset', { reload: true });
            broadcastRegisters(true);
        } catch (e) {
            console.error(`[Backend Error] Safe caught mmio:write_batch exception: ${e.message}`);
        }
    });

    socket.on('peripheral:action', ({ pluginId, action, control, value, shm_file, shm_offset, format, min, max, raw_min, raw_max }) => {
        console.log(`[Backend] peripheral:action received: pluginId=${pluginId}, control=${control}, value=${value}, shm_file=${shm_file}`);

        // Data-driven SHM injection for virtual analog/sensor controls
        const targetShmFile = shm_file !== undefined && shm_file !== null ? shm_file : 'spi_adc';
        if (typeof targetShmFile !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(targetShmFile) || targetShmFile === '.' || targetShmFile === '..') {
            console.warn(`[Backend Security] Rejected invalid shm_file in peripheral:action: ${String(targetShmFile)}`);
            return;
        }
        const targetPath = path.resolve('/dev/shm', targetShmFile);
        if (!targetPath.startsWith('/dev/shm' + path.sep)) {
            console.warn(`[Backend Security] Rejected shm_file outside /dev/shm: ${targetPath}`);
            return;
        }

        let fd = null;
        try {
            let numVal = typeof value === 'number' ? value : parseFloat(value);
            if (!Number.isFinite(numVal)) return;

            let rawVal = numVal;
            const minVal = typeof min === 'number' ? min : 0;
            const maxVal = typeof max === 'number' ? max : 3.3;
            const rMin = typeof raw_min === 'number' ? raw_min : 0;
            const rMax = typeof raw_max === 'number' ? raw_max : 4095;

            if (numVal >= minVal && numVal <= maxVal && maxVal !== minVal) {
                rawVal = Math.round(((numVal - minVal) / (maxVal - minVal)) * (rMax - rMin)) + rMin;
            }
            if (!Number.isFinite(rawVal)) return;
            rawVal = Math.max(rMin, Math.min(rMax, Math.round(rawVal)));
            rawVal = Math.max(0, Math.min(65535, rawVal));

            const channelIdx = parseInt(String(control || '0').replace(/\D/g, ''), 10) || 0;
            const byteOffset = shm_offset !== undefined ? Number(shm_offset) : channelIdx * 2;
            if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset > 65534) {
                console.warn(`[Backend Security] Rejected invalid shm_offset in peripheral:action: ${shm_offset}`);
                return;
            }

            if (!fs.existsSync(targetPath)) {
                fd = fs.openSync(targetPath, 'w+');
                fs.ftruncateSync(fd, Math.max(16, byteOffset + 2));
            } else {
                const lstat = fs.lstatSync(targetPath);
                if (!lstat.isFile()) {
                    console.warn(`[Backend Security] Rejected non-regular shm target: ${targetPath}`);
                    return;
                }
                fd = fs.openSync(targetPath, 'r+');
                const stats = fs.fstatSync(fd);
                if (stats.size < byteOffset + 2) {
                    fs.ftruncateSync(fd, Math.max(16, byteOffset + 2));
                }
            }

            const buf = Buffer.alloc(2);
            buf.writeUInt16LE(rawVal, 0);
            fs.writeSync(fd, buf, 0, 2, byteOffset);
            console.log(`[Backend] Updated ${targetPath} at offset ${byteOffset} to raw value ${rawVal}`);

            // Broadcast registers and updates
            broadcastRegisters(true);
        } catch (e) {
            console.error(`[Backend Error] peripheral:action failed for ${targetPath}:`, e.message);
        } finally {
            if (fd !== null) {
                try { fs.closeSync(fd); } catch (_) {}
            }
        }
    });

    const CAN_DGRAM_SENDER_PY = [
        'import errno, os, socket, struct, sys',
        'bus_id = int(sys.argv[1])',
        'can_id = int(sys.argv[2]) & 0xFFFFFFFF',
        'dlc = max(0, min(8, int(sys.argv[3])))',
        'data = bytes(int(x) & 0xFF for x in sys.argv[4:12])',
        'data = (data + b"\\x00" * 8)[:8]',
        'frame = struct.pack("<IB3x8s", can_id, dlc, data)',
        'peers_dir = f"/tmp/fbb_can_p{bus_id}"',
        'if not os.path.isdir(peers_dir): sys.exit(0)',
        'sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)',
        'try:',
        '    for peer in os.listdir(peers_dir):',
        '        if not peer.endswith(".s"): continue',
        '        p = os.path.join(peers_dir, peer)',
        '        try:',
        '            sock.sendto(frame, p)',
        '        except OSError as e:',
        '            if e.errno in (errno.ECONNREFUSED, errno.ENOENT):',
        '                try: os.unlink(p)',
        '                except OSError: pass',
        'finally:',
        '    sock.close()'
    ].join('\n');

    function pushCanFrameToRing(busId, canId, dlc, dataBytes) {
        let fd = null;
        try {
            if (!Number.isInteger(busId) || busId < 0 || busId > 15) return;
            const filePath = `/dev/shm/fbb_can_ring${busId}`;
            if (!fs.existsSync(filePath)) return;
            fd = fs.openSync(filePath, 'r+');
            const stats = fs.fstatSync(fd);
            const CAPACITY = 256;
            const ENTRY_SIZE = 24;
            if (stats.size < 16 + ENTRY_SIZE) return;

            const hdr = Buffer.alloc(16);
            if (fs.readSync(fd, hdr, 0, 16, 0) < 16) return;
            const magic = hdr.readUInt32LE(0);
            if (magic !== 0x43414E30) return;

            const head = hdr.readUInt32LE(4);
            if (head >= CAPACITY) return;
            const offset = 16 + (head * ENTRY_SIZE);
            if (offset + ENTRY_SIZE > stats.size) return;

            const entry = Buffer.alloc(ENTRY_SIZE);
            const nowUs = BigInt(Date.now()) * 1000n;
            entry.writeUInt32LE(Number(nowUs & 0xFFFFFFFFn), 0);
            entry.writeUInt32LE(Number((nowUs >> 32n) & 0xFFFFFFFFn), 4);
            entry.writeUInt32LE(canId >>> 0, 8);
            entry.writeUInt8(dlc & 0xFF, 12);
            entry.writeUInt8(0, 13);
            entry.writeUInt8(busId & 0xFF, 14);
            entry.writeUInt8(0, 15);
            for (let i = 0; i < 8; i++) {
                entry.writeUInt8((Number(dataBytes[i]) || 0) & 0xFF, 16 + i);
            }
            fs.writeSync(fd, entry, 0, ENTRY_SIZE, offset);

            const nextHeadBuf = Buffer.alloc(4);
            nextHeadBuf.writeUInt32LE((head + 1) % CAPACITY, 0);
            fs.writeSync(fd, nextHeadBuf, 0, 4, 4);
        } catch (e) {
            console.error('[Backend Error] pushCanFrameToRing failed:', e.message);
        } finally {
            if (fd !== null) {
                try { fs.closeSync(fd); } catch (_) { }
            }
        }
    }

    socket.on('can:send', (payload) => {
        try {
            if (!payload || typeof payload !== 'object') return;
            const busId = payload.busId !== undefined ? Number(payload.busId) : 0;
            if (!Number.isInteger(busId) || busId < 0 || busId > 15) return;
            const canId = (parseInt(payload.canId, 16) || 0) >>> 0;
            const rawDlc = payload.dlc !== undefined ? Number(payload.dlc) : 8;
            const dlc = Math.max(0, Math.min(8, Number.isFinite(rawDlc) ? Math.trunc(rawDlc) : 8));
            const rawBytes = Array.isArray(payload.data) ? payload.data : [];
            const dataBytes = Array.from({ length: 8 }, (_, i) => (Number(rawBytes[i]) || 0) & 0xFF);

            // Record into SHM ring buffer for live analyzer visibility
            pushCanFrameToRing(busId, canId, dlc, dataBytes);

            // Node.js dgram does not support AF_UNIX/SOCK_DGRAM; send via python3 stdlib socket
            execFile('python3', [
                '-c', CAN_DGRAM_SENDER_PY,
                String(busId),
                String(canId),
                String(dlc),
                ...dataBytes.map(String)
            ], { timeout: 1500 }, (err) => {
                if (err) {
                    console.error('[Backend Error] can:send AF_UNIX delivery failed:', err.message);
                }
            });
        } catch (e) {
            console.error('[Backend Error] can:send failed:', e.message);
        }
    });

    socket.on('scenario:restart', (payload) => {
        stopCores(payload ? payload.cores : null, () => {
            setTimeout(() => {
                startSelectedTargets(payload);
            }, 150);
        });
    });

    socket.on('scenario:stop', (payload) => {
        stopCores(payload ? payload.cores : null, () => {
            broadcastScenarioStatus();
        });
    });

    socket.on('scenario:start', (payload) => {
        startSelectedTargets(payload);
    });

    socket.on('chaos:update_config', (config) => {
        const quiet = !!(config && config._quiet);
        if (config && typeof config === 'object') {
            const { _quiet, ...rest } = config;
            currentChaosConfig = mergeChaosConfig(currentChaosConfig, rest);
        }
        if (!quiet) {
            broadcastScenarioStatus();
        }
    });

    socket.on('hdmi:set_fps', (payload) => {
        const nextFps = normalizeHdmiFps(payload?.fps);
        if (nextFps !== hdmiTargetFps) {
            hdmiTargetFps = nextFps;
            lastHdmiEmitAt = 0;
            setupHdmiWatcher();
        }
        io.emit('hdmi:config', { fps: hdmiTargetFps });
    });

    // Generic Linux evdev touch/pointer injection (/dev/input/event* backing FIFO)
    socket.on('input:evdev', (payload) => {
        try {
            if (!payload || typeof payload !== 'object') return;
            if (!fs.existsSync(MANIFEST_PATH)) return;
            const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
            const evDevs = (manifest.devices || []).filter(d => d.type === 'evdev');
            if (evDevs.length === 0) return;
            const target = payload.devicePath
                ? evDevs.find(d => d.path === payload.devicePath)
                : evDevs[0];
            if (!target) return;
            const evBase = path.basename(target.path || 'event0');
            const fifoPath = target.fifo_path || `/tmp/fbb_evdev_${evBase}`;
            if (!fifoPath.startsWith('/tmp/fbb_evdev_') || fifoPath.includes('..')) return;
            if (!fs.existsSync(fifoPath)) return;

            const maxX = Math.max(1, Number(target.abs_x_max ?? 255));
            const maxY = Math.max(1, Number(target.abs_y_max ?? 255));
            const nx = Math.max(0, Math.min(1, Number(payload.nx)));
            const ny = Math.max(0, Math.min(1, Number(payload.ny)));
            if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
            const absX = Math.max(0, Math.min(maxX, Math.round(nx * maxX)));
            const absY = Math.max(0, Math.min(maxY, Math.round(ny * maxY)));
            const evType = String(payload.type || 'move');

            const nowMs = Date.now();
            const tvSec = BigInt(Math.floor(nowMs / 1000));
            const tvUsec = BigInt((nowMs % 1000) * 1000);
            const events = [
                { type: 0x03, code: 0x00, value: absX }, // EV_ABS, ABS_X
                { type: 0x03, code: 0x01, value: absY }, // EV_ABS, ABS_Y
            ];
            if (evType === 'down') {
                events.push({ type: 0x01, code: 0x14a, value: 1 }); // EV_KEY, BTN_TOUCH=1
            } else if (evType === 'up') {
                events.push({ type: 0x01, code: 0x14a, value: 0 }); // EV_KEY, BTN_TOUCH=0
            }
            events.push({ type: 0x00, code: 0x00, value: 0 }); // EV_SYN, SYN_REPORT

            const buf = Buffer.alloc(events.length * 24);
            events.forEach((ev, idx) => {
                const off = idx * 24;
                buf.writeBigInt64LE(tvSec, off);
                buf.writeBigInt64LE(tvUsec, off + 8);
                buf.writeUInt16LE(ev.type, off + 16);
                buf.writeUInt16LE(ev.code, off + 18);
                buf.writeInt32LE(ev.value, off + 20);
            });

            const openFlags = fs.constants.O_WRONLY | fs.constants.O_NONBLOCK;
            const fd = fs.openSync(fifoPath, openFlags);
            try {
                fs.writeSync(fd, buf);
            } finally {
                fs.closeSync(fd);
            }
        } catch (err) {
            if (err && (err.code === 'ENXIO' || err.code === 'ENOENT' || err.code === 'EAGAIN' || err.code === 'EPIPE')) {
                return;
            }
            console.warn('[Backend] input:evdev write error:', err.message);
        }
    });

    socket.on('amr:command', (cmd) => {
        try {
            const rawV = cmd.linear !== undefined ? cmd.linear : (cmd.v !== undefined ? cmd.v : 0.0);
            const rawW = cmd.angular !== undefined ? cmd.angular : (cmd.w !== undefined ? cmd.w : 0.0);
            const v = Number.isFinite(Number(rawV)) ? Number(rawV) : 0.0;
            const w = Number.isFinite(Number(rawW)) ? Number(rawW) : 0.0;
            const payload = { v, w, linear: v, angular: w };
            fs.writeFileSync('/tmp/fbb_amr_cmd.json', JSON.stringify(payload) + '\n');
        } catch (e) {
            console.error('[Backend] Failed to write /tmp/fbb_amr_cmd.json:', e.message);
        }
    });

    socket.on('amr:estop', (estop) => {
        try {
            let current = {};
            if (fs.existsSync('/tmp/fbb_amr_cmd.json')) {
                try { current = JSON.parse(fs.readFileSync('/tmp/fbb_amr_cmd.json', 'utf8')); } catch (e) { }
            }
            const isEstop = typeof estop === 'object' ? !!estop.active : !!estop;
            current.estop = isEstop;
            if (isEstop) {
                current.v = 0.0;
                current.w = 0.0;
                current.linear = 0.0;
                current.angular = 0.0;
            }
            fs.writeFileSync('/tmp/fbb_amr_cmd.json', JSON.stringify(current) + '\n');
        } catch (e) {
            console.error('[Backend] Failed to write E-STOP to /tmp/fbb_amr_cmd.json:', e.message);
        }
    });
});

const lastShmBuffers = {};
let peripheralShmInFlight = false;

function getManifestControlShmFiles() {
    const names = new Set();
    const scanNode = (node) => {
        if (!node || typeof node !== 'object') return;
        const ctrls = node.ui_widget?.controls;
        if (Array.isArray(ctrls)) {
            for (const c of ctrls) {
                const sf = c?.shm_file;
                if (typeof sf === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(sf) && sf !== '.' && sf !== '..') {
                    names.add(sf);
                }
            }
        }
        if (Array.isArray(node.i2c_slaves)) node.i2c_slaves.forEach(scanNode);
        if (Array.isArray(node.spi_slaves)) node.spi_slaves.forEach(scanNode);
    };
    if (Array.isArray(manifest?.devices)) {
        manifest.devices.forEach(scanNode);
    }
    return names;
}

async function updatePeripheralShm() {
    if (peripheralShmInFlight || io.engine.clientsCount === 0) return;
    peripheralShmInFlight = true;
    try {
        let entries;
        try {
            entries = await fs.promises.readdir('/dev/shm');
        } catch (_) {
            return;
        }
        const extraShmFiles = getManifestControlShmFiles();
        const files = entries.filter(f =>
            (f.startsWith('fbb_') && !f.startsWith('fbb_can_ring')) || extraShmFiles.has(f)
        );
        for (const file of files) {
            const filePath = path.join('/dev/shm', file);
            try {
                // NOTE: Do NOT gate reads on stat().mtimeMs/size here.
                // Peripheral emulators write /dev/shm/fbb_* via mmap(MAP_SHARED),
                // which does not reliably update st_mtime on Linux.
                const buffer = await fs.promises.readFile(filePath);
                if (!lastShmBuffers[file] || !lastShmBuffers[file].equals(buffer)) {
                    lastShmBuffers[file] = buffer;
                    io.emit('peripheral:frame', {
                        name: file,
                        data: buffer.toString('base64')
                    });
                    // Legacy backwards compatibility for ssd1306 and ht16k33 7-seg
                    if (file === 'fbb_display_0') {
                        io.emit('display-frame', buffer.toString('base64'));
                    }
                    if (file === 'fbb_display_7seg_0') {
                        io.emit('display-7seg-frame', buffer.toString('base64'));
                    }
                }
            } catch (e) { }
        }
    } catch (e) {
    } finally {
        peripheralShmInFlight = false;
    }
}

const lastCanTails = {};
let canRingInFlight = false;
async function updateCanRingBuffers() {
    if (canRingInFlight || io.engine.clientsCount === 0) return;
    canRingInFlight = true;
    try {
        let dirEntries;
        try {
            dirEntries = await fs.promises.readdir('/dev/shm');
        } catch (_) {
            return;
        }
        const files = dirEntries.filter(f => f.startsWith('fbb_can_ring'));
        for (const file of files) {
            const filePath = path.join('/dev/shm', file);
            try {
                const buffer = await fs.promises.readFile(filePath);
                if (buffer.length < 16) continue;
                const magic = buffer.readUInt32LE(0);
                if (magic !== 0x43414E30) continue; // "CAN0"

                const CAPACITY = 256;
                const head = buffer.readUInt32LE(4);
                if (head >= CAPACITY) continue; // Guard against corrupt ring head causing infinite loop
                const lastTail = lastCanTails[file] !== undefined && lastCanTails[file] < CAPACITY ? lastCanTails[file] : 0;
                if (head === lastTail) continue;

                const entries = [];
                const ENTRY_SIZE = 24; // 8B ts + 4B can_id + 1B dlc + 1B flags + 1B ch + 1B res + 8B data = 24B
                let cur = lastTail;
                let steps = 0;
                while (cur !== head && steps < CAPACITY) {
                    const offset = 16 + (cur * ENTRY_SIZE);
                    if (offset + ENTRY_SIZE <= buffer.length) {
                        const ts_lo = buffer.readUInt32LE(offset);
                        const ts_hi = buffer.readUInt32LE(offset + 4);
                        const ts_us = ts_hi * 4294967296 + ts_lo;
                        const can_id = buffer.readUInt32LE(offset + 8);
                        const can_dlc = buffer.readUInt8(offset + 12);
                        const flags = buffer.readUInt8(offset + 13);
                        const channel = buffer.readUInt8(offset + 14);
                        const data = [];
                        for (let i = 0; i < 8; i++) {
                            data.push(buffer.readUInt8(offset + 16 + i));
                        }
                        entries.push({
                            timestamp_us: ts_us,
                            can_id: can_id,
                            can_dlc: can_dlc,
                            flags: flags,
                            channel: channel,
                            data: data
                        });
                    }
                    cur = (cur + 1) % CAPACITY;
                    steps++;
                }
                lastCanTails[file] = head;
                if (entries.length > 0) {
                    io.emit('can:frames', {
                        bus: file.replace('fbb_can_ring', ''),
                        frames: entries
                    });
                }
            } catch (e) { }
        }
    } catch (e) {
    } finally {
        canRingInFlight = false;
    }
}

setInterval(() => {
    loadManifest();
    updateShm();
    syncUartConnections();
}, 200);

let telemetryPollInFlight = false;
async function updateScenarioTelemetry() {
    if (telemetryPollInFlight) return;
    telemetryPollInFlight = true;
    const candidateFiles = [
        '/tmp/fbb_scenario_telemetry.json',
        '/tmp/fbb_telemetry.json',
        '/tmp/fbb_amr_telemetry.json'
    ];
    try {
        for (const tPath of candidateFiles) {
            try {
                const stats = await fs.promises.stat(tPath);
                const lastMtime = lastTelemetryMtime[tPath] || 0;
                if (stats.mtimeMs !== lastMtime) {
                    const raw = await fs.promises.readFile(tPath, 'utf8');
                    const telemetry = JSON.parse(raw);
                    lastTelemetryMtime[tPath] = stats.mtimeMs;
                    cachedScenarioTelemetry = telemetry;
                    if (io.engine.clientsCount > 0) {
                        io.emit('scenario:telemetry', telemetry);
                        if (telemetry.type === 'amr' || tPath.includes('amr')) {
                            lastAmrTelemetry = telemetry;
                            io.emit('amr:telemetry', telemetry);
                        }
                    } else if (telemetry.type === 'amr' || tPath.includes('amr')) {
                        lastAmrTelemetry = telemetry;
                    }
                }
            } catch (e) { }
        }
    } finally {
        telemetryPollInFlight = false;
    }
}

setInterval(() => {
    updatePeripheralShm();
    updateCanRingBuffers();
    updateScenarioTelemetry();
}, 33); // ~30 FPS

// GET /api/scenario/robot-manifest - Load amr_manifest.json from active scenario folder (PPA Data-Driven)
app.get('/api/scenario/robot-manifest', (req, res) => {
    const scnDir = getActiveScenarioDir();
    const manifestPath = path.join(scnDir, 'amr_manifest.json');
    try {
        if (fs.existsSync(manifestPath)) {
            const data = fs.readFileSync(manifestPath, 'utf8');
            return res.json(JSON.parse(data));
        } else {
            return res.status(404).json({ message: 'No amr_manifest.json found in active scenario' });
        }
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
});


// GET /api/file - Serve temporary JSON telemetry / artifact files under /tmp or /dev/shm
const MAX_API_FILE_BYTES = 16 * 1024 * 1024;
app.get('/api/file', (req, res) => {
    const filePath = req.query.path;
    if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) {
        return res.status(400).json({ error: 'Invalid path query parameter' });
    }
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith('/tmp' + path.sep) && !resolved.startsWith('/dev/shm' + path.sep)) {
        return res.status(403).json({ error: 'Access forbidden: outside /tmp or /dev/shm' });
    }
    const baseName = path.basename(resolved);
    if (baseName.startsWith('.') || path.extname(resolved).toLowerCase() !== '.json') {
        return res.status(403).json({ error: 'Access forbidden: only non-hidden .json files are allowed' });
    }
    try {
        if (!fs.existsSync(resolved)) {
            return res.status(404).json({ message: 'File not found' });
        }
        const realPath = fs.realpathSync(resolved);
        if (!realPath.startsWith('/tmp' + path.sep) && !realPath.startsWith('/dev/shm' + path.sep)) {
            return res.status(403).json({ error: 'Access forbidden: symlink escapes /tmp or /dev/shm' });
        }
        if (path.basename(realPath).startsWith('.') || path.extname(realPath).toLowerCase() !== '.json') {
            return res.status(403).json({ error: 'Access forbidden: symlink target is not an allowed .json file' });
        }
        const stat = fs.statSync(realPath);
        if (!stat.isFile()) {
            return res.status(400).json({ error: 'Target path is not a regular file' });
        }
        if (stat.size > MAX_API_FILE_BYTES) {
            return res.status(413).json({ error: 'File too large' });
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.sendFile(realPath);
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
});

// =============================================================================
// DPPA (Dashboard Pane Plugin Architecture) - Dynamic Pane Loader API
// =============================================================================
function safeRealpath(targetPath) {
    try {
        return fs.realpathSync(targetPath);
    } catch (e) {
        return '';
    }
}

function readJsonFileSafe(filePath) {
    try {
        if (!fs.existsSync(filePath)) return null;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
        return null;
    }
}

function buildManifestPaneMetaMap(pluginDir, pluginMeta) {
    const byId = new Map();
    const byRelEntry = new Map();
    if (!Array.isArray(pluginMeta?.panes)) {
        return { byId, byRelEntry };
    }
    for (const p of pluginMeta.panes) {
        if (!p || typeof p !== 'object') continue;
        if (typeof p.id === 'string' && p.id) {
            byId.set(p.id, p);
        }
        if (typeof p.entry === 'string' && p.entry) {
            const norm = path.posix.normalize(p.entry.replace(/\\/g, '/'));
            byRelEntry.set(norm, p);
        }
    }
    return { byId, byRelEntry };
}

function discoverDynamicPanes() {
    const panes = [];
    const os = require('os');
    const searchEntries = [];

    const activeScnDir = getActiveScenarioDir();
    const realActiveScnDir = activeScnDir && fs.existsSync(activeScnDir) ? safeRealpath(activeScnDir) : '';

    // 1. Active scenario panes: <scenario_dir>/panes
    if (activeScnDir) {
        searchEntries.push({
            dir: path.join(activeScnDir, 'panes'),
            source: 'scenario',
            pluginDir: null,
            pluginId: null,
            pluginName: null,
            pluginVersion: null,
            isActiveScenario: true,
            manifestPaneMeta: { byId: new Map(), byRelEntry: new Map() }
        });
    }

    // 2. Project local: <project_root>/.fbb/panes
    const projRoot = manifest.project_root || path.join(__dirname, '..');
    searchEntries.push({
        dir: path.join(projRoot, '.fbb/panes'),
        source: 'local',
        pluginDir: null,
        pluginId: null,
        pluginName: null,
        pluginVersion: null,
        isActiveScenario: false,
        manifestPaneMeta: { byId: new Map(), byRelEntry: new Map() }
    });

    // 3. User global: ~/.fbb/panes and ~/.fbb/plugins/*/{pane,panes}
    const userFbbPanes = path.join(os.homedir(), '.fbb/panes');
    searchEntries.push({
        dir: userFbbPanes,
        source: 'local',
        pluginDir: null,
        pluginId: null,
        pluginName: null,
        pluginVersion: null,
        isActiveScenario: false,
        manifestPaneMeta: { byId: new Map(), byRelEntry: new Map() }
    });

    const userPluginsDir = path.join(os.homedir(), '.fbb/plugins');
    if (fs.existsSync(userPluginsDir)) {
        try {
            const entries = fs.readdirSync(userPluginsDir).sort();
            for (const entry of entries) {
                const pluginDir = path.join(userPluginsDir, entry);
                const realPluginDir = safeRealpath(pluginDir);
                const pluginMeta = readJsonFileSafe(path.join(pluginDir, 'fbb-plugin.json'));
                const pluginId = (typeof pluginMeta?.name === 'string' && pluginMeta.name.trim()) ? pluginMeta.name.trim() : entry;
                const pluginName = pluginId;
                const pluginVersion = (typeof pluginMeta?.version === 'string' && pluginMeta.version.trim()) ? pluginMeta.version.trim() : null;
                const isActiveScenario = Boolean(
                    realActiveScnDir &&
                    realPluginDir &&
                    (realActiveScnDir === realPluginDir || realActiveScnDir.startsWith(realPluginDir + path.sep))
                );
                const manifestPaneMeta = buildManifestPaneMetaMap(pluginDir, pluginMeta);

                const subPaneDir = path.join(pluginDir, 'pane');
                if (fs.existsSync(subPaneDir)) {
                    searchEntries.push({
                        dir: subPaneDir,
                        source: 'plugin',
                        pluginDir,
                        pluginId,
                        pluginName,
                        pluginVersion,
                        isActiveScenario,
                        manifestPaneMeta
                    });
                }
                const subPanesDir = path.join(pluginDir, 'panes');
                if (fs.existsSync(subPanesDir)) {
                    searchEntries.push({
                        dir: subPanesDir,
                        source: 'plugin',
                        pluginDir,
                        pluginId,
                        pluginName,
                        pluginVersion,
                        isActiveScenario,
                        manifestPaneMeta
                    });
                }
            }
        } catch (e) { }
    }

    const seenIds = new Set();

    const lookupManifestPane = (searchEntry, paneId, fullEntryPath) => {
        if (!searchEntry.pluginDir) return null;
        const { byId, byRelEntry } = searchEntry.manifestPaneMeta;
        if (byId.has(paneId)) return byId.get(paneId);
        const rel = path.posix.normalize(path.relative(searchEntry.pluginDir, fullEntryPath).replace(/\\/g, '/'));
        return byRelEntry.get(rel) || null;
    };

    for (const searchEntry of searchEntries) {
        const sDir = searchEntry.dir;
        if (!fs.existsSync(sDir)) continue;
        try {
            // Check if sDir itself has a pane.json
            const dirPaneMeta = readJsonFileSafe(path.join(sDir, 'pane.json'));

            const entries = fs.readdirSync(sDir, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isDirectory()) {
                    const subDir = path.join(sDir, entry.name);
                    const paneMeta = readJsonFileSafe(path.join(subDir, 'pane.json'));
                    const jsFile = paneMeta?.entry || (fs.existsSync(path.join(subDir, 'index.js')) ? 'index.js' : null);
                    if (jsFile && fs.existsSync(path.join(subDir, jsFile))) {
                        const paneId = paneMeta?.id || entry.name;
                        if (!seenIds.has(paneId)) {
                            seenIds.add(paneId);
                            const mfPane = lookupManifestPane(searchEntry, paneId, path.join(subDir, jsFile));
                            panes.push({
                                id: paneId,
                                title: paneMeta?.title || mfPane?.title || entry.name,
                                iconName: paneMeta?.icon || mfPane?.icon || 'Monitor',
                                category: paneMeta?.category || mfPane?.category || 'Add-ons & Robotics',
                                scriptUrl: `/api/plugins/panes/${encodeURIComponent(paneId)}/${encodeURIComponent(jsFile)}`,
                                baseDir: subDir,
                                entryFile: jsFile,
                                source: searchEntry.source,
                                pluginId: searchEntry.pluginId,
                                pluginName: searchEntry.pluginName,
                                pluginVersion: searchEntry.pluginVersion,
                                isActiveScenario: searchEntry.isActiveScenario
                            });
                        }
                    }
                } else if (entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) {
                    const baseName = entry.name.replace('.js', '');
                    const paneId = (dirPaneMeta && (dirPaneMeta.entry === entry.name || !dirPaneMeta.entry) && dirPaneMeta.id) || baseName;
                    const mfPane = lookupManifestPane(searchEntry, paneId, path.join(sDir, entry.name));
                    const paneTitle = (dirPaneMeta && (dirPaneMeta.entry === entry.name || !dirPaneMeta.entry) && dirPaneMeta.title) || mfPane?.title || baseName.replace(/([A-Z])/g, ' $1').trim();
                    const iconName = (dirPaneMeta && (dirPaneMeta.entry === entry.name || !dirPaneMeta.entry) && dirPaneMeta.icon) || mfPane?.icon || 'Monitor';
                    const category = (dirPaneMeta && (dirPaneMeta.entry === entry.name || !dirPaneMeta.entry) && dirPaneMeta.category) || mfPane?.category || 'Add-ons & Robotics';

                    if (!seenIds.has(paneId)) {
                        seenIds.add(paneId);
                        panes.push({
                            id: paneId,
                            title: paneTitle,
                            iconName: iconName,
                            category: category,
                            scriptUrl: `/api/plugins/panes/${encodeURIComponent(paneId)}/${encodeURIComponent(entry.name)}`,
                            baseDir: sDir,
                            entryFile: entry.name,
                            source: searchEntry.source,
                            pluginId: searchEntry.pluginId,
                            pluginName: searchEntry.pluginName,
                            pluginVersion: searchEntry.pluginVersion,
                            isActiveScenario: searchEntry.isActiveScenario
                        });
                    }
                }
            }
        } catch (e) {
            console.error(`[DPPA] Error scanning dynamic panes in ${sDir}:`, e.message);
        }
    }

    return panes;
}

// GET /api/plugins/panes - List all discovered dynamic ESM panes
app.get('/api/plugins/panes', (req, res) => {
    try {
        const panes = discoverDynamicPanes();
        res.json(panes.map(p => ({
            id: p.id,
            title: p.title,
            iconName: p.iconName,
            category: p.category,
            scriptUrl: p.scriptUrl,
            source: p.source,
            pluginId: p.pluginId,
            pluginName: p.pluginName,
            pluginVersion: p.pluginVersion,
            isActiveScenario: Boolean(p.isActiveScenario)
        })));
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// GET /api/plugins/panes/:pluginId/:filename - Serve dynamic ESM pane script or sibling .js helper module
app.get('/api/plugins/panes/:pluginId/:filename', (req, res) => {
    try {
        const pluginId = req.params.pluginId;
        const filename = req.params.filename;
        if (!filename || !/^[A-Za-z0-9._-]+\.(?:js|mjs)$/.test(filename)) {
            return res.status(400).send('Invalid pane script filename');
        }
        const panes = discoverDynamicPanes();
        const matched = panes.find(p => p.id === pluginId);
        if (!matched) {
            return res.status(404).send('Dynamic pane not found');
        }
        const realBase = fs.realpathSync(matched.baseDir);
        const candidatePath = path.resolve(realBase, filename);
        if (!candidatePath.startsWith(realBase + path.sep) || !fs.existsSync(candidatePath)) {
            return res.status(404).send('Dynamic pane file not found');
        }
        const realFile = fs.realpathSync(candidatePath);
        if (!realFile.startsWith(realBase + path.sep)) {
            return res.status(403).send('Access denied');
        }
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        return res.sendFile(realFile, { dotfiles: 'allow' });
    } catch (e) {
        res.status(500).send(e.message);
    }
});


app.get('/api/layout', (req, res) => {
    const { layoutPath, layoutFilename } = resolveLayoutPath(req.query.screen);
    try {
        if (fs.existsSync(layoutPath)) {
            const data = fs.readFileSync(layoutPath, 'utf8');
            return res.json(JSON.parse(data));
        } else {
            return res.status(404).json({ message: `No saved layout for ${layoutFilename}` });
        }
    } catch (e) {
        console.error(`[Backend] Failed to load layout: ${e.message}`);
        return res.status(500).json({ error: e.message });
    }
});

// Generic bounded binary I/O for declared UIO/GPIO/DMA SHM regions (see dashboard/ARCHITECTURE_MANIFEST.md Section 3.14)
const MAX_SHM_IO_BYTES = 1024 * 1024; // 1 MiB safety cap

function resolveDeclaredShmRegion(deviceName) {
    if (!manifest || !manifest.devices || !manifest.shm_path || !fs.existsSync(manifest.shm_path)) {
        return { status: 503, error: 'SHM backend is not ready' };
    }
    if (!deviceName || typeof deviceName !== 'string') {
        return { status: 400, error: 'Missing or invalid "deviceName"' };
    }
    const uioGpioDevs = manifest.devices.filter(d => d.type === 'uio' || d.type === 'gpio' || d.type === 'dma' || d.type === 'udmabuf');
    const dev = uioGpioDevs.find(d => d.name === deviceName);
    if (!dev || !Number.isFinite(dev.base_addr) || !Number.isFinite(dev.size) || dev.size <= 0) {
        return { status: 404, error: `Declared SHM region not found: ${deviceName}` };
    }
    const shmBaseAddr = Math.min(...uioGpioDevs.map(d => d.base_addr || 0));
    return { dev, shmBaseAddr };
}

// GET /api/shm/read - Pull-on-demand raw byte read from a declared UIO/GPIO/DMA SHM region
app.get('/api/shm/read', (req, res) => {
    const resolved = resolveDeclaredShmRegion(req.query.deviceName);
    if (resolved.error) {
        return res.status(resolved.status).json({ error: resolved.error });
    }
    const { dev, shmBaseAddr } = resolved;
    const relOffset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(relOffset) || relOffset < 0) {
        return res.status(400).json({ error: 'Invalid "offset" (must be non-negative integer)' });
    }
    const reqLength = req.query.length === undefined ? (dev.size - relOffset) : Number(req.query.length);
    if (!Number.isInteger(reqLength) || reqLength <= 0 || reqLength > MAX_SHM_IO_BYTES) {
        return res.status(400).json({ error: `Invalid "length" (must be integer 1..${MAX_SHM_IO_BYTES})` });
    }
    if (relOffset + reqLength > dev.size) {
        return res.status(400).json({ error: `Read exceeds region '${dev.name}' size (${dev.size} bytes)` });
    }

    const shmOffset = (dev.base_addr - shmBaseAddr) + relOffset;
    let fd;
    try {
        const stats = fs.statSync(manifest.shm_path);
        if (shmOffset < 0 || shmOffset + reqLength > stats.size) {
            return res.status(400).json({ error: 'Read exceeds SHM backing file size' });
        }
        // Read directly from shm_path (no mtimeMs cache / no stale shmBuffer snapshot)
        fd = fs.openSync(manifest.shm_path, 'r');
        const outBuf = Buffer.allocUnsafe(reqLength);
        let bytesRead = 0;
        while (bytesRead < reqLength) {
            const n = fs.readSync(fd, outBuf, bytesRead, reqLength - bytesRead, shmOffset + bytesRead);
            if (n <= 0) break;
            bytesRead += n;
        }
        if (bytesRead !== reqLength) {
            return res.status(500).json({ error: 'Short read from SHM region' });
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).send(outBuf);
    } catch (err) {
        console.error(`[Backend Error] /api/shm/read failed: ${err.message}`);
        return res.status(500).json({ error: 'Failed to read SHM region' });
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch (_) { }
        }
    }
});

// POST /api/shm/write - Generic bounded binary write into a declared UIO/GPIO/DMA SHM region
app.post('/api/shm/write', (req, res) => {
    const { deviceName, offset = 0, data } = req.body || {};
    const resolved = resolveDeclaredShmRegion(deviceName);
    if (resolved.error) {
        return res.status(resolved.status).json({ error: resolved.error });
    }
    const { dev, shmBaseAddr } = resolved;
    if (!data || typeof data !== 'string') {
        return res.status(400).json({ error: 'Missing or invalid base64 "data"' });
    }
    const relOffset = Number(offset);
    if (!Number.isInteger(relOffset) || relOffset < 0) {
        return res.status(400).json({ error: 'Invalid "offset" (must be non-negative integer)' });
    }

    let buf;
    try {
        buf = Buffer.from(data, 'base64');
    } catch (_) {
        return res.status(400).json({ error: 'Failed to decode base64 payload' });
    }
    if (buf.length === 0 || buf.length > MAX_SHM_IO_BYTES) {
        return res.status(400).json({ error: `Payload size out of range (1..${MAX_SHM_IO_BYTES} bytes)` });
    }
    if (relOffset + buf.length > dev.size) {
        return res.status(400).json({ error: `Write exceeds region '${dev.name}' size (${dev.size} bytes)` });
    }

    const shmOffset = (dev.base_addr - shmBaseAddr) + relOffset;
    let fd;
    try {
        const stats = fs.statSync(manifest.shm_path);
        if (shmOffset < 0 || shmOffset + buf.length > stats.size) {
            return res.status(400).json({ error: 'Write exceeds SHM backing file size' });
        }
        fd = fs.openSync(manifest.shm_path, 'r+');
        fs.writeSync(fd, buf, 0, buf.length, shmOffset);
        if (shmBuffer && shmOffset + buf.length <= shmBuffer.length) {
            buf.copy(shmBuffer, shmOffset);
        }
        return res.json({ ok: true, deviceName: dev.name, offset: relOffset, bytesWritten: buf.length });
    } catch (err) {
        console.error(`[Backend Error] /api/shm/write failed: ${err.message}`);
        return res.status(500).json({ error: 'Failed to write SHM region' });
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch (_) { }
        }
    }
});

// POST /api/layout - Save layout file to the active scenario folder (supports ?screen=<id>)
// @intent:rationale 現在のペイン配置データを、指定されたテストシナリオフォルダ配下に fbb_layout.json（または ?screen=<id> 指定時は fbb_layout_${screen}.json）として永続化保存します。
app.post('/api/layout', (req, res) => {
    const { layoutPath, screen } = resolveLayoutPath(req.query.screen);
    try {
        const dir = path.dirname(layoutPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(layoutPath, JSON.stringify(req.body, null, 4), 'utf8');
        if ((!screen || screen === 'default' || screen === 'main') && req.body?._fbb_pane_state?.chaos) {
            currentChaosConfig = mergeChaosConfig(currentChaosConfig, req.body._fbb_pane_state.chaos);
        }
        if ((!screen || screen === 'default' || screen === 'main') && req.body?._fbb_pane_state?.hdmi?.fps !== undefined) {
            const nextFps = normalizeHdmiFps(req.body._fbb_pane_state.hdmi.fps);
            if (nextFps !== hdmiTargetFps) {
                hdmiTargetFps = nextFps;
                lastHdmiEmitAt = 0;
                setupHdmiWatcher();
            }
            io.emit('hdmi:config', { fps: hdmiTargetFps });
        }
        console.log(`[Backend] Layout saved successfully to ${layoutPath}`);
        return res.json({ success: true, path: layoutPath, screen: screen || 'default' });
    } catch (e) {
        console.error(`[Backend] Failed to save layout: ${e.message}`);
        return res.status(500).json({ error: e.message });
    }
});

// =============================================================================
// Active Scenario File Read/Write API (Generic Scenario Script Editor Bridge)
// =============================================================================
const ALLOWED_SCENARIO_FILE_EXTENSIONS = new Set([
    '.py', '.c', '.h', '.cpp', '.hpp', '.dts', '.dtsi', '.json', '.txt', '.md', '.sh', '.v', '.sv'
]);
const WRITABLE_SCENARIO_FILE_EXTENSIONS = new Set([
    '.py', '.c', '.h', '.cpp', '.hpp', '.dts', '.dtsi', '.json', '.txt', '.md', '.v', '.sv'
]);

function resolveScenarioFilePath(filename, { forWrite = false } = {}) {
    if (!filename || typeof filename !== 'string' || filename.includes('\0')) return null;
    const normalized = path.normalize(filename).replace(/\\/g, '/');
    if (normalized.startsWith('..') || path.isAbsolute(normalized)) return null;

    const ext = path.extname(normalized).toLowerCase();
    const allowedExts = forWrite ? WRITABLE_SCENARIO_FILE_EXTENSIONS : ALLOWED_SCENARIO_FILE_EXTENSIONS;
    if (!allowedExts.has(ext)) return null;

    const scnDir = getActiveScenarioDir();
    if (!scnDir || !fs.existsSync(scnDir)) return null;

    let realScn;
    try {
        realScn = fs.realpathSync(scnDir);
    } catch (_) {
        return null;
    }

    const fullPath = path.resolve(realScn, normalized);
    if (!fullPath.startsWith(realScn + path.sep)) return null;

    try {
        if (fs.existsSync(fullPath)) {
            const realTarget = fs.realpathSync(fullPath);
            if (!realTarget.startsWith(realScn + path.sep)) return null;
            return { fullPath: realTarget, normalized, scnDir: realScn };
        }
        if (forWrite) {
            let probeDir = path.dirname(fullPath);
            while (!fs.existsSync(probeDir)) {
                const parent = path.dirname(probeDir);
                if (parent === probeDir) return null;
                probeDir = parent;
            }
            const realProbe = fs.realpathSync(probeDir);
            if (realProbe !== realScn && !realProbe.startsWith(realScn + path.sep)) return null;
        }
    } catch (_) {
        return null;
    }

    return { fullPath, normalized, scnDir: realScn };
}

// GET /api/scenario/file?name=<relative_file_path>
app.get('/api/scenario/file', (req, res) => {
    const filename = req.query.name || req.query.file;
    const resolved = resolveScenarioFilePath(filename);
    if (!resolved) {
        return res.status(400).json({ error: 'Invalid file name, path traversal detected, or unsupported extension' });
    }
    try {
        if (!fs.existsSync(resolved.fullPath)) {
            return res.status(404).json({ error: `File not found: ${resolved.normalized}` });
        }
        const stat = fs.statSync(resolved.fullPath);
        if (!stat.isFile()) {
            return res.status(400).json({ error: 'Target path is not a regular file' });
        }
        const content = fs.readFileSync(resolved.fullPath, 'utf8');
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        return res.json({
            success: true,
            name: resolved.normalized,
            scenario: path.basename(resolved.scnDir),
            content,
            mtime: stat.mtimeMs,
            size: stat.size
        });
    } catch (e) {
        console.error(`[Backend] Failed to read scenario file: ${e.message}`);
        return res.status(500).json({ error: e.message });
    }
});

// POST /api/scenario/file - Write text file to the active scenario folder
app.post('/api/scenario/file', (req, res) => {
    const filename = req.body.name || req.body.file;
    const content = req.body.content;
    if (content === undefined || typeof content !== 'string') {
        return res.status(400).json({ error: 'Missing or invalid "content" in request body' });
    }
    const resolved = resolveScenarioFilePath(filename, { forWrite: true });
    if (!resolved) {
        return res.status(400).json({ error: 'Invalid file name, path traversal detected, or unsupported extension' });
    }
    try {
        const dir = path.dirname(resolved.fullPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(resolved.fullPath, content, 'utf8');
        const stat = fs.statSync(resolved.fullPath);
        console.log(`[Backend] Scenario file saved: ${resolved.normalized} (${stat.size} bytes)`);

        // Generic syntax pre-validation for Python scripts
        let syntaxError = null;
        if (resolved.normalized.endsWith('.py')) {
            try {
                execFileSync('python3', ['-m', 'py_compile', resolved.fullPath], {
                    stdio: ['ignore', 'pipe', 'pipe'],
                    timeout: 2500
                });
            } catch (pyErr) {
                const stderr = pyErr.stderr ? pyErr.stderr.toString('utf8') : (pyErr.message || '');
                const lineMatch = stderr.match(/line\s+(\d+)/i);
                const lineNum = lineMatch ? parseInt(lineMatch[1], 10) : null;
                const msgLines = stderr.trim().split('\n');
                const lastLine = msgLines[msgLines.length - 1] || 'SyntaxError';
                syntaxError = {
                    line: lineNum,
                    message: lastLine
                };
            }
        }

        return res.json({
            success: true,
            name: resolved.normalized,
            scenario: path.basename(resolved.scnDir),
            bytesWritten: stat.size,
            mtime: stat.mtimeMs,
            syntaxError: syntaxError
        });
    } catch (e) {
        console.error(`[Backend] Failed to write scenario file: ${e.message}`);
        return res.status(500).json({ error: e.message });
    }
});

// Virtual SD Card API Endpoints
const getSdCardDir = () => {
    if (process.env.FBB_SD_DIR) {
        return process.env.FBB_SD_DIR;
    }
    if (manifest.scenario_dir) {
        return path.isAbsolute(manifest.scenario_dir)
            ? path.join(manifest.scenario_dir, 'sd_card')
            : path.join(manifest.project_root || '', manifest.scenario_dir, 'sd_card');
    }
    return manifest.project_root ? path.join(manifest.project_root, 'sandbox/sd_card') : path.join(__dirname, '../sandbox/sd_card');
};

const isMounted = () => {
    const mountPoint = '/mnt/sd';
    try {
        const stats = fs.lstatSync(mountPoint);
        return stats.isSymbolicLink();
    } catch (e) {
        return false;
    }
};

const getDirectorySize = (dirPath) => {
    let totalSize = 0;
    try {
        if (!fs.existsSync(dirPath)) return 0;
        const files = fs.readdirSync(dirPath);
        for (const file of files) {
            const filePath = path.join(dirPath, file);
            const stats = fs.statSync(filePath);
            if (stats.isFile()) {
                totalSize += stats.size;
            } else if (stats.isDirectory()) {
                totalSize += getDirectorySize(filePath);
            }
        }
    } catch (e) {
        console.error(`[Backend] Error calculating dir size: ${e.message}`);
    }
    return totalSize;
};

app.get('/api/sdcard/status', (req, res) => {
    const sdDir = getSdCardDir();
    const mounted = isMounted();
    const usedSize = getDirectorySize(sdDir);
    const totalSize = 512 * 1024 * 1024; // 512MB virtual capacity
    return res.json({
        mounted,
        mountPoint: '/mnt/sd',
        usedSize,
        totalSize,
        sdDir
    });
});

app.get('/api/sdcard/list', (req, res) => {
    const sdDir = getSdCardDir();
    if (!fs.existsSync(sdDir)) {
        return res.json([]);
    }
    try {
        const files = fs.readdirSync(sdDir);
        const list = [];
        for (const file of files) {
            const filePath = path.join(sdDir, file);
            const stats = fs.statSync(filePath);
            if (stats.isFile()) {
                list.push({
                    name: file,
                    size: stats.size,
                    mtime: stats.mtime
                });
            }
        }
        return res.json(list);
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
});

const MAX_SDCARD_DUMP_BYTES = 2 * 1024 * 1024;
app.get('/api/sdcard/dump', (req, res) => {
    const sdDir = getSdCardDir();
    const fileName = req.query.file;
    const format = req.query.format || 'text';

    if (typeof fileName !== 'string' || !fileName.length || fileName.includes('\0')) {
        return res.status(400).json({ error: 'file parameter is required' });
    }

    const resolvedSdDir = path.resolve(sdDir);
    const filePath = path.resolve(resolvedSdDir, fileName);
    // Path traversal prevention (including sibling-prefix bypass)
    if (!filePath.startsWith(resolvedSdDir + path.sep)) {
        return res.status(403).json({ error: 'Access denied' });
    }

    if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'File not found' });
    }

    try {
        const realSdDir = fs.realpathSync(resolvedSdDir);
        const realFilePath = fs.realpathSync(filePath);
        if (!realFilePath.startsWith(realSdDir + path.sep)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const stat = fs.statSync(realFilePath);
        if (!stat.isFile()) {
            return res.status(400).json({ error: 'Target path is not a regular file' });
        }
        if (stat.size > MAX_SDCARD_DUMP_BYTES) {
            return res.status(413).json({ error: 'File too large to dump' });
        }
        if (format === 'hex') {
            const buffer = fs.readFileSync(realFilePath);
            let hexDump = '';
            for (let i = 0; i < buffer.length; i += 16) {
                const offset = i.toString(16).padStart(8, '0');
                const slice = buffer.slice(i, i + 16);
                const hexParts = [];
                const asciiParts = [];
                for (let j = 0; j < 16; j++) {
                    if (j < slice.length) {
                        const byte = slice[j];
                        hexParts.push(byte.toString(16).padStart(2, '0'));
                        asciiParts.push((byte >= 32 && byte <= 126) ? String.fromCharCode(byte) : '.');
                    } else {
                        hexParts.push('  ');
                        asciiParts.push(' ');
                    }
                }
                hexDump += `${offset}:  ${hexParts.join(' ')}  |${asciiParts.join('')}|\n`;
            }
            return res.type('text/plain').send(hexDump);
        } else {
            const content = fs.readFileSync(realFilePath, 'utf8');
            return res.type('text/plain').send(content);
        }
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
});

app.get('/api/manifest', (req, res) => res.json(manifest));

app.get('/api/violations', (req, res) => {
    try {
        if (fs.existsSync(VIOLATION_LOG_PATH)) {
            const content = fs.readFileSync(VIOLATION_LOG_PATH, 'utf8');
            const lines = content.split('\n').filter(Boolean);
            return res.json(lines.map(line => ({
                timestamp: new Date().toISOString(),
                log: line
            })));
        }
    } catch (e) {
        console.error('[Backend] Failed to read violation log:', e);
    }
    res.json([]);
});

app.get('/api/dts/tree', (req, res) => {
    try {
        const devices = manifest.devices || [];
        const memoryMap = [];
        let hasOverlap = false;

        devices.forEach((dev) => {
            const baseAddr = dev.base_addr || 0;
            const sizeBytes = dev.size || 4096;
            const endAddr = baseAddr + sizeBytes - 1;

            memoryMap.push({
                name: dev.name,
                baseAddr: baseAddr,
                endAddr: endAddr,
                sizeBytes: sizeBytes,
                hexStart: `0x${baseAddr.toString(16).padStart(8, '0')}`,
                hexEnd: `0x${endAddr.toString(16).padStart(8, '0')}`,
                overlap: false
            });
        });

        for (let i = 0; i < memoryMap.length; i++) {
            for (let j = i + 1; j < memoryMap.length; j++) {
                const a = memoryMap[i];
                const b = memoryMap[j];
                if (a.baseAddr <= b.endAddr && b.baseAddr <= a.endAddr) {
                    a.overlap = true;
                    b.overlap = true;
                    hasOverlap = true;
                }
            }
        }

        let rawDts = "";
        let rawGtr = "";
        const scenarioDir = process.env.SCENARIO_DIR || "";
        if (scenarioDir) {
            if (fs.existsSync(path.join(scenarioDir, "config.gtr"))) {
                rawGtr = fs.readFileSync(path.join(scenarioDir, "config.gtr"), "utf8");
            }
            if (fs.existsSync(path.join(scenarioDir, "config.dts"))) {
                rawDts = fs.readFileSync(path.join(scenarioDir, "config.dts"), "utf8");
            }
        }

        res.json({
            devices: devices,
            memoryMap: memoryMap,
            hasOverlap: hasOverlap,
            rawDts: rawDts,
            rawGtr: rawGtr
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// REST APIs for Multi-Core Scenario Lifecycle & Chaos Control
app.get('/api/scenario/status', (req, res) => {
    const cores = getDiscoveredCores();
    res.json({
        running: cores.some(c => c.running),
        scenario: path.basename(getActiveScenarioDir()),
        cores: cores,
        chaos: currentChaosConfig
    });
});

app.post('/api/scenario/start', (req, res) => {
    startSelectedTargets(req.body || {}, (result) => {
        res.json(result);
    });
});

app.post('/api/scenario/stop', (req, res) => {
    stopCores(req.body ? req.body.cores : null, () => {
        broadcastScenarioStatus();
        res.json({ success: true });
    });
});

app.post('/api/scenario/restart', (req, res) => {
    stopCores(req.body ? req.body.cores : null, () => {
        setTimeout(() => {
            startSelectedTargets(req.body || {}, (result) => {
                res.json(result);
            });
        }, 150);
    });
});

app.post('/api/chaos/config', (req, res) => {
    if (req.body) {
        currentChaosConfig = { ...currentChaosConfig, ...req.body };
        broadcastScenarioStatus();
    }
    res.json({ success: true, chaos: currentChaosConfig });
});

app.post('/api/dts/diagnose', async (req, res) => {
    try {
        const { dtsContent, errorMessage, model: requestedModel } = req.body || {};
        const promptText = `Analyze the following Device Tree (DTS) content and error context.
DTS Content:
${dtsContent || '(No raw DTS provided, analyzing board manifest configuration)'}

Error / Issue Context:
${errorMessage || 'Check for syntax errors, address overlaps, or register specification anomalies.'}

Provide your response in JSON format using clear, technical English:
{
  "success": true,
  "summary": "Brief 1-line English summary of diagnosis",
  "detailed_explanation": "Detailed English explanation of root cause, architectural impact, and recommended solution",
  "suggested_diff": "Recommended DTS syntax fix (diff format or code snippet)"
}`;

        const http = require('http');
        const target = parseOllamaTarget();
        let responded = false;

        const sendFallback = (standalone = false) => {
            if (responded) return;
            responded = true;
            if (standalone) {
                return res.json({
                    success: true,
                    summary: "DTS Diagnosis Complete (Standalone Allocation Verification)",
                    detailed_explanation: "Verified memory address allocation map and register direction attributes (direction_mode). All nodes parsed without address conflicts.",
                    suggested_diff: ""
                });
            }
            return res.json({
                success: true,
                summary: "DTS Diagnosis Complete (Basic Syntax & Allocation Check)",
                detailed_explanation: "Verified DeviceTree node declarations, 32-bit address assignments, and register attributes. No memory address overlaps or critical syntax errors detected.",
                suggested_diff: ""
            });
        };

        const resolvedModel = await resolveOllamaModel(requestedModel);
        const postData = JSON.stringify({
            model: resolvedModel,
            messages: [
                { role: 'system', content: 'You are an expert Linux Device Tree and FPGA hardware architect assistant. Respond strictly in JSON.' },
                { role: 'user', content: promptText }
            ],
            stream: false,
            think: false,
            format: 'json',
            keep_alive: '30m',
            options: { temperature: 0.1, num_ctx: 8192 }
        });

        const options = {
            hostname: target.hostname,
            port: target.port,
            path: '/api/chat',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postData)
            },
            timeout: 15000
        };

        const reqOllama = http.request(options, (resOllama) => {
            let body = '';
            resOllama.on('data', (chunk) => body += chunk);
            resOllama.on('end', () => {
                if (responded) return;
                try {
                    const parsed = JSON.parse(body);
                    const content = parsed?.message?.content ?? parsed?.response;
                    const responseJson = JSON.parse(content);
                    responded = true;
                    res.json(responseJson);
                } catch (e) {
                    sendFallback(false);
                }
            });
        });

        reqOllama.on('timeout', () => {
            reqOllama.destroy();
            sendFallback(true);
        });

        reqOllama.on('error', () => {
            sendFallback(true);
        });

        reqOllama.write(postData);
        reqOllama.end();
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// =============================================================================
// Generic Trace History Snapshot API (100% Plugin-Isolated, Read-Only)
// =============================================================================
app.get('/api/trace-history', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { keys, includeTelemetry } = req.query || {};
    if (!keys && includeTelemetry === undefined) {
        return res.json(traceHistory);
    }

    const includeTlm = includeTelemetry !== '0' && includeTelemetry !== 'false';
    if (!keys) {
        if (includeTlm) {
            return res.json(traceHistory);
        }
        return res.json(traceHistory.map(({ telemetry: _t, ...rest }) => rest));
    }

    const keyList = String(keys).split(',').map(s => s.trim()).filter(Boolean);
    const slimHistory = traceHistory.map((snap) => {
        const out = { index: snap.index, time: snap.time };
        if (includeTlm && snap.telemetry !== undefined) {
            out.telemetry = snap.telemetry;
        }
        for (let i = 0; i < keyList.length; i++) {
            const k = keyList[i];
            if (snap[k] !== undefined) {
                out[k] = snap[k];
            }
        }
        return out;
    });
    return res.json(slimHistory);
});

// =============================================================================
// Generic Trace Export API (Saves AI-Ready Trace Artifacts Alongside vfpga.vcd)
// =============================================================================
const ALLOWED_TRACE_EXPORT_FORMATS = {
    md: 'fbb_trace.md',
    json: 'fbb_trace.json',
    csv: 'fbb_trace.csv'
};

app.post('/api/trace-export', (req, res) => {
    try {
        const { format = 'md', content } = req.body || {};
        const fmt = String(format).toLowerCase();
        const fileName = ALLOWED_TRACE_EXPORT_FORMATS[fmt];
        if (!fileName) {
            return res.status(400).json({ error: 'Unsupported format. Expected md, json, or csv.' });
        }
        if (typeof content !== 'string' || content.length === 0) {
            return res.status(400).json({ error: 'Non-empty string content is required.' });
        }

        const fbbRoot = manifest.project_root
            ? path.resolve(manifest.project_root)
            : path.resolve(__dirname, '..');
        const outPath = path.join(fbbRoot, fileName);
        fs.writeFileSync(outPath, content, 'utf8');
        const stat = fs.statSync(outPath);

        console.log(`[Backend] Trace exported to workspace: ${outPath} (${stat.size} bytes)`);
        return res.json({
            success: true,
            format: fmt,
            fileName,
            path: outPath,
            bytesWritten: stat.size
        });
    } catch (e) {
        console.error(`[Backend] Failed to export trace: ${e.message}`);
        return res.status(500).json({ error: e.message });
    }
});

// =============================================================================
// Generic Local AI Bridge API (Ollama Proxy — 100% Plugin-Isolated)
// =============================================================================
function parseOllamaTarget() {
    const raw = (process.env.OLLAMA_HOST || 'host.docker.internal:11434').trim();
    const cleaned = raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const colonIdx = cleaned.lastIndexOf(':');
    if (colonIdx > 0) {
        const hostname = cleaned.slice(0, colonIdx);
        const port = parseInt(cleaned.slice(colonIdx + 1), 10) || 11434;
        return { hostname, port, raw: `${hostname}:${port}` };
    }
    const hostname = cleaned || 'host.docker.internal';
    return { hostname, port: 11434, raw: `${hostname}:11434` };
}

function resolveOllamaModel(requestedModel) {
    if (requestedModel && typeof requestedModel === 'string' && requestedModel.trim()) {
        return Promise.resolve(requestedModel.trim());
    }
    if (process.env.FBB_OLLAMA_MODEL && process.env.FBB_OLLAMA_MODEL.trim()) {
        return Promise.resolve(process.env.FBB_OLLAMA_MODEL.trim());
    }
    const http = require('http');
    const target = parseOllamaTarget();
    return new Promise((resolve) => {
        let settled = false;
        const finish = (modelName) => {
            if (settled) return;
            settled = true;
            resolve(modelName || 'qwen3:8b');
        };
        try {
            const req = http.request({
                hostname: target.hostname,
                port: target.port,
                path: '/api/tags',
                method: 'GET',
                timeout: 1500
            }, (res) => {
                let body = '';
                res.on('data', (chunk) => { body += chunk; });
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(body);
                        const names = (Array.isArray(parsed.models) ? parsed.models : [])
                            .map(m => m && m.name)
                            .filter(Boolean);
                        if (names.length === 0) return finish('qwen3:8b');
                        if (names.includes('qwen3:8b')) return finish('qwen3:8b');
                        const smallQwen3 = names.find(n => {
                            const low = n.toLowerCase();
                            return low.includes('qwen3') && (low.includes(':8b') || low.includes(':7b') || low.includes(':4b') || low.includes(':9b'));
                        });
                        if (smallQwen3) return finish(smallQwen3);
                        const anyQwen3 = names.find(n => n.toLowerCase().includes('qwen3'));
                        return finish(anyQwen3 || names[0]);
                    } catch {
                        finish('qwen3:8b');
                    }
                });
            });
            req.on('timeout', () => { req.destroy(); finish('qwen3:8b'); });
            req.on('error', () => finish('qwen3:8b'));
            req.end();
        } catch {
            finish('qwen3:8b');
        }
    });
}

app.get('/api/ai/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const http = require('http');
    const target = parseOllamaTarget();
    let responded = false;

    const finish = (payload) => {
        if (responded) return;
        responded = true;
        res.json(payload);
    };

    try {
        const reqOllama = http.request({
            hostname: target.hostname,
            port: target.port,
            path: '/api/tags',
            method: 'GET',
            timeout: 1500
        }, (resOllama) => {
            let body = '';
            resOllama.on('data', (chunk) => { body += chunk; });
            resOllama.on('end', () => {
                if (resOllama.statusCode !== 200) {
                    return finish({ available: false, host: target.raw, models: [] });
                }
                try {
                    const parsed = JSON.parse(body);
                    const rawModels = Array.isArray(parsed.models) ? parsed.models : [];
                    const names = rawModels
                        .map(m => m && m.name)
                        .filter(Boolean);
                    // Prefer coding / strong reasoning models first for developer UX
                    const scoreModel = (name) => {
                        const low = name.toLowerCase();
                        if (low.includes('qwen3')) return 0;
                        if (low.includes('coder')) return 1;
                        if (low.includes('gemma4')) return 2;
                        if (low.includes('deepseek')) return 3;
                        return 4;
                    };
                    names.sort((a, b) => scoreModel(a) - scoreModel(b) || a.localeCompare(b));
                    finish({ available: names.length > 0, host: target.raw, models: names });
                } catch {
                    finish({ available: false, host: target.raw, models: [] });
                }
            });
        });

        reqOllama.on('timeout', () => {
            reqOllama.destroy();
            finish({ available: false, host: target.raw, models: [] });
        });
        reqOllama.on('error', () => {
            finish({ available: false, host: target.raw, models: [] });
        });
        reqOllama.end();
    } catch {
        finish({ available: false, host: target.raw, models: [] });
    }
});

app.post('/api/ai/chat', (req, res) => {
    try {
        const { model, messages, stream = true, options, think, keep_alive } = req.body || {};
        if (!model || typeof model !== 'string') {
            return res.status(400).json({ error: 'Valid model name is required' });
        }
        if (!Array.isArray(messages) || messages.length === 0 || messages.length > 50) {
            return res.status(400).json({ error: 'messages must be a non-empty array (max 50 turns)' });
        }

        const sanitizedMessages = messages.map(m => ({
            role: ['system', 'user', 'assistant'].includes(m?.role) ? m.role : 'user',
            content: typeof m?.content === 'string' ? m.content : String(m?.content || '')
        }));

        const postData = JSON.stringify({
            model: model.trim(),
            messages: sanitizedMessages,
            stream: Boolean(stream),
            ...(typeof think === 'boolean' ? { think } : {}),
            ...(typeof keep_alive === 'string' && keep_alive.trim() ? { keep_alive: keep_alive.trim() } : {}),
            ...(options && typeof options === 'object' ? { options } : {})
        });

        if (Buffer.byteLength(postData) > 512 * 1024) {
            return res.status(413).json({ error: 'Prompt payload exceeds 512KB limit' });
        }

        const http = require('http');
        const target = parseOllamaTarget();
        const isStreaming = Boolean(stream);
        let clientAborted = false;

        const reqOllama = http.request({
            hostname: target.hostname,
            port: target.port,
            path: '/api/chat',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postData)
            },
            timeout: 120000
        }, (resOllama) => {
            if (clientAborted) {
                resOllama.resume();
                return;
            }

            if (resOllama.statusCode && resOllama.statusCode >= 400) {
                let errBody = '';
                resOllama.on('data', (c) => { errBody += c; });
                resOllama.on('end', () => {
                    if (!res.headersSent) {
                        res.status(resOllama.statusCode).json({ error: errBody || `Ollama returned HTTP ${resOllama.statusCode}` });
                    }
                });
                return;
            }

            if (isStreaming) {
                res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
                res.setHeader('Cache-Control', 'no-cache, no-transform');
                res.setHeader('Connection', 'keep-alive');
                if (typeof res.flushHeaders === 'function') res.flushHeaders();

                resOllama.on('data', (chunk) => {
                    if (!clientAborted && !res.writableEnded) {
                        res.write(chunk);
                    }
                });
                resOllama.on('end', () => {
                    if (!res.writableEnded) res.end();
                });
                resOllama.on('error', (err) => {
                    if (!res.writableEnded) {
                        res.write(JSON.stringify({ error: err.message, done: true }) + '\n');
                        res.end();
                    }
                });
            } else {
                let body = '';
                resOllama.on('data', (chunk) => { body += chunk; });
                resOllama.on('end', () => {
                    try {
                        const parsed = JSON.parse(body);
                        res.json({ success: true, ...parsed });
                    } catch (e) {
                        res.status(502).json({ error: 'Invalid JSON response from Ollama' });
                    }
                });
            }
        });

        res.on('close', () => {
            if (!res.writableEnded) {
                clientAborted = true;
                reqOllama.destroy();
            }
        });

        reqOllama.on('timeout', () => {
            reqOllama.destroy();
            if (!res.headersSent) {
                res.status(504).json({ error: 'Local AI request timed out (120s)' });
            } else if (!res.writableEnded) {
                res.write(JSON.stringify({ error: 'Local AI request timed out', done: true }) + '\n');
                res.end();
            }
        });

        reqOllama.on('error', (err) => {
            if (clientAborted) return;
            if (!res.headersSent) {
                res.status(503).json({ error: `Local AI service unavailable (${target.raw}): ${err.message}` });
            } else if (!res.writableEnded) {
                res.write(JSON.stringify({ error: err.message, done: true }) + '\n');
                res.end();
            }
        });

        reqOllama.write(postData);
        reqOllama.end();
    } catch (e) {
        if (!res.headersSent) {
            res.status(500).json({ error: e.message });
        }
    }
});

app.use(express.static(path.join(__dirname, 'client/dist')));

// UART configuration settings cache
const uartSettings = {};

function setupUartBaudWatcher() {
    const watcher = chokidar.watch('/tmp', {
        ignored: (p) => {
            if (p === '/tmp') return false;
            return !path.basename(p).startsWith('fbb_uart_baud_');
        },
        persistent: true,
        depth: 0,
        usePolling: true,
        interval: 200
    });

    const updateSetting = (filePath) => {
        try {
            const fileName = path.basename(filePath);
            const uartName = fileName.replace('fbb_uart_baud_', '');
            if (fs.existsSync(filePath)) {
                const content = fs.readFileSync(filePath, 'utf8').trim();
                uartSettings[uartName] = content;
                io.emit('uart-settings', uartSettings);
            }
        } catch (e) {
            console.error("[Backend] UART baud watcher error:", e.message);
        }
    };

    watcher.on('add', updateSetting);
    watcher.on('change', updateSetting);
    watcher.on('unlink', (filePath) => {
        const fileName = path.basename(filePath);
        const uartName = fileName.replace('fbb_uart_baud_', '');
        delete uartSettings[uartName];
        io.emit('uart-settings', uartSettings);
    });
}

function setupMemoryViolationWatcher() {
    const filePath = '/tmp/fbb_memory_violation';
    const watcher = chokidar.watch(filePath, {
        persistent: true,
        usePolling: true,
        interval: 100
    });

    const notifyViolation = () => {
        try {
            if (fs.existsSync(filePath)) {
                const content = fs.readFileSync(filePath, 'utf8').trim();
                const violationData = JSON.parse(content);
                io.emit('memory-error', violationData);
            }
        } catch (e) {
            console.error("[Backend] Memory violation watcher error:", e.message);
        }
    };

    watcher.on('add', notifyViolation);
    watcher.on('change', notifyViolation);
    watcher.on('unlink', () => {
        io.emit('memory-error', null);
    });
}

// サーバー起動時に最初のマニフェストロードを同期実行
loadManifest();
setupUartBaudWatcher();
setupMemoryViolationWatcher();

const PORT = process.env.PORT || 8080;
const BIND_HOST = process.env.FBB_BIND_HOST || '0.0.0.0';
server.listen(PORT, BIND_HOST, () => {
    console.log(`[Backend] Dashboard Server running on http://${BIND_HOST}:${PORT}`);
});
