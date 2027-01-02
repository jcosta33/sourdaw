import {
    DETACHED_PANEL_CLOSE_CHANNEL,
    DETACHED_PANEL_FOCUS_CHANNEL,
    DETACHED_PANEL_SET_TITLE_CHANNEL,
    type SourdawBridge,
} from './channels.js';
import { assertDetachedPanelId, assertDetachedPanelTitle } from './detachedPanelIds.js';

import type { RendererIpc } from './bridge.js';

const expectBoolean = (method: string, value: unknown): boolean => {
    if (typeof value !== 'boolean') {
        throw new TypeError(`detachedPanels.${method} returned a non-boolean payload`);
    }
    return value;
};

export const createDetachedPanelsBridge = (ipc: RendererIpc): SourdawBridge['detachedPanels'] => ({
    focus: async (panelId) =>
        expectBoolean('focus', await ipc.invoke(DETACHED_PANEL_FOCUS_CHANNEL, assertDetachedPanelId(panelId))),
    close: async (panelId) =>
        expectBoolean('close', await ipc.invoke(DETACHED_PANEL_CLOSE_CHANNEL, assertDetachedPanelId(panelId))),
    setTitle: async (panelId, title) =>
        expectBoolean(
            'setTitle',
            await ipc.invoke(
                DETACHED_PANEL_SET_TITLE_CHANNEL,
                assertDetachedPanelId(panelId),
                assertDetachedPanelTitle(title)
            )
        ),
});
