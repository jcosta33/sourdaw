import { attachGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';

import { type DetachedPanelId, detachedPanelFrameName } from '../../models/DetachedPanel';
import { closeDetachedPanelWindow } from '../../useCases/detachedPanels/closeDetachedPanelWindow';
import { setDetachedPanelWindowTitle } from '../../useCases/detachedPanels/setDetachedPanelWindowTitle';

import { registerDetachedWindow } from './detachedWindowRegistry';
import { syncDetachedWindowStyles } from './syncDetachedWindowStyles';

export type DetachedWindowSnapshot = {
    readonly mountNode: HTMLDivElement;
    readonly portalRoot: HTMLDivElement;
    readonly childWindow: Window;
};

export type DetachedWindowStore = {
    readonly subscribe: (onStoreChange: () => void) => () => void;
    readonly getSnapshot: () => DetachedWindowSnapshot | null;
    readonly setHandlers: (onRedock: () => void, title: string) => void;
};

function createDetachedBodyElements(
    childDoc: Document,
    panelId: DetachedPanelId
): { mountNode: HTMLDivElement; portalRoot: HTMLDivElement } {
    childDoc.body.replaceChildren();
    const mountNode = childDoc.createElement('div');
    mountNode.className = 'flex h-screen w-screen flex-col overflow-hidden bg-surface-app text-foreground';
    mountNode.setAttribute('data-detached-panel', panelId);
    const portalRoot = childDoc.createElement('div');
    portalRoot.setAttribute('data-detached-portal-root', panelId);
    childDoc.body.append(mountNode, portalRoot);
    return { mountNode, portalRoot };
}

/**
 * Create an external-store controller managing the lifecycle of one detached
 * child window so React can bind via `useSyncExternalStore`.
 */
export function createDetachedWindowStore(
    panelId: DetachedPanelId,
    initialTitle: string,
    initialOnRedock: () => void
): DetachedWindowStore {
    let snapshot: DetachedWindowSnapshot | null = null;
    let latestOnRedock = initialOnRedock;
    let latestTitle = initialTitle;

    function getSnapshot(): DetachedWindowSnapshot | null {
        return snapshot;
    }

    function setHandlers(onRedock: () => void, title: string): void {
        latestOnRedock = onRedock;
        if (title === latestTitle) {
            return;
        }
        latestTitle = title;
        if (snapshot !== null && !snapshot.childWindow.closed) {
            snapshot.childWindow.document.title = title;
        }
        void setDetachedPanelWindowTitle(panelId, title);
    }

    function subscribe(onStoreChange: () => void): () => void {
        const openedChildWin = window.open('about:blank', detachedPanelFrameName(panelId), 'popup=yes');
        if (openedChildWin === null) {
            queueMicrotask(() => latestOnRedock());
            return () => undefined;
        }
        const childWin: Window = openedChildWin;

        const unregisterWindow = registerDetachedWindow(childWin);
        childWin.document.title = latestTitle;
        void setDetachedPanelWindowTitle(panelId, latestTitle);

        const disposeStyles = syncDetachedWindowStyles(document, childWin.document);
        const { mountNode, portalRoot } = createDetachedBodyElements(childWin.document, panelId);
        const detachShortcuts = attachGlobalKeyboardShortcuts(childWin);

        let closedNotified = false;
        let unmounting = false;
        function handleClosed(): void {
            if (closedNotified || unmounting) {
                return;
            }
            closedNotified = true;
            latestOnRedock();
        }
        childWin.addEventListener('beforeunload', handleClosed);
        childWin.addEventListener('unload', handleClosed);

        function closeChildWindow(): void {
            if (!childWin.closed) {
                childWin.close();
            }
        }
        window.addEventListener('beforeunload', closeChildWindow);

        snapshot = { mountNode, portalRoot, childWindow: childWin };
        onStoreChange();

        return () => {
            unmounting = true;
            snapshot = null;
            unregisterWindow();
            childWin.removeEventListener('beforeunload', handleClosed);
            childWin.removeEventListener('unload', handleClosed);
            window.removeEventListener('beforeunload', closeChildWindow);
            detachShortcuts();
            disposeStyles();
            if (!childWin.closed) {
                childWin.close();
            }
            if (!childWin.closed) {
                void closeDetachedPanelWindow(panelId);
            }
        };
    }

    return { subscribe, getSnapshot, setHandlers };
}
