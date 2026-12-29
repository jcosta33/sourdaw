import { acceptGhostClip, zoomTimelineBy } from '#/modules/Arrangement/useCases';
import {
    cycleAutomationVisibility,
    openExportDialog,
    openPreferencesDialog,
    showDevicePanel,
    toggleCommandPalette,
    toggleMixer,
    toggleTrackList,
    toggleVirtualKeyboard,
    toggleWorkspaceMode,
} from '#/modules/WorkspaceShell/useCases';

import { getSelectedGhostClipId } from './ghostClipCallbackShortcuts';

const ZOOM_STEP = 4;

function handleZoomIn(): boolean {
    zoomTimelineBy(ZOOM_STEP);
    return true;
}

function handleZoomOut(): boolean {
    zoomTimelineBy(-ZOOM_STEP);
    return true;
}

function handleToggleCommandPalette(): boolean {
    toggleCommandPalette();
    return true;
}

function handleCycleAutomationVisibility(): boolean {
    cycleAutomationVisibility();
    return false;
}

function handleToggleWorkspaceMode(): boolean {
    // R-E1.2: Tab accepts selected ghost clip first
    const ghostId = getSelectedGhostClipId();
    if (ghostId) {
        acceptGhostClip(ghostId);
        return true;
    }
    toggleWorkspaceMode();
    return true;
}

// ── Panel toggles (not expressible as AppAction) ─────
function handleToggleMixer(): boolean {
    toggleMixer();
    return true;
}

function handleToggleTrackList(): boolean {
    toggleTrackList();
    return true;
}

function handleToggleVirtualKeyboard(): boolean {
    toggleVirtualKeyboard();
    return true;
}

function handleShowAutomationPanel(): boolean {
    showDevicePanel('automation', null);
    return true;
}

// ── Dialog openers (emit event the dialog listens to)─
function handleOpenExportDialog(): boolean {
    openExportDialog();
    return true;
}

function handleOpenPreferencesDialog(): boolean {
    openPreferencesDialog();
    return true;
}

export const workspaceCallbackShortcuts = {
    zoomIn: handleZoomIn,
    zoomOut: handleZoomOut,
    toggleCommandPalette: handleToggleCommandPalette,
    cycleAutomationVisibility: handleCycleAutomationVisibility,
    toggleWorkspaceMode: handleToggleWorkspaceMode,
    toggleMixer: handleToggleMixer,
    toggleTrackList: handleToggleTrackList,
    toggleVirtualKeyboard: handleToggleVirtualKeyboard,
    showAutomationPanel: handleShowAutomationPanel,
    openExportDialog: handleOpenExportDialog,
    openPreferencesDialog: handleOpenPreferencesDialog,
};
