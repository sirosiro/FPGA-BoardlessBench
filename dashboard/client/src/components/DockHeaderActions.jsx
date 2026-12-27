/**
 * @intent:responsibility Dockview タブヘッダー右端へ同一ウィンドウ内最大化/復帰（maximizeGroup）および別ウィンドウ切り出し（fbb:popout）ボタンを描画する拡張アクション
 * @file DockHeaderActions.jsx
 * @brief Header actions renderer for Dockview tab groups
 */

import { useState, useEffect } from 'react';
import { ExternalLink, Maximize2, Minimize2 } from 'lucide-react';

export default function DockHeaderActions(props) {
  const group = props.group;
  const containerApi = props.containerApi;
  const [isMaximized, setIsMaximized] = useState(() => Boolean(group?.api?.isMaximized?.()));

  useEffect(() => {
    setIsMaximized(Boolean(group?.api?.isMaximized?.()));
    if (!containerApi?.onDidMaximizedGroupChange) return undefined;
    const disposable = containerApi.onDidMaximizedGroupChange(() => {
      setIsMaximized(Boolean(group?.api?.isMaximized?.()));
    });
    return () => {
      try { disposable?.dispose?.(); } catch (_) {}
    };
  }, [containerApi, group]);

  useEffect(() => {
    if (!isMaximized) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
      if (group?.api?.isMaximized?.()) {
        group.api.exitMaximized();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMaximized, group]);

  const handleToggleMaximize = () => {
    const api = group?.api;
    if (!api) return;
    if (api.isMaximized?.()) {
      api.exitMaximized?.();
    } else {
      api.maximize?.();
    }
  };

  const handlePopout = () => {
    // In dockview-react, activePanel is provided directly in props,
    // or via props.group.activePanel / props.containerApi.activePanel
    const activePanel = props.activePanel || props.group?.activePanel || props.containerApi?.activePanel;
    if (!activePanel) {
      console.warn('[DockHeaderActions] No active panel found for popout:', props);
      return;
    }

    const panelId = activePanel.id;
    const title = activePanel.title || panelId;
    const params = activePanel.params || {};
    const component = activePanel.view?.contentComponent || params._componentName || panelId.split('_')[0];

    // Safari compatibility: window.open MUST be called synchronously within the direct click event
    const win = window.open(
      '',
      `fbb_popout_${panelId}_${Date.now()}`,
      'width=960,height=680,menubar=no,toolbar=no,location=no,status=no,resizable=yes'
    );

    if (!win) {
      alert('Pop-up window was blocked. Please allow pop-ups for http://localhost:8080 in your browser settings.');
      return;
    }

    // Dispatch global popout request with the opened window reference
    window.dispatchEvent(new CustomEvent('fbb:popout', {
      detail: {
        id: panelId,
        title,
        params,
        component,
        win
      }
    }));
  };

  const iconBtnStyle = (active = false) => ({
    background: active ? '#21262d' : 'transparent',
    border: 'none',
    color: active ? '#58a6ff' : '#8b949e',
    cursor: 'pointer',
    padding: '3px 5px',
    borderRadius: '4px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    transition: 'color 0.15s, background-color 0.15s'
  });

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '2px',
        paddingRight: '6px',
        height: '100%'
      }}
    >
      <button
        onClick={handleToggleMaximize}
        title={isMaximized ? 'Restore pane (Esc)' : 'Maximize pane in window (同一ウィンドウ内で最大化)'}
        aria-label={isMaximized ? 'Restore pane' : 'Maximize pane'}
        style={iconBtnStyle(isMaximized)}
        onMouseEnter={(e) => {
          e.currentTarget.style.color = '#58a6ff';
          e.currentTarget.style.backgroundColor = '#21262d';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.color = isMaximized ? '#58a6ff' : '#8b949e';
          e.currentTarget.style.backgroundColor = isMaximized ? '#21262d' : 'transparent';
        }}
      >
        {isMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
      </button>
      <button
        onClick={handlePopout}
        title="Pop out to separate window (別ウィンドウで開く)"
        aria-label="Pop out to separate window"
        style={iconBtnStyle(false)}
        onMouseEnter={(e) => {
          e.currentTarget.style.color = '#58a6ff';
          e.currentTarget.style.backgroundColor = '#21262d';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.color = '#8b949e';
          e.currentTarget.style.backgroundColor = 'transparent';
        }}
      >
        <ExternalLink size={13} />
      </button>
    </div>
  );
}
