import {
    DETACHED_PANEL_CLOSE_CHANNEL,
    DETACHED_PANEL_FOCUS_CHANNEL,
    DETACHED_PANEL_SET_TITLE_CHANNEL,
    type DetachedPanelId,
} from '../channels.js';
import { assertDetachedPanelId, assertDetachedPanelTitle } from '../detachedPanelIds.js';
import { withTrustedSenderEvent, type IpcMainLike } from '../router.js';

import type { TrustGuard } from './inputs.js';

export type DetachedPanelWindowCommandTarget = {
    readonly focus: (panelId: DetachedPanelId) => boolean;
    readonly close: (panelId: DetachedPanelId) => boolean;
    readonly setTitle: (panelId: DetachedPanelId, title: string) => boolean;
};

export type RegisterDetachedPanelChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    readonly detachedPanelWindows: DetachedPanelWindowCommandTarget;
};

export const registerDetachedPanelChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    detachedPanelWindows,
}: RegisterDetachedPanelChannelsInput): void => {
    ipcMain.handle(
        DETACHED_PANEL_FOCUS_CHANNEL,
        withTrustedSenderEvent('detachedPanels.focus', isTrustedFrameUrl, (_event, panelId) =>
            detachedPanelWindows.focus(assertDetachedPanelId(panelId))
        )
    );

    ipcMain.handle(
        DETACHED_PANEL_CLOSE_CHANNEL,
        withTrustedSenderEvent('detachedPanels.close', isTrustedFrameUrl, (_event, panelId) =>
            detachedPanelWindows.close(assertDetachedPanelId(panelId))
        )
    );

    ipcMain.handle(
        DETACHED_PANEL_SET_TITLE_CHANNEL,
        withTrustedSenderEvent('detachedPanels.setTitle', isTrustedFrameUrl, (_event, panelId, title) =>
            detachedPanelWindows.setTitle(assertDetachedPanelId(panelId), assertDetachedPanelTitle(title))
        )
    );
};
