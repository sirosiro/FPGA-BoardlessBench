/**
 * @intent:responsibility バイナリ hdmi-frame（Blob URL）プレビュー表示、Fit/ズーム制御、実測 FPS 表示、配信 FPS 上限（0〜30）制御、および Linux evdev 仮想タッチ入力（Touch: OFF/ON）・音声出力トグル（Audio: OFF/ON）ペイン
 */
import { useState, useEffect, useRef } from 'react';
import { useDashboard } from './DashboardContext';
import { Tv, AlertCircle, ZoomIn, ZoomOut, RotateCcw, Gauge, Pause, Play, Crosshair, Volume2, VolumeX } from 'lucide-react';

const HdmiOutput = () => {
  const {
    manifest,
    hdmiFrame,
    hdmiFps,
    updateHdmiFps,
    hdmiTouchEnabled,
    updateHdmiTouchEnabled,
    hdmiAudioEnabled,
    hdmiAudioDeclared,
    updateHdmiAudioEnabled,
    sendEvdevInput
  } = useDashboard();
  const hasEvdev = Boolean(manifest?.devices?.some((d) => d.type === 'evdev'));
  const hasAlsa = Boolean(manifest?.devices?.some((d) => d.type === 'alsa'));
  const showAudioToggle = Boolean(hasAlsa || hdmiAudioDeclared);
  const [lastTouchCoord, setLastTouchCoord] = useState(null);
  const lastMoveEmitRef = useRef(0);
  const [zoom, setZoom] = useState(400); // ズーム倍率 (%) のデフォルト（Fit解除時は400%などが見やすい）
  const [isFit, setIsFit] = useState(true); // 初期状態はウィンドウに収めるFitモード
  const [actualFps, setActualFps] = useState(0);
  const lastActiveFpsRef = useRef(20);
  const frameTimestampsRef = useRef([]);
  const imgRef = useRef(null);
  const pointerDownRef = useRef(false);

  useEffect(() => {
    if (hdmiFps > 0) {
      lastActiveFpsRef.current = hdmiFps;
    } else {
      frameTimestampsRef.current = [];
    }
  }, [hdmiFps]);

  useEffect(() => {
    if (!hdmiFrame || hdmiFps <= 0) return;
    const now = performance.now();
    frameTimestampsRef.current.push(now);
    const cutoff = now - 1000;
    while (frameTimestampsRef.current.length > 0 && frameTimestampsRef.current[0] < cutoff) {
      frameTimestampsRef.current.shift();
    }
  }, [hdmiFrame, hdmiFps]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (hdmiFps <= 0) {
        setActualFps(0);
        return;
      }
      const now = performance.now();
      const cutoff = now - 1000;
      while (frameTimestampsRef.current.length > 0 && frameTimestampsRef.current[0] < cutoff) {
        frameTimestampsRef.current.shift();
      }
      setActualFps(frameTimestampsRef.current.length);
    }, 500);
    return () => clearInterval(timer);
  }, [hdmiFps]);

  const handleZoomChange = (e) => {
    setZoom(Number(e.target.value));
    setIsFit(false); // スライダーを動かしたらFitモードを解除する
  };

  const enableFit = () => {
    setIsFit(true);
  };

  const handleFpsChange = (e) => {
    updateHdmiFps(Number(e.target.value));
  };

  const togglePause = () => {
    if (hdmiFps > 0) {
      updateHdmiFps(0);
    } else {
      updateHdmiFps(lastActiveFpsRef.current || 20);
    }
  };

  // Compute pixel & normalized coords strictly within the objectFit:'contain' rendered image area
  const computeImageCoords = (e) => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth || !img.naturalHeight) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    const imgAspect = natW / natH;
    const boxAspect = rect.width / rect.height;
    let drawW, drawH, offsetX, offsetY;
    if (boxAspect > imgAspect) {
      drawH = rect.height;
      drawW = drawH * imgAspect;
      offsetX = (rect.width - drawW) / 2;
      offsetY = 0;
    } else {
      drawW = rect.width;
      drawH = drawW / imgAspect;
      offsetX = 0;
      offsetY = (rect.height - drawH) / 2;
    }
    const relX = e.clientX - rect.left - offsetX;
    const relY = e.clientY - rect.top - offsetY;
    if (relX < 0 || relY < 0 || relX > drawW || relY > drawH) return null;
    const nx = Math.max(0, Math.min(1, relX / drawW));
    const ny = Math.max(0, Math.min(1, relY / drawH));
    const x = Math.max(0, Math.min(natW - 1, Math.floor(nx * natW)));
    const y = Math.max(0, Math.min(natH - 1, Math.floor(ny * natH)));
    return { x, y, nx: Number(nx.toFixed(4)), ny: Number(ny.toFixed(4)), width: natW, height: natH };
  };

  useEffect(() => {
    if (!hdmiTouchEnabled) setLastTouchCoord(null);
  }, [hdmiTouchEnabled]);

  const emitPointerEvent = (type, e, pressed) => {
    if (!hdmiTouchEnabled || !hasEvdev || !sendEvdevInput) return;
    const c = computeImageCoords(e);
    if (!c) return;
    if (type === 'move') {
      const now = performance.now();
      if (now - lastMoveEmitRef.current < 20) return;
      lastMoveEmitRef.current = now;
    }
    setLastTouchCoord({ x: c.x, y: c.y });
    sendEvdevInput({ type, nx: c.nx, ny: c.ny, pressed });
  };

  const handleImgPointerDown = (e) => {
    if (!hdmiTouchEnabled || !hasEvdev) return;
    const c = computeImageCoords(e);
    if (!c) return;
    pointerDownRef.current = true;
    if (e.currentTarget.setPointerCapture) {
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) {}
    }
    setLastTouchCoord({ x: c.x, y: c.y });
    sendEvdevInput({ type: 'down', nx: c.nx, ny: c.ny, pressed: true });
  };

  const handleImgPointerMove = (e) => {
    if (!hdmiTouchEnabled || !hasEvdev || !pointerDownRef.current) return;
    emitPointerEvent('move', e, true);
  };

  const handleImgPointerUp = (e) => {
    if (!pointerDownRef.current) return;
    pointerDownRef.current = false;
    emitPointerEvent('up', e, false);
    if (e.currentTarget.releasePointerCapture) {
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch (_) {}
    }
  };

  return (
    <div className="hdmi-panel" style={{
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      width: '100%',
      background: '#0d1117',
      color: '#c9d1d9',
      padding: '1rem',
      boxSizing: 'border-box',
      overflow: 'hidden',
      position: 'relative'
    }}>
      <style>{`
        @keyframes pulse {
          0% { opacity: 0.5; transform: scale(0.98); }
          50% { opacity: 0.9; transform: scale(1.02); }
          100% { opacity: 0.5; transform: scale(0.98); }
        }
      `}</style>
      
      {/* ズーム & FPS コントロールパネル (フローティング) */}
      <div style={{
        position: 'absolute',
        top: '1.5rem',
        right: '1.5rem',
        zIndex: 10,
        background: 'rgba(22, 27, 34, 0.85)',
        backdropFilter: 'blur(8px)',
        border: '1px solid #30363d',
        borderRadius: '8px',
        padding: '6px 12px',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '10px',
        boxShadow: '0 4px 12px rgba(0,0,0,0.5)'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }} title="Dashboard HDMI stream FPS cap (0 = Paused)">
          <button
            onClick={togglePause}
            title={hdmiFps > 0 ? 'Pause HDMI stream' : 'Resume HDMI stream'}
            style={{
              background: '#21262d',
              border: '1px solid #30363d',
              color: hdmiFps > 0 ? '#58a6ff' : '#f85149',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              padding: '3px 5px',
              borderRadius: '4px',
            }}
          >
            {hdmiFps > 0 ? <Pause size={12} /> : <Play size={12} />}
          </button>
          <Gauge size={14} style={{ color: '#8b949e' }} />
          <input
            type="range"
            min="0"
            max="30"
            step="1"
            value={hdmiFps}
            onChange={handleFpsChange}
            aria-label="HDMI Target FPS"
            style={{
              width: '76px',
              accentColor: hdmiFps > 0 ? '#3fb950' : '#f85149',
              cursor: 'pointer'
            }}
          />
          <span style={{ fontSize: '0.75rem', fontWeight: 600, minWidth: '82px', textAlign: 'right', color: hdmiFps > 0 ? '#c9d1d9' : '#f85149' }}>
            {hdmiFps > 0 ? `${hdmiFps} fps (${actualFps})` : 'Paused'}
          </span>
        </div>

        {hdmiFrame && (
          <>
            {(hasEvdev || showAudioToggle) && (
              <>
                <div style={{ width: '1px', height: '16px', background: '#30363d' }} />
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  {hasEvdev && (
                    <>
                      <button
                        onClick={() => updateHdmiTouchEnabled(!hdmiTouchEnabled)}
                        title={hdmiTouchEnabled ? 'Disable evdev touch input (/dev/input/event*)' : 'Enable evdev touch input (/dev/input/event*)'}
                        style={{
                          background: hdmiTouchEnabled ? '#0c4a6e' : '#21262d',
                          border: `1px solid ${hdmiTouchEnabled ? '#0284c7' : '#30363d'}`,
                          color: hdmiTouchEnabled ? '#e0f2fe' : '#8b949e',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '4px',
                          padding: '3px 7px',
                          borderRadius: '4px',
                          fontSize: '0.72rem',
                          fontWeight: 600
                        }}
                      >
                        <Crosshair size={12} />
                        <span>{hdmiTouchEnabled ? 'Touch: ON' : 'Touch: OFF'}</span>
                      </button>
                      {hdmiTouchEnabled && lastTouchCoord && (
                        <span style={{ fontSize: '0.7rem', fontFamily: 'monospace', color: '#38bdf8', minWidth: '58px' }}>
                          ({lastTouchCoord.x},{lastTouchCoord.y})
                        </span>
                      )}
                    </>
                  )}
                  {showAudioToggle && (
                    <button
                      onClick={() => updateHdmiAudioEnabled(!hdmiAudioEnabled)}
                      title={hdmiAudioEnabled ? 'Mute HDMI speaker output' : 'Enable HDMI speaker output (default muted for autoplay)'}
                      style={{
                        background: hdmiAudioEnabled ? '#0c4a6e' : '#21262d',
                        border: `1px solid ${hdmiAudioEnabled ? '#0284c7' : '#30363d'}`,
                        color: hdmiAudioEnabled ? '#e0f2fe' : '#8b949e',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        padding: '3px 7px',
                        borderRadius: '4px',
                        fontSize: '0.72rem',
                        fontWeight: 600
                      }}
                    >
                      {hdmiAudioEnabled ? <Volume2 size={12} /> : <VolumeX size={12} />}
                      <span>{hdmiAudioEnabled ? 'Audio: ON' : 'Audio: OFF'}</span>
                    </button>
                  )}
                </div>
              </>
            )}
            <div style={{ width: '1px', height: '16px', background: '#30363d' }} />
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <ZoomOut size={14} style={{ color: '#8b949e' }} />
              <input 
                type="range" 
                min="100" 
                max="1600" 
                step="50"
                value={isFit ? 100 : zoom} 
                onChange={handleZoomChange}
                style={{
                  width: '80px',
                  accentColor: '#58a6ff',
                  cursor: 'pointer'
                }}
              />
              <ZoomIn size={14} style={{ color: '#8b949e' }} />
              <span style={{ fontSize: '0.75rem', fontWeight: 600, minWidth: '45px', textAlign: 'right' }}>
                {isFit ? 'Fit' : `${zoom}%`}
              </span>
              <button 
                onClick={enableFit}
                title="Fit to Window"
                style={{
                  background: isFit ? '#21262d' : 'none',
                  border: 'none',
                  color: isFit ? '#58a6ff' : '#8b949e',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  padding: '2px',
                  borderRadius: '4px',
                  transition: 'background 0.2s',
                }}
                onMouseEnter={(e) => { if(!isFit) e.target.style.background = '#21262d'; }}
                onMouseLeave={(e) => { if(!isFit) e.target.style.background = 'none'; }}
              >
                <RotateCcw size={14} />
              </button>
            </div>
          </>
        )}
      </div>

      <div className="hdmi-content" style={{
        flex: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#161b22',
        borderRadius: '8px',
        border: '1px solid #30363d',
        position: 'relative',
        boxShadow: 'inset 0 4px 20px rgba(0,0,0,0.5)',
        overflow: 'auto' // 拡大時にスクロール可能にする
      }}>
        {hdmiFrame ? (
          <div style={{
            width: '100%',
            height: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
            boxSizing: 'border-box',
          }}>
            <img
              ref={imgRef}
              src={hdmiFrame}
              alt="HDMI Output"
              draggable={false}
              onPointerDown={handleImgPointerDown}
              onPointerMove={handleImgPointerMove}
              onPointerUp={handleImgPointerUp}
              style={{
                width: isFit ? '100%' : `${64 * zoom / 100}px`,
                height: isFit ? '100%' : `${64 * zoom / 100}px`,
                maxWidth: isFit ? '100%' : 'none',
                maxHeight: isFit ? '100%' : 'none',
                objectFit: 'contain',
                imageRendering: 'pixelated',
                borderRadius: '4px',
                boxShadow: '0 8px 32px rgba(0,0,0,0.8)',
                border: '1px solid #30363d',
                cursor: (hdmiTouchEnabled && hasEvdev) ? 'crosshair' : 'default',
                touchAction: (hdmiTouchEnabled && hasEvdev) ? 'none' : 'auto',
                userSelect: 'none',
                transition: 'width 0.1s ease-out, height 0.1s ease-out'
              }}
            />
          </div>
        ) : (
          <div className="no-signal" style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '1rem',
            color: '#8b949e',
            animation: 'pulse 2s infinite ease-in-out'
          }}>
            <div style={{ position: 'relative', display: 'inline-block' }}>
              <Tv size={48} style={{ color: '#8b949e', opacity: 0.8 }} />
              <AlertCircle size={20} style={{ 
                color: '#f85149', 
                position: 'absolute', 
                bottom: -4, 
                right: -4,
                background: '#161b22',
                borderRadius: '50%'
              }} />
            </div>
            <div style={{ fontSize: '0.9rem', fontWeight: 600, letterSpacing: '0.1em' }}>NO HDMI SIGNAL</div>
            <div style={{ fontSize: '0.75rem', opacity: 0.6 }}>Waiting for video stream...</div>
          </div>
        )}
      </div>
    </div>
  );
};

export default HdmiOutput;
