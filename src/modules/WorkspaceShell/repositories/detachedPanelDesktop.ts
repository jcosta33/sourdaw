import { desktopDetachedPanels, isDesktopRuntime } from '#/utils/desktopBridge';

import type { DetachedPanelId } from '../models/DetachedPanel';

type DetachedPanelDesktopControls = {
    readonly focus: (panelId: DetachedPanelId) => Promise<boolean>;
    readonly close: (panelId: DetachedPanelId) => Promise<boolean>;
    readonly setTitle: (panelId: DetachedPanelId, title: string) => Promise<boolean>;
};

async function invokeSafely(call: () => Promise<boolean>): Promise<boolean> {
    if (!isDesktopRuntime()) {
        return false;
    }
    try {
        return await call();
    } catch {
        return false;
    }
}

/** Desktop child-window I/O stays behind the WorkspaceShell repository boundary. */
export function detachedPanelDesktop(): DetachedPanelDesktopControls {
    return {
        focus: (panelId) => invokeSafely(() => desktopDetachedPanels().focus(panelId)),
        close: (panelId) => invokeSafely(() => desktopDetachedPanels().close(panelId)),
        setTitle: (panelId, title) => invokeSafely(() => desktopDetachedPanels().setTitle(panelId, title)),
    };
}
