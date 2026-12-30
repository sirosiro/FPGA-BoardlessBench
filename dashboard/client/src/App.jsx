/**
 * @intent:responsibility Dockview ベースのウィンドウマネージャー：?screen=/?pane= 解釈、外部ペイン読込、レイアウト保存/復元、Pop-out 管理
 */
import React, { Component, useRef, useState, useEffect, useCallback, useMemo } from 'react';
import { Box, Plus, ChevronDown, ChevronRight, Search, X } from 'lucide-react';
import { DockviewReact } from 'dockview-react';
import { DashboardProvider, useDashboard } from './components/DashboardContext';
import MemoryErrorModal from './components/MemoryErrorModal';
import PopoutWindow from './components/PopoutWindow';
import DockHeaderActions from './components/DockHeaderActions';
import {
  PersistentPanelProvider,
  PersistentPanelSlot,
  usePersistentPanel,
  wrapDockviewComponentsWithPersistentHost
} from './components/PersistentPanelHost';
import {
  computeDefaultAddPaneExpanded,
  getDockviewComponentsMap,
  getHierarchicalPanesForMenu,
  getPaneDefinition,
  loadExternalPanes
} from './panes/paneRegistry';
import './App.css';

function DashboardInner() {
  const { 
    connected, 
    manifest, 
    tracerState, 
    monitorState, 
    hiddenTraceKeys, 
    pluginPaneStates,
    chaosConfig,
    hdmiFps,
    hdmiTouchEnabled,
    hdmiAudioEnabled,
    hdmiAudioDeclared,
    setTracerState, 
    setMonitorState, 
    setHiddenTraceKeys,
    restorePluginPaneStates,
    restoreChaosConfig,
    restoreHdmiFps,
    restoreHdmiTouchEnabled,
    updateHdmiAudioDeclared,
    restoreHdmiAudioEnabled
  } = useDashboard();
  const apiRef = useRef(null);
  const removePanelDisposableRef = useRef(null);
  const poppingOutIdsRef = useRef(new Set());
  const poppedOutIdsRef = useRef(new Set());
  const { destroyHost, destroyAllHosts } = usePersistentPanel();
  const [saveStatus, setSaveStatus] = useState('Save Layout');
  const [isAddPaneOpen, setIsAddPaneOpen] = useState(false);
  const [addPaneFilter, setAddPaneFilter] = useState('');
  const [savedAddPaneExpanded, setSavedAddPaneExpanded] = useState({});
  const [manualAddPaneExpanded, setManualAddPaneExpanded] = useState({});
  const [openComponentIds, setOpenComponentIds] = useState(() => new Set());
  const [poppedOutPanels, setPoppedOutPanels] = useState([]);
  const [components, setComponents] = useState(() => getDockviewComponentsMap());
  const dockComponents = useMemo(() => wrapDockviewComponentsWithPersistentHost(components), [components]);
  const dropdownRef = useRef(null);
  const lastScenarioDirRef = useRef(undefined);

  const sanitizeExpandedMap = useCallback((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    Object.entries(raw).forEach(([k, v]) => {
      if (typeof v === 'boolean') out[k] = v;
    });
    return out;
  }, []);

  const syncOpenComponents = useCallback((layoutPanelsOverride = null) => {
    const ids = new Set();
    try {
      const panelsObj = layoutPanelsOverride || apiRef.current?.toJSON?.()?.panels || {};
      Object.values(panelsObj).forEach(p => {
        const comp = p?.contentComponent || p?.params?._componentName || p?.id?.split?.('_')[0];
        if (!comp) return;
        ids.add(comp);
        const resolved = getPaneDefinition(comp);
        if (resolved?.id) ids.add(resolved.id);
      });
    } catch (_) {}
    poppedOutIdsRef.current.forEach(panelId => {
      const popped = poppedOutPanels.find(p => p.id === panelId);
      const comp = popped?.component || panelId.split('_')[0];
      if (comp) {
        ids.add(comp);
        const resolved = getPaneDefinition(comp);
        if (resolved?.id) ids.add(resolved.id);
      }
    });
    setOpenComponentIds(ids);
    return ids;
  }, [poppedOutPanels]);

  useEffect(() => {
    poppedOutIdsRef.current = new Set(poppedOutPanels.map(p => p.id));
  }, [poppedOutPanels]);

  useEffect(() => {
    return () => {
      try { removePanelDisposableRef.current?.dispose?.(); } catch (_) {}
      removePanelDisposableRef.current = null;
    };
  }, []);

  // Helper to fetch and restore saved layout (fbb_layout.json)
  const restoreSavedLayout = async (api) => {
    if (!api) return false;
    const layoutUrl = screenParam && screenParam !== 'main' && screenParam !== 'default'
      ? `/api/layout?screen=${encodeURIComponent(screenParam)}`
      : '/api/layout';

    try {
      const response = await fetch(layoutUrl);
      if (response.ok) {
        const layoutData = await response.json();
        if (layoutData && Object.keys(layoutData).length > 0) {
          // Restore pane selection / display states if present
          if (layoutData._fbb_pane_state) {
            const {
              tracer,
              monitor,
              hiddenTraceKeys: savedHidden,
              panes: savedPanes,
              chaos: savedChaos,
              hdmi: savedHdmi,
              addPaneMenu: savedAddPaneMenu
            } = layoutData._fbb_pane_state;
            if (tracer) setTracerState(prev => ({ ...prev, ...tracer }));
            if (monitor) setMonitorState(prev => ({ ...prev, ...monitor }));
            if (savedHidden) setHiddenTraceKeys(savedHidden);
            restorePluginPaneStates(savedPanes || {});
            if (savedChaos) restoreChaosConfig(savedChaos);
            if (savedHdmi && savedHdmi.fps !== undefined) restoreHdmiFps(savedHdmi.fps);
            if (savedHdmi && savedHdmi.touch !== undefined) restoreHdmiTouchEnabled(savedHdmi.touch);
            if (savedHdmi && savedHdmi.audio !== undefined) {
              restoreHdmiAudioEnabled(savedHdmi.audio);
            } else {
              updateHdmiAudioDeclared(false);
            }
            setSavedAddPaneExpanded(sanitizeExpandedMap(savedAddPaneMenu?.expandedGroups));
          } else {
            restorePluginPaneStates({});
            updateHdmiAudioDeclared(false);
            setSavedAddPaneExpanded({});
          }

          // Remap stale UART device names in saved layout to actual manifest UARTs
          const validUartNames = (manifest?.uarts || []).map(u => u.name);
          if (layoutData.panels) {
            Object.values(layoutData.panels).forEach(panel => {
              if (panel.contentComponent === 'uartTerminal' && panel.params?.deviceName) {
                if (validUartNames.length > 0 && !validUartNames.includes(panel.params.deviceName)) {
                  panel.params.deviceName = validUartNames[0];
                  panel.title = `UART: ${validUartNames[0]}`;
                }
              }
              if (panel.contentComponent === 'oledDisplay' || panel.contentComponent === 'seg7Display') {
                panel.contentComponent = 'genericPeripheralPane';
              }
            });
          }
          api.fromJSON(layoutData);
          syncOpenComponents(layoutData.panels || null);
          return true;
        }
      }
    } catch (e) {
      console.warn(`[Dashboard] Could not restore saved layout for screen '${screenParam}':`, e);
    }
    return false;
  };

  // DPPA: Load zero-rebuild external ESM panes at startup or scenario change
  useEffect(() => {
    const scenarioDir = manifest?.scenario_dir;
    if (lastScenarioDirRef.current !== undefined && lastScenarioDirRef.current !== scenarioDir) {
      setSavedAddPaneExpanded({});
      setManualAddPaneExpanded({});
    }
    lastScenarioDirRef.current = scenarioDir;

    loadExternalPanes(async () => {
      setComponents(getDockviewComponentsMap());
      if (apiRef.current) {
        await restoreSavedLayout(apiRef.current);
      }
    });
  }, [manifest?.scenario_dir]);

  // URL query parameter resolution
  const searchParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams();
  const paneParam = searchParams.get('pane');
  const screenParam = searchParams.get('screen') || 'main';

  // Restore saved plugin pane states when opened in standalone ?pane=<id> view
  useEffect(() => {
    if (!paneParam) return;
    const layoutUrl = screenParam && screenParam !== 'main' && screenParam !== 'default'
      ? `/api/layout?screen=${encodeURIComponent(screenParam)}`
      : '/api/layout';
    fetch(layoutUrl)
      .then(res => (res.ok ? res.json() : null))
      .then(layoutData => {
        if (layoutData?._fbb_pane_state?.panes) {
          restorePluginPaneStates(layoutData._fbb_pane_state.panes);
        }
        if (layoutData?._fbb_pane_state?.chaos) {
          restoreChaosConfig(layoutData._fbb_pane_state.chaos);
        }
        if (layoutData?._fbb_pane_state?.hdmi?.fps !== undefined) {
          restoreHdmiFps(layoutData._fbb_pane_state.hdmi.fps);
        }
        if (layoutData?._fbb_pane_state?.hdmi?.touch !== undefined) {
          restoreHdmiTouchEnabled(layoutData._fbb_pane_state.hdmi.touch);
        }
        if (layoutData?._fbb_pane_state?.hdmi?.audio !== undefined) {
          restoreHdmiAudioEnabled(layoutData._fbb_pane_state.hdmi.audio);
        } else {
          updateHdmiAudioDeclared(false);
        }
      })
      .catch(() => {});
  }, [paneParam, screenParam, manifest?.scenario_dir, restorePluginPaneStates, restoreChaosConfig, restoreHdmiFps, restoreHdmiTouchEnabled, updateHdmiAudioDeclared, restoreHdmiAudioEnabled]);

  // Close dropdown on outside click or Escape key
  useEffect(() => {
    const handleClickOutside = (event) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setIsAddPaneOpen(false);
      }
    };
    const handleKeyDown = (event) => {
      if (event.key === 'Escape' && isAddPaneOpen) {
        event.stopPropagation();
        setIsAddPaneOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isAddPaneOpen]);

  // Multi-Screen: Popout event listener (triggered by DockHeaderActions or custom events)
  useEffect(() => {
    const handlePopoutEvent = (e) => {
      const panelInfo = e.detail;
      if (!panelInfo || !apiRef.current) return;

      // Mark as popping out so onDidRemovePanel keeps the persistent portal host alive
      poppingOutIdsRef.current.add(panelInfo.id);
      poppedOutIdsRef.current.add(panelInfo.id);
      setPoppedOutPanels(prev => [
        ...prev.filter(p => p.id !== panelInfo.id),
        panelInfo
      ]);

      const panel = apiRef.current.getPanel(panelInfo.id);
      if (panel) {
        apiRef.current.removePanel(panel);
      }
    };

    window.addEventListener('fbb:popout', handlePopoutEvent);
    return () => window.removeEventListener('fbb:popout', handlePopoutEvent);
  }, []);

  // Handler to re-dock a popped-out panel back into main Dockview
  const handleReDock = useCallback((panelInfo) => {
    poppedOutIdsRef.current.delete(panelInfo.id);
    setPoppedOutPanels(prev => prev.filter(p => p.id !== panelInfo.id));
    if (apiRef.current) {
      const existing = apiRef.current.getPanel(panelInfo.id);
      if (!existing) {
        apiRef.current.addPanel({
          id: panelInfo.id,
          component: panelInfo.component || panelInfo.id.split('_')[0],
          title: panelInfo.title,
          params: panelInfo.params || {}
        });
      }
    }
  }, []);

  // @intent:rationale マウント時に外部 DPPA ペインをロード完了させてから保存済みレイアウトを復元します。
  const onReady = async (event) => {
    const api = event.api;
    apiRef.current = api;

    try { removePanelDisposableRef.current?.dispose?.(); } catch (_) {}
    if (api.onDidRemovePanel) {
      removePanelDisposableRef.current = api.onDidRemovePanel((panel) => {
        const panelId = panel?.id;
        if (!panelId) return;
        // Preserve persistent host across Dockview popout / re-dock transitions
        if (poppingOutIdsRef.current.has(panelId)) {
          poppingOutIdsRef.current.delete(panelId);
          return;
        }
        if (poppedOutIdsRef.current.has(panelId)) {
          return;
        }
        destroyHost(panelId);
      });
    }

    // 1. Ensure external DPPA plugin panes are loaded first
    try {
      await loadExternalPanes();
      setComponents(getDockviewComponentsMap());
    } catch (err) {
      console.warn('[DPPA] Pre-layout external pane loading warning:', err);
    }

    // 2. Restore saved layout (or fallback to initLayout)
    const restored = await restoreSavedLayout(api);
    if (!restored) {
      setSavedAddPaneExpanded({});
      initLayout(api);
      syncOpenComponents();
    }
  };

  const initLayout = (api) => {
    api.clear();
    const rawUarts = manifest?.uarts || [];
    const uarts = rawUarts.map((uart, index) => ({
      ...uart,
      name: uart.name || `vfpga_uart_${index + 1}`
    }));

    // 1. Create a separate panel for each UART device
    let mainUartPanelId = 'uartTerminal_default';
    if (uarts.length > 0) {
      mainUartPanelId = `uartTerminal_${uarts[0].name}`;
      uarts.forEach((uart, index) => {
        const panelId = `uartTerminal_${uart.name}`;
        const isFirst = index === 0;

        api.addPanel({
          id: panelId,
          component: 'uartTerminal',
          title: `UART: ${uart.name}`,
          params: { deviceName: uart.name, _componentName: 'uartTerminal' },
          ...(isFirst ? {} : {
            position: {
              referencePanel: mainUartPanelId,
              direction: 'within'
            }
          })
        });
      });
    } else {
      api.addPanel({
        id: 'uartTerminal_default',
        component: 'uartTerminal',
        title: 'UART Console',
        params: { deviceName: 'default', _componentName: 'uartTerminal' }
      });
    }

    const referenceId = uarts.length > 0 ? `uartTerminal_${uarts[0].name}` : 'uartTerminal_default';

    // 2. Add registerMonitor to the left of the main UART panel
    const regPanel = api.addPanel({
      id: 'registerMonitor',
      component: 'registerMonitor',
      title: 'Registers',
      params: { _componentName: 'registerMonitor' },
      position: {
        referencePanel: referenceId,
        direction: 'left',
      },
    });

    // 3. Add gpioPanel below registerMonitor
    const gpioPanel = api.addPanel({
      id: 'gpioPanel',
      component: 'gpioPanel',
      title: 'GPIO / Pin Array',
      params: { _componentName: 'gpioPanel' },
      position: {
        referencePanel: 'registerMonitor',
        direction: 'below',
      },
    });

    // 3c. Add generic peripheral panes for all PPA slaves
    const i2cSlaves = manifest?.devices?.flatMap(d => d.i2c_slaves || []) || [];
    const spiSlavesInit = manifest?.devices?.flatMap(d => d.spi_slaves || []) || [];
    const directDevicesInit = manifest?.devices?.filter(d => d.ui_widget || d.compatible?.includes('hub75')) || [];
    const allSlavesInit = [...i2cSlaves, ...spiSlavesInit, ...directDevicesInit];
    allSlavesInit.forEach((s, idx) => {
      const pTitle = s.ui_widget?.title || s.name || 'Generic Peripheral';
      const pId = `generic_peripheral_${s.name || idx}_${idx}`;
      api.addPanel({
        id: pId,
        component: 'genericPeripheralPane',
        title: pTitle,
        params: {
          pluginId: s.compatible,
          manifest: s,
          _componentName: 'genericPeripheralPane'
        },
        position: {
          referencePanel: 'gpioPanel',
          direction: 'within',
        },
      });
    });

    // 3d. Add sdCard within gpioPanel group (as a tab)
    api.addPanel({
      id: 'sdCard',
      component: 'sdCard',
      title: 'Virtual SD Card',
      params: { _componentName: 'sdCard' },
      position: {
        referencePanel: 'gpioPanel',
        direction: 'within',
      },
    });

    // 3e. Add dtsVisualizer within gpioPanel group (as a tab)
    api.addPanel({
      id: 'dtsVisualizer',
      component: 'dtsVisualizer',
      title: 'DTS Visualizer & AI',
      params: { _componentName: 'dtsVisualizer' },
      position: {
        referencePanel: 'gpioPanel',
        direction: 'within',
      },
    });

    // 4. Add registerTracer below gpioPanel
    const tracerPanel = api.addPanel({
      id: 'registerTracer',
      component: 'registerTracer',
      title: 'Tracer',
      params: { _componentName: 'registerTracer' },
      position: {
        referencePanel: 'gpioPanel',
        direction: 'below',
      },
    });

    // 5. Add hdmiOutput below the main UART panel
    const hdmiPanel = api.addPanel({
      id: 'hdmiOutput',
      component: 'hdmiOutput',
      title: 'HDMI Output Preview',
      params: { _componentName: 'hdmiOutput' },
      position: {
        referencePanel: referenceId,
        direction: 'below',
      },
    });

    // Programmatic adjustment of sizes to match default ratios
    if (regPanel?.api) {
      regPanel.api.setSize({ width: 400 });
      regPanel.api.setSize({ height: 250 });
      regPanel.api.setConstraints({ minimumWidth: 200, minimumHeight: 100 });
    }
    if (gpioPanel?.api) {
      gpioPanel.api.setConstraints({ minimumWidth: 200, minimumHeight: 100 });
    }
    if (tracerPanel?.api) {
      tracerPanel.api.setSize({ height: 350 });
      tracerPanel.api.setConstraints({ minimumWidth: 200, minimumHeight: 100 });
    }
    
    const mainPanel = api.getPanel(referenceId);
    if (mainPanel?.api && tracerPanel?.api) {
      if (typeof api.setGroupRatio === 'function') {
        api.setGroupRatio(mainPanel.api.group, 0.6);
      }
      mainPanel.api.setSize({ height: 400 });
      mainPanel.api.setConstraints({ minimumWidth: 300, minimumHeight: 150 });
    }
    
    if (hdmiPanel?.api) {
      hdmiPanel.api.setConstraints({ minimumWidth: 300, minimumHeight: 150 });
    }
  };

  const handleResetLayout = async () => {
    if (!apiRef.current) return;
    poppingOutIdsRef.current.clear();
    poppedOutIdsRef.current.clear();
    setPoppedOutPanels([]);
    setManualAddPaneExpanded({});
    destroyAllHosts();
    const restored = await restoreSavedLayout(apiRef.current);
    if (!restored) {
      restorePluginPaneStates({});
      setSavedAddPaneExpanded({});
      initLayout(apiRef.current);
      syncOpenComponents();
    }
  };

  // 単体ペインの追加・アクティブ化ハンドラー
  const handleAddPane = (id, component, title, params = {}) => {
    setIsAddPaneOpen(false);
    setAddPaneFilter('');
    if (!apiRef.current) return;
    const existing = apiRef.current.getPanel(id);
    if (existing) {
      existing.api.setActive();
    } else {
      apiRef.current.addPanel({
        id,
        component,
        title,
        params: { ...params, _componentName: component },
      });
      syncOpenComponents();
    }
  };

  // Dynamically resolve hierarchical pane groups from DPPA registry
  const paneHierarchy = useMemo(
    () => getHierarchicalPanesForMenu(manifest),
    [manifest, components]
  );

  const defaultAddPaneExpanded = useMemo(
    () => computeDefaultAddPaneExpanded(paneHierarchy, openComponentIds),
    [paneHierarchy, openComponentIds]
  );

  const effectiveAddPaneExpanded = useMemo(() => ({
    ...defaultAddPaneExpanded,
    ...savedAddPaneExpanded,
    ...manualAddPaneExpanded
  }), [defaultAddPaneExpanded, savedAddPaneExpanded, manualAddPaneExpanded]);

  const toggleAddPaneGroup = useCallback((groupId) => {
    setManualAddPaneExpanded(prev => {
      const current = prev[groupId] !== undefined
        ? prev[groupId]
        : (savedAddPaneExpanded[groupId] !== undefined
          ? savedAddPaneExpanded[groupId]
          : Boolean(defaultAddPaneExpanded[groupId]));
      return { ...prev, [groupId]: !current };
    });
  }, [defaultAddPaneExpanded, savedAddPaneExpanded]);

  // @intent:rationale 現在の Dockview のペイン配置情報をシリアライズし、バックエンド経由で保存します。?screen=<id> 指定時は画面固有のファイルへ保存されます。
  const handleSaveLayout = async () => {
    if (!apiRef.current) return;
    const layoutData = apiRef.current.toJSON();
    const liveOpenIds = syncOpenComponents(layoutData.panels || {});
    const liveDefaults = computeDefaultAddPaneExpanded(paneHierarchy, liveOpenIds);
    const expandedToSave = {
      ...liveDefaults,
      ...savedAddPaneExpanded,
      ...manualAddPaneExpanded
    };

    // Preserve Registers, Tracer, Chaos, HDMI, Add Pane accordion state, and DPPA plugin display states
    layoutData._fbb_pane_state = {
      tracer: tracerState,
      monitor: monitorState,
      hiddenTraceKeys: hiddenTraceKeys,
      panes: pluginPaneStates,
      chaos: chaosConfig,
      addPaneMenu: {
        expandedGroups: expandedToSave
      },
      hdmi: {
        fps: hdmiFps,
        ...(manifest?.devices?.some(d => d.type === 'evdev') ? { touch: hdmiTouchEnabled } : {}),
        ...((hdmiAudioDeclared || manifest?.devices?.some(d => d.type === 'alsa')) ? { audio: hdmiAudioEnabled } : {})
      }
    };

    const layoutUrl = screenParam && screenParam !== 'main' && screenParam !== 'default'
      ? `/api/layout?screen=${encodeURIComponent(screenParam)}`
      : '/api/layout';

    try {
      const response = await fetch(layoutUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(layoutData),
      });

      if (response.ok) {
        setSavedAddPaneExpanded(expandedToSave);
        setManualAddPaneExpanded({});
        setSaveStatus('Saved!');
        setTimeout(() => setSaveStatus('Save Layout'), 2000);
      } else {
        setSaveStatus('Save Failed');
        setTimeout(() => setSaveStatus('Save Layout'), 2000);
      }
    } catch (e) {
      console.error('[Dashboard] Failed to save layout:', e);
      setSaveStatus('Save Failed');
      setTimeout(() => setSaveStatus('Save Layout'), 2000);
    }
  };

  // Standalone Pane View (triggered by ?pane=<id>)
  if (paneParam) {
    const paneDef = getPaneDefinition(paneParam);
    if (paneDef) {
      const Component = paneDef.component;
      const params = Object.fromEntries(searchParams.entries());
      return (
        <div style={{ width: '100vw', height: '100vh', background: '#0d1117', color: '#c9d1d9', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          <header style={{ height: '36px', background: '#161b22', borderBottom: '1px solid #30363d', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 12px', fontSize: '0.8rem', userSelect: 'none' }}>
            <span style={{ fontWeight: 600, color: '#58a6ff' }}>F-BB Standalone: {paneDef.title}</span>
            <a href={window.location.pathname} style={{ color: '#8b949e', textDecoration: 'none', fontSize: '0.75rem' }}>&larr; Back to Full Dashboard</a>
          </header>
          <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
            <Component params={params} />
          </div>
          <MemoryErrorModal />
        </div>
      );
    }
  }

  // Filter hierarchical pane menu items (non-destructive: never mutates saved accordion state)
  const normalizedFilter = addPaneFilter.trim().toLowerCase();
  const isFiltering = normalizedFilter.length > 0;
  const filterGroups = (groups) => {
    if (!isFiltering) return groups;
    return groups
      .map(group => {
        const groupMatches = group.label.toLowerCase().includes(normalizedFilter);
        const items = groupMatches
          ? group.items
          : group.items.filter(item =>
              (item.title || '').toLowerCase().includes(normalizedFilter) ||
              (item.id || '').toLowerCase().includes(normalizedFilter)
            );
        return items.length > 0 ? { ...group, items } : null;
      })
      .filter(Boolean);
  };

  const filteredBuiltIn = filterGroups(paneHierarchy.builtIn);
  const filteredLocal = filterGroups(paneHierarchy.local);
  const filteredPlugins = filterGroups(paneHierarchy.plugins);
  const totalBuiltInCount = filteredBuiltIn.reduce((sum, g) => sum + g.items.length, 0);
  const totalLocalCount = filteredLocal.reduce((sum, g) => sum + g.items.length, 0);
  const hasAnyMenuMatch = filteredBuiltIn.length > 0 || filteredLocal.length > 0 || filteredPlugins.length > 0;

  const renderAccordionSection = (sectionId, sectionLabel, groups, badgeText, options = {}) => {
    if (groups.length === 0) return null;
    const isSectionExpanded = isFiltering ? true : Boolean(effectiveAddPaneExpanded[sectionId]);

    return (
      <div
        key={sectionId}
        style={{
          borderTop: options.withDivider ? '1px solid #30363d' : 'none',
          paddingTop: options.withDivider ? '6px' : '2px',
          marginTop: options.withDivider ? '6px' : '0'
        }}
      >
        <button
          type="button"
          className="add-pane-section-toggle"
          data-group-id={sectionId}
          aria-expanded={isSectionExpanded}
          onClick={() => toggleAddPaneGroup(sectionId)}
          style={{
            width: '100%',
            background: 'transparent',
            border: 'none',
            padding: '4px 10px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            cursor: 'pointer',
            color: '#8b949e',
            fontSize: '0.67rem',
            fontWeight: 700,
            textTransform: 'uppercase',
            letterSpacing: '0.6px'
          }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
            {isSectionExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            {sectionLabel}
          </span>
          <span
            style={{
              fontSize: '0.63rem',
              color: '#8b949e',
              background: '#21262d',
              border: '1px solid #30363d',
              borderRadius: '10px',
              padding: '0 6px',
              lineHeight: '1.4',
              fontWeight: 600
            }}
          >
            {badgeText}
          </span>
        </button>

        {isSectionExpanded && (
          <div style={{ paddingBottom: '2px' }}>
            {groups.map(group => {
              const isGroupExpanded = isFiltering ? true : Boolean(effectiveAddPaneExpanded[group.id]);
              return (
                <div key={group.id} style={{ marginTop: '1px' }}>
                  <button
                    type="button"
                    className="add-pane-group-toggle"
                    data-group-id={group.id}
                    aria-expanded={isGroupExpanded}
                    title={group.version ? `${group.label} v${group.version}` : group.label}
                    onClick={() => toggleAddPaneGroup(group.id)}
                    style={{
                      width: '100%',
                      background: 'transparent',
                      border: 'none',
                      padding: '5px 10px 5px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '6px',
                      cursor: 'pointer',
                      color: group.isActiveScenario ? '#58a6ff' : '#c9d1d9',
                      fontSize: '0.77rem',
                      fontWeight: 600,
                      textAlign: 'left',
                      transition: 'background 0.15s'
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#21262d'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: 1 }}>
                      {isGroupExpanded
                        ? <ChevronDown size={12} style={{ flexShrink: 0, color: '#8b949e' }} />
                        : <ChevronRight size={12} style={{ flexShrink: 0, color: '#8b949e' }} />}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {group.label}
                      </span>
                      {group.isActiveScenario && (
                        <span
                          style={{
                            flexShrink: 0,
                            fontSize: '0.58rem',
                            fontWeight: 700,
                            color: '#58a6ff',
                            background: 'rgba(56, 139, 253, 0.16)',
                            border: '1px solid rgba(56, 139, 253, 0.45)',
                            borderRadius: '4px',
                            padding: '0 4px',
                            letterSpacing: '0.3px',
                            lineHeight: '1.45'
                          }}
                        >
                          ACTIVE
                        </span>
                      )}
                    </span>
                    <span style={{ flexShrink: 0, fontSize: '0.66rem', color: '#8b949e', fontWeight: 500 }}>
                      {group.items.length}
                    </span>
                  </button>

                  {isGroupExpanded && (
                    <div>
                      {group.items.map(item => {
                        const ItemIcon = item.icon || Box;
                        return (
                          <div
                            key={item.id}
                            className="add-pane-item"
                            data-pane-id={item.id}
                            onClick={() => handleAddPane(item.id, item.component, item.title, item.params || {})}
                            style={{
                              padding: '5px 12px 5px 30px',
                              fontSize: '0.78rem',
                              color: '#c9d1d9',
                              display: 'flex',
                              alignItems: 'center',
                              gap: '8px',
                              cursor: 'pointer',
                              transition: 'background 0.15s, color 0.15s'
                            }}
                            onMouseEnter={(e) => {
                              e.currentTarget.style.backgroundColor = '#21262d';
                              e.currentTarget.style.color = '#58a6ff';
                            }}
                            onMouseLeave={(e) => {
                              e.currentTarget.style.backgroundColor = 'transparent';
                              e.currentTarget.style.color = '#c9d1d9';
                            }}
                          >
                            <ItemIcon size={13} style={{ color: '#8b949e', flexShrink: 0 }} />
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {item.title}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="dashboard-container" style={{ display: 'flex', flexDirection: 'column', height: '100vh', width: '100vw', overflow: 'hidden' }}>
      <header className="main-header" style={{ flex: '0 0 60px', padding: '0 2rem', background: '#161b22', borderBottom: '1px solid #30363d', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="brand" style={{ display: 'flex', alignItems: 'center' }}>
          <span className="logo-text" style={{ fontWeight: 800, fontSize: '1.2rem', color: '#58a6ff' }}>FPGA-BoardlessBench (F-BB)</span>
          <span className="version-tag" style={{ marginLeft: '0.5rem', fontSize: '0.7rem', color: '#8b949e', border: '1px solid #30363d', padding: '2px 6px', borderRadius: '4px' }}>v3.0 Premium</span>
          {screenParam && screenParam !== 'main' && screenParam !== 'default' && (
            <span
              className="screen-tag"
              style={{
                marginLeft: '0.5rem',
                fontSize: '0.72rem',
                fontWeight: 700,
                color: '#58a6ff',
                backgroundColor: 'rgba(56, 139, 253, 0.15)',
                border: '1px solid rgba(56, 139, 253, 0.4)',
                padding: '2px 8px',
                borderRadius: '4px',
                letterSpacing: '0.5px'
              }}
            >
              SCREEN: {screenParam.toUpperCase()}
            </span>
          )}
        </div>
        <div className="system-meta" style={{ display: 'flex', alignItems: 'center', gap: '1.2rem' }}>

          {/* Add Pane Dropdown Menu (Registry Driven) */}
          <div ref={dropdownRef} style={{ position: 'relative' }}>
            <button
              className="add-pane-btn"
              onClick={() => {
                setIsAddPaneOpen(prev => {
                  const next = !prev;
                  if (next) syncOpenComponents();
                  return next;
                });
              }}
              style={{
                backgroundColor: '#1f6feb',
                color: '#ffffff',
                border: '1px solid #388bfd',
                padding: '6px 12px',
                fontSize: '0.75rem',
                borderRadius: '6px',
                cursor: 'pointer',
                fontWeight: '600',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                transition: 'background 0.2s'
              }}
              onMouseEnter={(e) => e.currentTarget.style.backgroundColor = '#388bfd'}
              onMouseLeave={(e) => e.currentTarget.style.backgroundColor = '#1f6feb'}
            >
              <Plus size={14} /> Add Pane <ChevronDown size={12} style={{ transform: isAddPaneOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }} />
            </button>

            {isAddPaneOpen && (
              <div
                className="add-pane-dropdown"
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 6px)',
                  right: 0,
                  width: '296px',
                  background: '#161b22',
                  border: '1px solid #30363d',
                  borderRadius: '8px',
                  boxShadow: '0 8px 24px rgba(0,0,0,0.6)',
                  zIndex: 1000,
                  userSelect: 'none',
                  maxHeight: '80vh',
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden'
                }}
              >
                <div style={{ padding: '8px 8px 6px', borderBottom: '1px solid #30363d', flexShrink: 0 }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      background: '#0d1117',
                      border: '1px solid #30363d',
                      borderRadius: '6px',
                      padding: '4px 8px'
                    }}
                  >
                    <Search size={13} style={{ color: '#8b949e', flexShrink: 0 }} />
                    <input
                      type="text"
                      className="add-pane-filter-input"
                      placeholder="Filter panes..."
                      value={addPaneFilter}
                      onChange={(e) => setAddPaneFilter(e.target.value)}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        background: 'transparent',
                        border: 'none',
                        outline: 'none',
                        color: '#c9d1d9',
                        fontSize: '0.76rem'
                      }}
                    />
                    {isFiltering && (
                      <button
                        type="button"
                        aria-label="Clear filter"
                        onClick={() => setAddPaneFilter('')}
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color: '#8b949e',
                          cursor: 'pointer',
                          padding: 0,
                          display: 'flex',
                          alignItems: 'center'
                        }}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                </div>

                <div style={{ overflowY: 'auto', padding: '6px 0' }}>
                  {renderAccordionSection('section:builtin', 'Built-in', filteredBuiltIn, totalBuiltInCount)}
                  {renderAccordionSection('section:local', 'Local / Scenario', filteredLocal, totalLocalCount, { withDivider: filteredBuiltIn.length > 0 })}
                  {renderAccordionSection(
                    'section:plugins',
                    'Plugins',
                    filteredPlugins,
                    filteredPlugins.length,
                    { withDivider: filteredBuiltIn.length > 0 || filteredLocal.length > 0 }
                  )}
                  {!hasAnyMenuMatch && (
                    <div style={{ padding: '14px 12px', textAlign: 'center', fontSize: '0.76rem', color: '#8b949e' }}>
                      No matching panes
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <button
            className="save-layout-btn"
            onClick={handleSaveLayout}
            style={{
              backgroundColor: '#238636',
              color: '#ffffff',
              border: '1px solid #2ea44f',
              padding: '6px 12px',
              fontSize: '0.75rem',
              borderRadius: '6px',
              cursor: 'pointer',
              fontWeight: '600',
              transition: 'background 0.2s, color 0.2s'
            }}
            onMouseEnter={(e) => e.currentTarget.style.backgroundColor = '#2ea44f'}
            onMouseLeave={(e) => e.currentTarget.style.backgroundColor = '#238636'}
          >
            {saveStatus}
          </button>
          <button
            className="reset-layout-btn"
            onClick={handleResetLayout}
            style={{
              backgroundColor: '#21262d',
              color: '#c9d1d9',
              border: '1px solid #30363d',
              padding: '6px 12px',
              fontSize: '0.75rem',
              borderRadius: '6px',
              cursor: 'pointer',
              fontWeight: '600',
              transition: 'background 0.2s'
            }}
            onMouseEnter={(e) => e.currentTarget.style.backgroundColor = '#30363d'}
            onMouseLeave={(e) => e.currentTarget.style.backgroundColor = '#21262d'}
          >
            Reset Layout
          </button>
          <div className="meta-item" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.85rem', color: '#c9d1d9' }}>
            <Box size={14} /> {manifest?.model || manifest?.board || 'Loading...'}
          </div>
          <div className={`conn-status ${connected ? 'online' : 'offline'}`} style={{ fontSize: '0.85rem', fontWeight: 600 }}>
            {connected ? '● LIVE' : '○ DISCONNECTED'}
          </div>
        </div>
      </header>

      <main className="content-layout dockview-theme-dark" style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
        <DockviewReact
          components={dockComponents}
          rightHeaderActionsComponent={DockHeaderActions}
          onReady={onReady}
        />
      </main>

      {/* Multi-Screen: Popped out child windows reparent the persistent portal host without unmounting */}
      {poppedOutPanels.map(p => {
        const componentId = p.component || p.id.split('_')[0];
        if (!getPaneDefinition(componentId)) return null;
        return (
          <PopoutWindow
            key={p.id}
            title={p.title}
            win={p.win}
            onClose={() => handleReDock(p)}
          >
            <PersistentPanelSlot
              panelId={p.id}
              componentId={componentId}
              params={p.params}
            />
          </PopoutWindow>
        );
      })}

      <MemoryErrorModal />
    </div>
  );
}

class DashboardErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('[Dashboard Error Boundary]', error, errorInfo);
  }

  handleReset = () => {
    fetch('/api/layout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }).finally(() => {
      window.location.reload();
    });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          minHeight: '100vh',
          backgroundColor: '#05070a',
          color: '#f0f4f8',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '2rem',
          fontFamily: "'Outfit', 'Inter', -apple-system, sans-serif"
        }}>
          <div style={{
            maxWidth: '600px',
            width: '100%',
            backgroundColor: '#0d1117',
            border: '1px solid #30363d',
            borderRadius: '12px',
            padding: '2rem',
            boxShadow: '0 8px 32px rgba(0,0,0,0.8)'
          }}>
            <div style={{ color: '#f85149', fontSize: '1.25rem', fontWeight: 700, marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
              Dashboard Render Exception
            </div>
            <p style={{ color: '#8b949e', fontSize: '0.9rem', marginBottom: '1.5rem', lineHeight: 1.5 }}>
              An unexpected error occurred while rendering the dashboard UI. You can reload the page or reset the layout to factory defaults.
            </p>
            <div style={{
              backgroundColor: '#161b22',
              border: '1px solid #21262d',
              borderRadius: '6px',
              padding: '1rem',
              color: '#ff7b72',
              fontFamily: 'monospace',
              fontSize: '0.8rem',
              overflowX: 'auto',
              marginBottom: '1.5rem',
              whiteSpace: 'pre-wrap'
            }}>
              {this.state.error?.message || String(this.state.error)}
            </div>
            <div style={{ display: 'flex', gap: '12px' }}>
              <button
                onClick={() => window.location.reload()}
                style={{
                  backgroundColor: '#1f6feb',
                  color: '#ffffff',
                  border: '1px solid #388bfd',
                  borderRadius: '6px',
                  padding: '8px 16px',
                  fontSize: '0.85rem',
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
              >
                Reload Page
              </button>
              <button
                onClick={this.handleReset}
                style={{
                  backgroundColor: '#21262d',
                  color: '#c9d1d9',
                  border: '1px solid #30363d',
                  borderRadius: '6px',
                  padding: '8px 16px',
                  fontSize: '0.85rem',
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
              >
                Reset Saved Layout
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function App() {
  return (
    <DashboardErrorBoundary>
      <DashboardProvider>
        <PersistentPanelProvider>
          <DashboardInner />
        </PersistentPanelProvider>
      </DashboardProvider>
    </DashboardErrorBoundary>
  );
}

export default App;
