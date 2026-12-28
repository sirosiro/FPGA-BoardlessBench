/**
 * @intent:responsibility 全ペイン（組込・DPPA外部ペイン）共通の永続ポータルホスト：Dockview ドッキング状態と PopoutWindow 間で React ツリーをアンマウントせず DOM コンテナ（hostDiv）のみを移動してローカル状態・メディア・スクロール・ズームを完全保持する
 */
import { createContext, useContext, useRef, useState, useCallback, useLayoutEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { getPaneDefinition } from '../panes/paneRegistry';

const PersistentPanelContext = createContext(null);

export function usePersistentPanel() {
  return useContext(PersistentPanelContext);
}

function createHostElement(panelId) {
  const div = document.createElement('div');
  div.dataset.fbbPanelHost = panelId;
  div.style.width = '100%';
  div.style.height = '100%';
  div.style.display = 'flex';
  div.style.flexDirection = 'column';
  div.style.overflow = 'hidden';
  div.style.position = 'relative';
  return div;
}

function moveNodeSafely(node, targetEl) {
  if (!node || !targetEl || node.parentNode === targetEl) return;
  if (targetEl.ownerDocument && node.ownerDocument !== targetEl.ownerDocument && typeof targetEl.ownerDocument.adoptNode === 'function') {
    targetEl.ownerDocument.adoptNode(node);
  }
  targetEl.appendChild(node);
}

export function PersistentPanelProvider({ children }) {
  const parkingRef = useRef(null);
  const hostsRef = useRef(new Map()); // panelId -> { id, componentId, params, api, containerApi, hostDiv }
  const [, forceRender] = useState(0);
  const bump = useCallback(() => forceRender((v) => v + 1), []);

  const attachHost = useCallback((panelId, componentId, extraProps, targetEl) => {
    if (!panelId || !targetEl) return;
    let entry = hostsRef.current.get(panelId);
    let changed = false;

    if (!entry) {
      entry = {
        id: panelId,
        componentId,
        params: extraProps?.params || {},
        api: extraProps?.api,
        containerApi: extraProps?.containerApi,
        hostDiv: createHostElement(panelId)
      };
      hostsRef.current.set(panelId, entry);
      changed = true;
    } else {
      if (componentId && entry.componentId !== componentId) {
        entry.componentId = componentId;
        changed = true;
      }
      if (extraProps?.params !== undefined && entry.params !== extraProps.params) {
        entry.params = extraProps.params;
        changed = true;
      }
      if (extraProps?.api !== undefined && entry.api !== extraProps.api) {
        entry.api = extraProps.api;
        changed = true;
      }
      if (extraProps?.containerApi !== undefined && entry.containerApi !== extraProps.containerApi) {
        entry.containerApi = extraProps.containerApi;
        changed = true;
      }
    }

    moveNodeSafely(entry.hostDiv, targetEl);
    if (changed) bump();
  }, [bump]);

  const detachHost = useCallback((panelId, fromEl) => {
    if (!panelId) return;
    const entry = hostsRef.current.get(panelId);
    if (!entry) return;
    // Only park if the host is still inside the unmounting slot (a newer slot may already hold it).
    if (entry.hostDiv.parentNode === fromEl && parkingRef.current) {
      moveNodeSafely(entry.hostDiv, parkingRef.current);
    }
  }, []);

  const destroyHost = useCallback((panelId) => {
    if (!panelId) return;
    const entry = hostsRef.current.get(panelId);
    if (!entry) return;
    hostsRef.current.delete(panelId);
    if (entry.hostDiv.parentNode) {
      entry.hostDiv.parentNode.removeChild(entry.hostDiv);
    }
    bump();
  }, [bump]);

  const destroyAllHosts = useCallback(() => {
    if (hostsRef.current.size === 0) return;
    hostsRef.current.forEach((entry) => {
      if (entry.hostDiv.parentNode) {
        entry.hostDiv.parentNode.removeChild(entry.hostDiv);
      }
    });
    hostsRef.current.clear();
    bump();
  }, [bump]);

  const ctxValue = useMemo(() => ({
    attachHost,
    detachHost,
    destroyHost,
    destroyAllHosts
  }), [attachHost, detachHost, destroyHost, destroyAllHosts]);

  const portals = Array.from(hostsRef.current.values()).map((entry) => {
    const paneDef = getPaneDefinition(entry.componentId);
    const Component = paneDef?.component;
    if (!Component) return null;
    return createPortal(
      <Component
        key={entry.id}
        params={entry.params}
        api={entry.api}
        containerApi={entry.containerApi}
      />,
      entry.hostDiv,
      entry.id
    );
  });

  return (
    <PersistentPanelContext.Provider value={ctxValue}>
      {children}
      <div
        ref={parkingRef}
        data-fbb-panel-parking="true"
        style={{ display: 'none' }}
        aria-hidden="true"
      />
      {portals}
    </PersistentPanelContext.Provider>
  );
}

/**
 * Lightweight slot rendered inside a Dockview panel tab or a PopoutWindow.
 * Moves the persistent hostDiv into place without unmounting the underlying React tree.
 */
export function PersistentPanelSlot({ panelId, componentId, params, api, containerApi }) {
  const ctx = usePersistentPanel();
  const slotRef = useRef(null);
  const effectiveId = panelId || api?.id;
  const effectiveComponentId = componentId || params?._componentName || api?.view?.contentComponent || (effectiveId ? effectiveId.split('_')[0] : '');

  useLayoutEffect(() => {
    const el = slotRef.current;
    if (!ctx || !el || !effectiveId) return undefined;
    ctx.attachHost(effectiveId, effectiveComponentId, { params, api, containerApi }, el);
    return () => {
      ctx.detachHost(effectiveId, el);
    };
  }, [ctx, effectiveId, effectiveComponentId, params, api, containerApi]);

  return (
    <div
      ref={slotRef}
      style={{
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        position: 'relative'
      }}
    />
  );
}

const slotWrapperCache = new Map();

/**
 * Wraps a Dockview components map so every pane (built-in and external DPPA plugin)
 * is mounted through PersistentPanelSlot with stable component references.
 */
export function wrapDockviewComponentsWithPersistentHost(rawComponents) {
  const wrapped = {};
  Object.keys(rawComponents || {}).forEach((componentId) => {
    if (!slotWrapperCache.has(componentId)) {
      const BoundSlot = (props) => (
        <PersistentPanelSlot
          panelId={props.api?.id}
          componentId={componentId}
          params={props.params}
          api={props.api}
          containerApi={props.containerApi}
        />
      );
      BoundSlot.displayName = `PersistentSlot(${componentId})`;
      slotWrapperCache.set(componentId, BoundSlot);
    }
    wrapped[componentId] = slotWrapperCache.get(componentId);
  });
  return wrapped;
}
