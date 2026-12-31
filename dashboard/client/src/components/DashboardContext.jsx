/**
 * @intent:responsibility WebSocket 接続・UI 状態・BroadcastChannel 画面間同期を統括する DashboardProvider / RegistersProvider / TelemetryProvider 群
 */
import { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { io } from 'socket.io-client';

const DEFAULT_CHAOS_TARGETS = {
  i2c: true,
  spi: true,
  uio: true,
  can: true,
  cdma: true,
  axi_stall: true,
  plant_bitflip: true
};

const DEFAULT_CHAOS_CONFIG = {
  enabled: false,
  mode: 'off',
  seed: '',
  rate: 0.20,
  stall_min: 8,
  stall_max: 32,
  plant_sync_mode: 'realtime',
  targets: { ...DEFAULT_CHAOS_TARGETS }
};

function normalizeChaosConfig(base, incoming) {
  const safeBase = base || DEFAULT_CHAOS_CONFIG;
  if (!incoming || typeof incoming !== 'object') return safeBase;
  const nextMode = incoming.mode !== undefined
    ? incoming.mode
    : (incoming.enabled === false ? 'off' : (incoming.enabled ? 'random' : safeBase.mode));
  return {
    ...safeBase,
    ...incoming,
    mode: nextMode,
    enabled: nextMode !== 'off',
    seed: incoming.seed !== undefined ? String(incoming.seed) : (safeBase.seed || ''),
    rate: incoming.rate !== undefined ? Number(incoming.rate) : safeBase.rate,
    stall_min: incoming.stall_min !== undefined ? Number(incoming.stall_min) : safeBase.stall_min,
    stall_max: incoming.stall_max !== undefined ? Number(incoming.stall_max) : safeBase.stall_max,
    plant_sync_mode: incoming.plant_sync_mode === 'commit'
      ? 'commit'
      : (incoming.plant_sync_mode === 'realtime' ? 'realtime' : (safeBase.plant_sync_mode || 'realtime')),
    targets: {
      ...DEFAULT_CHAOS_TARGETS,
      ...(safeBase.targets || {}),
      ...(incoming.targets && typeof incoming.targets === 'object' ? incoming.targets : {})
    }
  };
}

const DashboardContext = createContext(null);
const TelemetryContext = createContext(null);
const RegistersContext = createContext(null);

export const socket = io('http://' + window.location.hostname + ':8080', {
  transports: ['websocket']
});

export const TelemetryProvider = ({ children, isTimeTravelActive, timeTravelSnapshot }) => {
  const [scenarioTelemetry, setScenarioTelemetry] = useState(null);

  useEffect(() => {
    const handleTelemetry = (data) => setScenarioTelemetry(data);
    socket.on('scenario:telemetry', handleTelemetry);
    return () => {
      socket.off('scenario:telemetry', handleTelemetry);
    };
  }, []);

  const effectiveTelemetry = useMemo(() => {
    if (isTimeTravelActive && timeTravelSnapshot?.telemetry) {
      return timeTravelSnapshot.telemetry;
    }
    return scenarioTelemetry;
  }, [isTimeTravelActive, timeTravelSnapshot, scenarioTelemetry]);

  // Dispatch custom event for external panes (e.g., 3D Orbit Viewer) only when time-travel is active
  useEffect(() => {
    if (typeof window !== 'undefined' && effectiveTelemetry && isTimeTravelActive) {
      window.dispatchEvent(new CustomEvent('fbb:telemetry:effective', { 
        detail: { ...effectiveTelemetry, isHistorical: true } 
      }));
    }
  }, [effectiveTelemetry, isTimeTravelActive]);

  return (
    <TelemetryContext.Provider value={effectiveTelemetry}>
      {children}
    </TelemetryContext.Provider>
  );
};

export const RegistersProvider = ({ children, isTimeTravelActive, timeTravelSnapshot }) => {
  const [registers, setRegisters] = useState([]);

  useEffect(() => {
    const handleRegisters = (data) => setRegisters(data);
    socket.on('registers', handleRegisters);
    return () => {
      socket.off('registers', handleRegisters);
    };
  }, []);

  const effectiveRegisters = useMemo(() => {
    if (!isTimeTravelActive || !timeTravelSnapshot) return registers;
    const snap = timeTravelSnapshot;
    return registers.map(reg => {
      const regKey = `${reg.deviceName}_${reg.name}`;
      if (snap[regKey] !== undefined) {
        const val = snap[regKey];
        return {
          ...reg,
          decimal: val,
          value: `0x${(Number(val) >>> 0).toString(16).padStart(8, '0')}`,
          isHistorical: true
        };
      }
      return { ...reg, isHistorical: true };
    });
  }, [registers, isTimeTravelActive, timeTravelSnapshot]);

  const value = useMemo(() => ({
    registers,
    effectiveRegisters
  }), [registers, effectiveRegisters]);

  return (
    <RegistersContext.Provider value={value}>
      {children}
    </RegistersContext.Provider>
  );
};

export const DashboardProvider = ({ children }) => {
  const [connected, setConnected] = useState(false);
  const [manifest, setManifest] = useState(null);
  const [ghostMetas, setGhostMetas] = useState([]);
  const [uartLogs, setUartLogs] = useState({});
  const [uartSettings, setUartSettings] = useState({});
  const [hdmiFrame, setHdmiFrame] = useState(null);
  const [hdmiFps, setHdmiFps] = useState(20);
  const [hdmiTouchEnabled, setHdmiTouchEnabled] = useState(false);
  const [hdmiAudioEnabled, setHdmiAudioEnabled] = useState(false);
  const [hdmiAudioDeclared, setHdmiAudioDeclared] = useState(false);
  const [audioStats, setAudioStats] = useState(null);
  const [audioPlayerStats, setAudioPlayerStats] = useState({
    avail: 0,
    primed: false,
    underruns: 0,
    trims: 0,
    drops: 0,
    sampleRate: 48000,
    baseLatencyMs: null,
    outputLatencyMs: null,
    timestampDeltaMs: null,
  });
  const [audioPcmCount, setAudioPcmCount] = useState(0);
  const audioCtxRef = useRef(null);
  const audioNodeRef = useRef(null);
  const audioEnabledRef = useRef(false);
  const lastAudioPcmRef = useRef(null);
  const lastRenderedAudioRef = useRef(null);
  const renderedAudioSeqRef = useRef(0);
  const lastAlsaApplPtrRef = useRef(null);
  const hdmiBlobUrlsRef = useRef([]);
  const hasAlsa = Boolean(manifest?.devices?.some((d) => d.type === 'alsa'));
  useEffect(() => {
    audioEnabledRef.current = hdmiAudioEnabled;
    if (hdmiAudioEnabled && hasAlsa) {
      (async () => {
        try {
          if (!audioCtxRef.current) {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return;
            const ctx = new AC({ sampleRate: 48000 });
            audioCtxRef.current = ctx;
            if (ctx.audioWorklet) {
              const workletCode = `
                class FbbPcmPlayer extends AudioWorkletProcessor {
                  constructor() {
                    super();
                    this.cap = 48000;
                    this.prebuf = 4096;    // ~85ms jitter cushion before starting playback
                    this.target = 8192;    // ~170ms steady-state trim target
                    this.maxBuf = 16384;   // ~341ms cap to prevent unbounded drift latency
                    this.fadeLen = 64;     // ~1.3ms anti-click fade-in on start/resume
                    this.ringL = new Float32Array(this.cap);
                    this.ringR = new Float32Array(this.cap);
                    this.rIdx = 0;
                    this.wIdx = 0;
                    this.avail = 0;
                    this.primed = false;
                    this.lastL = 0;
                    this.lastR = 0;
                    this.fadeIn = 0;
                    this.underruns = 0;
                    this.trims = 0;
                    this.drops = 0;
                    this.statTick = 0;
                    // Fixed-size DAC output tap ring (zero allocation in process()) for speaker-synced visualization
                    this.tapCap = 1024;
                    this.tapL = new Float32Array(this.tapCap);
                    this.tapR = new Float32Array(this.tapCap);
                    this.tapPos = 0;
                    this.tapTick = 0;
                    this.tapDirty = false;
                    this.port.onmessage = (e) => {
                      const d = e.data;
                      if (!d) return;
                      if (d.cmd === 'reset') {
                        this.rIdx = 0;
                        this.wIdx = 0;
                        this.avail = 0;
                        this.primed = false;
                        this.lastL = 0;
                        this.lastR = 0;
                        this.fadeIn = 0;
                        this.underruns = 0;
                        this.trims = 0;
                        this.drops = 0;
                        this.statTick = 0;
                        this.tapL.fill(0);
                        this.tapR.fill(0);
                        this.tapPos = 0;
                        this.tapTick = 0;
                        this.tapDirty = false;
                        this.port.postMessage({
                          type: 'stats',
                          avail: 0,
                          primed: false,
                          underruns: 0,
                          trims: 0,
                          drops: 0,
                          sampleRate
                        });
                        return;
                      }
                      if (!d.left) return;
                      const len = d.left.length;
                      for (let i = 0; i < len; i++) {
                        if (this.avail >= this.cap) {
                          this.rIdx = (this.rIdx + 1) % this.cap;
                          this.avail--;
                          this.drops++;
                        }
                        this.ringL[this.wIdx] = d.left[i];
                        this.ringR[this.wIdx] = d.right ? d.right[i] : d.left[i];
                        this.wIdx = (this.wIdx + 1) % this.cap;
                        this.avail++;
                      }
                      // Guard against clock drift / background-tab bursts accumulating multi-second delay
                      if (this.avail > this.maxBuf) {
                        const drop = this.avail - this.target;
                        this.rIdx = (this.rIdx + drop) % this.cap;
                        this.avail = this.target;
                        this.fadeIn = 0;
                        this.trims++;
                      }
                      if (!this.primed && this.avail >= this.prebuf) {
                        this.primed = true;
                        this.fadeIn = 0;
                      }
                    };
                  }
                  process(inputs, outputs) {
                    const out = outputs[0];
                    if (!out || out.length === 0) return true;
                    const outL = out[0];
                    const outR = out.length > 1 ? out[1] : null;
                    for (let i = 0; i < outL.length; i++) {
                      if (this.primed && this.avail > 0) {
                        let sL = this.ringL[this.rIdx];
                        let sR = this.ringR[this.rIdx];
                        if (this.fadeIn < this.fadeLen) {
                          const g = this.fadeIn / this.fadeLen;
                          sL = this.lastL + (sL - this.lastL) * g;
                          sR = this.lastR + (sR - this.lastR) * g;
                          this.fadeIn++;
                        }
                        this.lastL = sL;
                        this.lastR = sR;
                        outL[i] = sL;
                        if (outR) outR[i] = sR;
                        this.rIdx = (this.rIdx + 1) % this.cap;
                        this.avail--;
                      } else {
                        // Smooth anti-click decay on underrun; re-prime before resuming
                        if (this.primed && this.avail === 0) {
                          this.primed = false;
                          this.underruns++;
                        }
                        this.lastL = Math.abs(this.lastL) < 1e-4 ? 0 : this.lastL * 0.96;
                        this.lastR = Math.abs(this.lastR) < 1e-4 ? 0 : this.lastR * 0.96;
                        outL[i] = this.lastL;
                        if (outR) outR[i] = this.lastR;
                      }
                      const curL = outL[i];
                      const curR = outR ? outR[i] : curL;
                      this.tapL[this.tapPos] = curL;
                      this.tapR[this.tapPos] = curR;
                      this.tapPos = (this.tapPos + 1) % this.tapCap;
                      if (this.primed || curL !== 0 || curR !== 0) {
                        this.tapDirty = true;
                      }
                    }
                    this.tapTick += outL.length;
                    if (this.tapTick >= 1600) {
                      this.tapTick = 0;
                      if (this.tapDirty) {
                        const outTapL = new Float32Array(this.tapCap);
                        const outTapR = new Float32Array(this.tapCap);
                        const first = this.tapCap - this.tapPos;
                        outTapL.set(this.tapL.subarray(this.tapPos), 0);
                        outTapL.set(this.tapL.subarray(0, this.tapPos), first);
                        outTapR.set(this.tapR.subarray(this.tapPos), 0);
                        outTapR.set(this.tapR.subarray(0, this.tapPos), first);
                        this.port.postMessage(
                          {
                            type: 'tap',
                            left: outTapL,
                            right: outTapR,
                            sampleRate,
                            contextTime: (typeof currentTime === 'number' ? currentTime : 0) + (outL.length / sampleRate),
                          },
                          [outTapL.buffer, outTapR.buffer]
                        );
                        if (!this.primed && this.lastL === 0 && this.lastR === 0) {
                          this.tapDirty = false;
                        }
                      }
                    }
                    this.statTick += outL.length;
                    if (this.statTick >= 24000) {
                      this.statTick = 0;
                      this.port.postMessage({
                        type: 'stats',
                        avail: this.avail,
                        primed: this.primed,
                        underruns: this.underruns,
                        trims: this.trims,
                        drops: this.drops,
                        sampleRate,
                        contextTime: (typeof currentTime === 'number' ? currentTime : 0) + (outL.length / sampleRate),
                      });
                    }
                    return true;
                  }
                }
                registerProcessor('fbb-pcm-player', FbbPcmPlayer);
              `;
              const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
              await ctx.audioWorklet.addModule(blobUrl);
              URL.revokeObjectURL(blobUrl);
              const readAudioLatency = (audioCtx, workletTime) => {
                if (!audioCtx) {
                  return { baseLatencyMs: null, outputLatencyMs: null, timestampDeltaMs: null, outputContextTime: null };
                }
                const baseLatencyMs = Number.isFinite(audioCtx.baseLatency)
                  ? Math.round(audioCtx.baseLatency * 10000) / 10
                  : null;
                const outputLatencyMs = Number.isFinite(audioCtx.outputLatency)
                  ? Math.round(audioCtx.outputLatency * 10000) / 10
                  : null;
                let outputContextTime = null;
                let timestampDeltaMs = null;
                if (typeof audioCtx.getOutputTimestamp === 'function') {
                  try {
                    const ots = audioCtx.getOutputTimestamp();
                    if (ots && typeof ots.contextTime === 'number' && ots.contextTime > 0) {
                      outputContextTime = ots.contextTime;
                      const refTime = (typeof workletTime === 'number' && workletTime > 0) ? workletTime : audioCtx.currentTime;
                      if (Number.isFinite(refTime) && refTime >= ots.contextTime) {
                        timestampDeltaMs = Math.round((refTime - ots.contextTime) * 10000) / 10;
                      }
                    }
                  } catch { /* ignore unsupported getOutputTimestamp */ }
                }
                return { baseLatencyMs, outputLatencyMs, timestampDeltaMs, outputContextTime };
              };
              const node = new AudioWorkletNode(ctx, 'fbb-pcm-player', { outputChannelCount: [2] });
              node.port.onmessage = (ev) => {
                const st = ev.data;
                if (!st) return;
                const lat = readAudioLatency(audioCtxRef.current, st.contextTime);
                if (st.type === 'tap') {
                  // Ref-only write: zero React re-renders for non-visualizing scenarios/panes
                  const renderTime = (typeof st.contextTime === 'number' && st.contextTime > 0)
                    ? st.contextTime
                    : (audioCtxRef.current ? audioCtxRef.current.currentTime : 0);
                  renderedAudioSeqRef.current += 1;
                  lastRenderedAudioRef.current = {
                    left: st.left,
                    right: st.right,
                    sampleRate: st.sampleRate || 48000,
                    channels: 2,
                    seq: renderedAudioSeqRef.current,
                    ts: Date.now(),
                    renderTime,
                    outputContextTime: lat.outputContextTime,
                    baseLatencyMs: lat.baseLatencyMs,
                    outputLatencyMs: lat.outputLatencyMs,
                    timestampDeltaMs: lat.timestampDeltaMs,
                  };
                  return;
                }
                if (st.type !== 'stats') return;
                setAudioPlayerStats(prev => (
                  prev.avail === st.avail &&
                  prev.primed === st.primed &&
                  prev.underruns === st.underruns &&
                  prev.trims === st.trims &&
                  prev.drops === st.drops &&
                  prev.sampleRate === st.sampleRate &&
                  prev.baseLatencyMs === lat.baseLatencyMs &&
                  prev.outputLatencyMs === lat.outputLatencyMs &&
                  prev.timestampDeltaMs === lat.timestampDeltaMs
                ) ? prev : {
                  avail: st.avail,
                  primed: st.primed,
                  underruns: st.underruns,
                  trims: st.trims,
                  drops: st.drops,
                  sampleRate: st.sampleRate || 48000,
                  baseLatencyMs: lat.baseLatencyMs,
                  outputLatencyMs: lat.outputLatencyMs,
                  timestampDeltaMs: lat.timestampDeltaMs,
                });
              };
              node.connect(ctx.destination);
              audioNodeRef.current = node;
            }
          }
          if (audioNodeRef.current) {
            audioNodeRef.current.port.postMessage({ cmd: 'reset' });
          }
          if (audioCtxRef.current && audioCtxRef.current.state === 'suspended') {
            await audioCtxRef.current.resume();
          }
        } catch (err) {
          console.warn('[DashboardContext] AudioWorklet init failed:', err);
        }
      })();
    } else if (!hdmiAudioEnabled && audioCtxRef.current && audioCtxRef.current.state === 'running') {
      if (audioNodeRef.current) {
        audioNodeRef.current.port.postMessage({ cmd: 'reset' });
      }
      lastRenderedAudioRef.current = null;
      setAudioPlayerStats(prev => (
        prev.avail === 0 && !prev.primed && prev.underruns === 0 && prev.trims === 0 && prev.drops === 0 &&
        prev.baseLatencyMs === null && prev.outputLatencyMs === null && prev.timestampDeltaMs === null
      ) ? prev : {
        avail: 0, primed: false, underruns: 0, trims: 0, drops: 0,
        sampleRate: prev.sampleRate || 48000,
        baseLatencyMs: null, outputLatencyMs: null, timestampDeltaMs: null,
      });
      audioCtxRef.current.suspend().catch(() => {});
    }
  }, [hdmiAudioEnabled, hasAlsa]);
  const normalizeHdmiFps = (raw) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return 20;
    return Math.max(0, Math.min(30, Math.round(n)));
  };
  const [displayFrame, setDisplayFrame] = useState(null);
  const [display7SegFrame, setDisplay7SegFrame] = useState(null);
  const [peripheralFrames, setPeripheralFrames] = useState({});
  const [hiddenTraceKeys, setHiddenTraceKeys] = useState({});
  const [tracerState, setTracerState] = useState({
    selectedGroup: null,
    mode: 'zero_center',
    timebaseSpan: 'all'
  });
  const [monitorState, setMonitorState] = useState({
    expandedDevices: {},
    expandedGroups: {}
  });
  const [pluginPaneStates, setPluginPaneStates] = useState({});
  const [paneStateRevision, setPaneStateRevision] = useState(0);
  const [chaosConfig, setChaosConfig] = useState(DEFAULT_CHAOS_CONFIG);
  const chaosConfigRef = useRef(chaosConfig);
  chaosConfigRef.current = chaosConfig;
  const chaosRestoredFromLayoutRef = useRef(false);
  const [memoryError, setMemoryError] = useState(null);
  const [timeTravelState, setTimeTravelState] = useState({
    isLive: true,
    selectedIndex: null,
    snapshot: null
  });


  useEffect(() => {
    socket.on('connect', () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));
    socket.on('register-catalog', (data) => {
      if (Array.isArray(data?.ghostMetas)) {
        setGhostMetas(data.ghostMetas);
      }
    });
    socket.on('uart-init', (data) => {
      setUartLogs(data);
    });
    socket.on('uart-data', ({ name, text }) => {
      setUartLogs(prev => ({ ...prev, [name]: (prev[name] || "") + text }));
    });
    socket.on('uart-settings', (data) => {
      setUartSettings(data);
    });
    socket.on('memory-error', (data) => {
      setMemoryError(data);
    });

    const handleHdmiFrame = (data) => {
      if (!data) return;
      if (typeof data === 'string') {
        setHdmiFrame(data.startsWith('data:') || data.startsWith('blob:') ? data : `data:image/bmp;base64,${data}`);
        return;
      }
      try {
        const blob = new Blob([data], { type: 'image/bmp' });
        const url = URL.createObjectURL(blob);
        hdmiBlobUrlsRef.current.push(url);
        while (hdmiBlobUrlsRef.current.length > 2) {
          const oldUrl = hdmiBlobUrlsRef.current.shift();
          URL.revokeObjectURL(oldUrl);
        }
        setHdmiFrame(url);
      } catch (e) {
        console.warn('[DashboardContext] Failed to decode binary HDMI frame:', e);
      }
    };
    const handleHdmiConfig = (cfg) => {
      if (cfg && cfg.fps !== undefined) {
        const next = normalizeHdmiFps(cfg.fps);
        setHdmiFps(next);
      }
    };
    socket.on('hdmi-frame', handleHdmiFrame);
    socket.on('hdmi:config', handleHdmiConfig);
    const handleAudioPcm = (msg) => {
      if (!msg || !msg.pcm) return;
      const rawBuf = msg.pcm instanceof ArrayBuffer
        ? msg.pcm
        : (msg.pcm.buffer ? msg.pcm.buffer.slice(msg.pcm.byteOffset, msg.pcm.byteOffset + msg.pcm.byteLength) : null);
      if (!rawBuf) return;
      const ch = Math.max(1, Number(msg.channels || 2));
      const view = new Int16Array(rawBuf);
      const frames = Math.floor(view.length / ch);
      if (frames <= 0) return;
      const left = new Float32Array(frames);
      const right = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        left[i] = view[i * ch] / 32768.0;
        right[i] = ch > 1 ? view[i * ch + 1] / 32768.0 : left[i];
      }
      lastAudioPcmRef.current = { left, right, sampleRate: Number(msg.sample_rate || 48000), channels: ch, ts: Date.now() };
      setAudioPcmCount((c) => c + 1);
      if (audioEnabledRef.current && audioNodeRef.current) {
        const txL = left.slice();
        const txR = right.slice();
        audioNodeRef.current.port.postMessage({ left: txL, right: txR }, [txL.buffer, txR.buffer]);
      }
    };
    const handleAudioStats = (st) => {
      if (!st || typeof st !== 'object') return;
      const curAppl = typeof st.appl_ptr === 'number' ? st.appl_ptr : null;
      const prevAppl = lastAlsaApplPtrRef.current;
      const restarted = Boolean(st.restarted) || (curAppl !== null && prevAppl !== null && curAppl < prevAppl);
      if (curAppl !== null) {
        lastAlsaApplPtrRef.current = curAppl;
      }
      if (restarted) {
        // Clear stale PCM residue from previous FW session inside AudioWorklet and scope ref
        lastAudioPcmRef.current = null;
        lastRenderedAudioRef.current = null;
        if (audioNodeRef.current) {
          audioNodeRef.current.port.postMessage({ cmd: 'reset' });
        }
        setAudioPlayerStats(prev => (
          prev.avail === 0 && !prev.primed && prev.underruns === 0 && prev.trims === 0 && prev.drops === 0 &&
          prev.baseLatencyMs === null && prev.outputLatencyMs === null && prev.timestampDeltaMs === null
        ) ? prev : {
          avail: 0, primed: false, underruns: 0, trims: 0, drops: 0,
          sampleRate: prev.sampleRate || 48000,
          baseLatencyMs: null, outputLatencyMs: null, timestampDeltaMs: null,
        });
      }
      setAudioStats(st);
    };
    socket.on('audio:pcm', handleAudioPcm);
    socket.on('audio:stats', handleAudioStats);
    socket.on('display-frame', (data) => setDisplayFrame(data));
    socket.on('display-7seg-frame', (data) => setDisplay7SegFrame(data));
    socket.on('peripheral:frame', ({ name, data }) => {
      setPeripheralFrames(prev => ({ ...prev, [name]: data }));
    });


    const handleChaosStatus = (data) => {
      if (data?.chaos) {
        const next = normalizeChaosConfig(chaosConfigRef.current, data.chaos);
        chaosConfigRef.current = next;
        setChaosConfig(next);
      }
    };
    socket.on('scenario:status', handleChaosStatus);

    fetch('/api/manifest').then(res => res.json()).then(setManifest);
    fetch('/api/scenario/status')
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (data?.chaos && !chaosRestoredFromLayoutRef.current) {
          const next = normalizeChaosConfig(chaosConfigRef.current, data.chaos);
          chaosConfigRef.current = next;
          setChaosConfig(next);
        }
      })
      .catch(() => {});

    return () => {
      socket.off('connect');
      socket.off('disconnect');
      socket.off('register-catalog');
      socket.off('uart-data');
      socket.off('uart-init');
      socket.off('uart-settings');
      socket.off('memory-error');
      socket.off('hdmi-frame', handleHdmiFrame);
      socket.off('hdmi:config', handleHdmiConfig);
      socket.off('audio:pcm', handleAudioPcm);
      socket.off('audio:stats', handleAudioStats);
      const urls = hdmiBlobUrlsRef.current;
      while (urls.length > 0) {
        URL.revokeObjectURL(urls.pop());
      }
      socket.off('display-frame');
      socket.off('display-7seg-frame');
      socket.off('peripheral:frame');
      socket.off('scenario:status', handleChaosStatus);
    };
  }, []);


  const sendUart = (name, text) => {
    if (name && text) {
      socket.emit('uart-send', { name, text });
    }
  };

  const handleGpioToggle = (deviceName, bitIndex, currentOn, dataRegName = 'DATA') => {
    console.log(`[UI-DEBUG] Pin clicked: device=${deviceName}, bit=${bitIndex}, currentOn=${currentOn}, sending value=${!currentOn}`);
    socket.emit('gpio-inject', { deviceName, bitIndex, value: !currentOn, dataRegName });
  };
  
  // Cross-window BroadcastChannel synchronization (single instance + senderId self-echo guard)
  const syncChannelRef = useRef(null);
  const syncSenderIdRef = useRef(`fbb_${Math.random().toString(36).slice(2)}_${Date.now()}`);

  const postSyncMessage = useCallback((type, payload) => {
    try {
      const ch = syncChannelRef.current;
      if (ch) {
        ch.postMessage({ type, payload, senderId: syncSenderIdRef.current });
      }
    } catch { /* ignore BroadcastChannel errors */ }
  }, []);

  useEffect(() => {
    let channel;
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        channel = new BroadcastChannel('fbb_dashboard_sync');
        syncChannelRef.current = channel;
        channel.onmessage = (event) => {
          const { type, payload, senderId } = event.data || {};
          if (senderId && senderId === syncSenderIdRef.current) return;
          if (type === 'SYNC_HIDDEN_TRACE_KEYS' && payload) {
            setHiddenTraceKeys(payload);
          } else if (type === 'SYNC_TIME_TRAVEL' && payload) {
            setTimeTravelState(payload);
          } else if (type === 'SYNC_TRACER_STATE' && payload) {
            setTracerState(payload);
          } else if (type === 'SYNC_MONITOR_STATE' && payload) {
            setMonitorState(payload);
          } else if (type === 'SYNC_PLUGIN_PANE_STATES' && payload) {
            setPluginPaneStates(payload.states || {});
            if (payload.isRestore) {
              setPaneStateRevision(r => r + 1);
            }
          } else if (type === 'SYNC_CHAOS_CONFIG' && payload) {
            const next = normalizeChaosConfig(DEFAULT_CHAOS_CONFIG, payload);
            chaosConfigRef.current = next;
            setChaosConfig(next);
          } else if (type === 'SYNC_HDMI_FPS' && payload !== undefined) {
            const next = normalizeHdmiFps(payload);
            setHdmiFps(next);
          } else if (type === 'SYNC_HDMI_TOUCH' && payload !== undefined) {
            setHdmiTouchEnabled(Boolean(payload));
          } else if (type === 'SYNC_HDMI_AUDIO' && payload !== undefined) {
            setHdmiAudioEnabled(Boolean(payload));
          } else if (type === 'SYNC_HDMI_AUDIO_DECLARED' && payload !== undefined) {
            setHdmiAudioDeclared(Boolean(payload));
          }
        };
      }
    } catch (e) {
      console.warn('[DashboardContext] BroadcastChannel init error:', e);
    }
    return () => {
      if (channel) {
        if (syncChannelRef.current === channel) {
          syncChannelRef.current = null;
        }
        channel.close();
      }
    };
  }, []);

  const scrubTo = (snapshot) => {
    if (!snapshot) return;
    const newState = {
      isLive: false,
      selectedIndex: snapshot.index,
      snapshot: snapshot
    };
    setTimeTravelState(newState);
    postSyncMessage('SYNC_TIME_TRAVEL', newState);
  };

  const returnToLive = () => {
    const newState = {
      isLive: true,
      selectedIndex: null,
      snapshot: null
    };
    setTimeTravelState(newState);
    postSyncMessage('SYNC_TIME_TRAVEL', newState);
  };

  const isTimeTravelActive = !timeTravelState.isLive && !!timeTravelState.snapshot;

  const handleSpiAdcInject = (channel, value) => {
    socket.emit('spi-adc-inject', { channel, value });
  };

  const handleClearTrace = () => {
    socket.emit('trace-history-clear');
  };

  const toggleTraceKey = (key) => {
    setHiddenTraceKeys(prev => {
      const updated = {
        ...prev,
        [key]: !prev[key]
      };
      postSyncMessage('SYNC_HIDDEN_TRACE_KEYS', updated);
      return updated;
    });
  };

  const setTraceKeysVisibility = (updates) => {
    setHiddenTraceKeys(prev => {
      const updated = {
        ...prev,
        ...updates
      };
      postSyncMessage('SYNC_HIDDEN_TRACE_KEYS', updated);
      return updated;
    });
  };

  const updateTracerState = (partial) => {
    setTracerState(prev => {
      const next = { ...prev, ...partial };
      postSyncMessage('SYNC_TRACER_STATE', next);
      return next;
    });
  };

  const updateMonitorState = (partial) => {
    setMonitorState(prev => {
      const next = { ...prev, ...partial };
      postSyncMessage('SYNC_MONITOR_STATE', next);
      return next;
    });
  };

  const updatePluginPaneState = useCallback((paneId, partial) => {
    if (!paneId || !partial || typeof partial !== 'object') return;
    setPluginPaneStates(prev => {
      const currentPane = prev[paneId] || {};
      const changed = Object.keys(partial).some(k => {
        const a = currentPane[k];
        const b = partial[k];
        if (a === b) return false;
        if (a && b && typeof a === 'object' && typeof b === 'object') {
          return JSON.stringify(a) !== JSON.stringify(b);
        }
        return true;
      });
      if (!changed) return prev;
      const next = {
        ...prev,
        [paneId]: {
          ...currentPane,
          ...partial
        }
      };
      postSyncMessage('SYNC_PLUGIN_PANE_STATES', { states: next, isRestore: false });
      return next;
    });
  }, [postSyncMessage]);

  const restorePluginPaneStates = useCallback((states) => {
    const normalized = (states && typeof states === 'object') ? states : {};
    setPluginPaneStates(normalized);
    setPaneStateRevision(r => r + 1);
    postSyncMessage('SYNC_PLUGIN_PANE_STATES', { states: normalized, isRestore: true });
  }, [postSyncMessage]);

  const updateChaosConfig = useCallback((partial, opts = {}) => {
    const next = normalizeChaosConfig(chaosConfigRef.current, partial);
    chaosConfigRef.current = next;
    setChaosConfig(next);
    postSyncMessage('SYNC_CHAOS_CONFIG', next);
    if (opts.syncServer !== false) {
      socket.emit('chaos:update_config', { ...next, _quiet: opts.quiet !== false });
    }
    return next;
  }, [postSyncMessage]);

  const restoreChaosConfig = useCallback((saved) => {
    if (!saved || typeof saved !== 'object') return;
    chaosRestoredFromLayoutRef.current = true;
    const next = normalizeChaosConfig(DEFAULT_CHAOS_CONFIG, saved);
    chaosConfigRef.current = next;
    setChaosConfig(next);
    postSyncMessage('SYNC_CHAOS_CONFIG', next);
    socket.emit('chaos:update_config', next);
  }, [postSyncMessage]);

  const updateHdmiFps = useCallback((fps) => {
    const next = normalizeHdmiFps(fps);
    setHdmiFps(next);
    postSyncMessage('SYNC_HDMI_FPS', next);
    socket.emit('hdmi:set_fps', { fps: next });
    return next;
  }, [postSyncMessage]);

  const restoreHdmiFps = useCallback((fps) => {
    if (fps === undefined || fps === null) return;
    updateHdmiFps(fps);
  }, [updateHdmiFps]);

  const updateHdmiTouchEnabled = useCallback((enabled) => {
    const next = Boolean(enabled);
    setHdmiTouchEnabled(next);
    postSyncMessage('SYNC_HDMI_TOUCH', next);
    return next;
  }, [postSyncMessage]);

  const restoreHdmiTouchEnabled = useCallback((enabled) => {
    if (enabled === undefined || enabled === null) return;
    updateHdmiTouchEnabled(enabled);
  }, [updateHdmiTouchEnabled]);

  const updateHdmiAudioEnabled = useCallback((enabled) => {
    const next = Boolean(enabled);
    setHdmiAudioEnabled(next);
    postSyncMessage('SYNC_HDMI_AUDIO', next);
    return next;
  }, [postSyncMessage]);

  const updateHdmiAudioDeclared = useCallback((declared) => {
    const next = Boolean(declared);
    setHdmiAudioDeclared(next);
    postSyncMessage('SYNC_HDMI_AUDIO_DECLARED', next);
    return next;
  }, [postSyncMessage]);

  const restoreHdmiAudioEnabled = useCallback((enabled) => {
    if (enabled === undefined || enabled === null) return;
    updateHdmiAudioDeclared(true);
    updateHdmiAudioEnabled(enabled);
  }, [updateHdmiAudioDeclared, updateHdmiAudioEnabled]);

  const sendEvdevInput = useCallback((payload) => {
    if (!payload || typeof payload !== 'object') return;
    socket.emit('input:evdev', payload);
  }, []);

  const isGpioDev = (d) => {
    if (!d) return false;
    if (d.type === 'gpio') return true;
    const name = (d.name || '').toLowerCase();
    const compat = (d.compatible || '').toLowerCase();
    if (name.includes('memory') || name.includes('bram') || name.includes('dma') || compat.includes('bram') || compat.includes('dma')) {
      return false;
    }
    return (
      compat.includes('gpio') || 
      compat.includes('matrix') || 
      compat.includes('hub75') || 
      name.includes('gpio') || 
      name.includes('pin') || 
      name.includes('matrix') || 
      name.includes('hub75')
    );
  };

  const gpioDevices = manifest?.devices?.filter(isGpioDev) || [];

  const contextValue = useMemo(() => ({
    socket,
    connected,
    manifest,
    ghostMetas,
    uartLogs,
    uartSettings,
    timeTravelState,
    isTimeTravelActive,
    scrubTo,
    returnToLive,
    gpioDevices,
    sendUart,
    handleGpioToggle,
    handleSpiAdcInject,
    handleClearTrace,
    hdmiFrame,
    hdmiFps,
    updateHdmiFps,
    restoreHdmiFps,
    hdmiTouchEnabled,
    updateHdmiTouchEnabled,
    restoreHdmiTouchEnabled,
    hdmiAudioEnabled,
    hdmiAudioDeclared,
    hasAlsa,
    audioStats,
    audioPlayerStats,
    audioPcmCount,
    lastAudioPcmRef,
    lastRenderedAudioRef,
    updateHdmiAudioDeclared,
    updateHdmiAudioEnabled,
    restoreHdmiAudioEnabled,
    sendEvdevInput,
    displayFrame,
    display7SegFrame,
    peripheralFrames,
    hiddenTraceKeys,
    setHiddenTraceKeys,
    toggleTraceKey,
    setTraceKeysVisibility,
    tracerState,
    setTracerState,
    updateTracerState,
    monitorState,
    setMonitorState,
    updateMonitorState,
    pluginPaneStates,
    paneStateRevision,
    updatePluginPaneState,
    restorePluginPaneStates,
    chaosConfig,
    updateChaosConfig,
    restoreChaosConfig,
    memoryError,
    setMemoryError,
  }), [
    connected,
    manifest,
    ghostMetas,
    uartLogs,
    uartSettings,
    timeTravelState,
    isTimeTravelActive,
    gpioDevices,
    hdmiFrame,
    hdmiFps,
    updateHdmiFps,
    restoreHdmiFps,
    hdmiTouchEnabled,
    updateHdmiTouchEnabled,
    restoreHdmiTouchEnabled,
    hdmiAudioEnabled,
    hdmiAudioDeclared,
    hasAlsa,
    audioStats,
    audioPlayerStats,
    audioPcmCount,
    updateHdmiAudioDeclared,
    updateHdmiAudioEnabled,
    restoreHdmiAudioEnabled,
    sendEvdevInput,
    displayFrame,
    display7SegFrame,
    peripheralFrames,
    hiddenTraceKeys,
    tracerState,
    monitorState,
    pluginPaneStates,
    paneStateRevision,
    updatePluginPaneState,
    restorePluginPaneStates,
    chaosConfig,
    updateChaosConfig,
    restoreChaosConfig,
    memoryError
  ]);

  return (
    <DashboardContext.Provider value={contextValue}>
      <RegistersProvider
        isTimeTravelActive={isTimeTravelActive}
        timeTravelSnapshot={timeTravelState.snapshot}
      >
        <TelemetryProvider
          isTimeTravelActive={isTimeTravelActive}
          timeTravelSnapshot={timeTravelState.snapshot}
        >
          {children}
        </TelemetryProvider>
      </RegistersProvider>
    </DashboardContext.Provider>
  );
};

export const useDashboard = () => {
  const context = useContext(DashboardContext);
  if (!context) {
    throw new Error('useDashboard must be used within a DashboardProvider');
  }
  return context;
};

export const useScenarioTelemetry = () => {
  return useContext(TelemetryContext);
};

export const useRegisters = () => {
  const context = useContext(RegistersContext);
  if (!context) {
    throw new Error('useRegisters must be used within a RegistersProvider');
  }
  return context;
};
