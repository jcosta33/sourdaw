import { beforeEach, describe, it, expect, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { handleKeydown, type KeyDescriptor } from '../handleKeyboardShortcut/handleKeydown';
import { handleKeyup } from '../handleKeyboardShortcut/handleKeyup';

const eventBus = {
    emit: vi.fn(),
    on: vi.fn(() => () => undefined),
};

vi.mock('#/modules/Transport/useCases', () => ({
    stopPlayback: vi.fn(),
    seekPlayhead: vi.fn(),
    setLoopRegion: vi.fn(),
    panicAllNotes: vi.fn(),
}));

vi.mock('#/modules/SessionLauncher/useCases', () => ({
    stopAllSlots: vi.fn(),
    triggerPad: vi.fn(),
}));

vi.mock('../trackShortcuts/clearSolos', () => ({ clearSolos: vi.fn() }));
vi.mock('../trackShortcuts/addTrack', () => ({ addTrack: vi.fn() }));
vi.mock('../trackShortcuts/duplicateClip', () => ({ duplicateClip: vi.fn() }));
vi.mock('../trackShortcuts/duplicateClipToNextBar', () => ({ duplicateClipToNextBar: vi.fn() }));
vi.mock('../trackShortcuts/zoomTracksVertical', () => ({ zoomTracksVertical: vi.fn() }));

vi.mock('../workspaceShortcuts/setEditingTool', () => ({ setEditingTool: vi.fn() }));
vi.mock('../workspaceShortcuts/zoomToFit', () => ({ zoomToFit: vi.fn() }));
vi.mock('../workspaceShortcuts/zoomToSelection', () => ({ zoomToSelection: vi.fn() }));

vi.mock('#/modules/WorkspaceShell/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/WorkspaceShell/stores')>();
    return {
        ...actual,
        workspaceStore: { value: { selectedClipIds: [], selectedClipId: null } },
        toolSwapStore: { value: null, set: vi.fn() },
    };
});

vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    closeCollaborationPanel: vi.fn(),
    cycleAutomationVisibility: vi.fn(),
    toggleCommandPalette: vi.fn(),
    toggleWorkspaceMode: vi.fn(),
    setEditingTool: vi.fn(),
    startToolSwap: vi.fn(),
    finishToolSwap: vi.fn(),
    showDevicePanel: vi.fn(),
    toggleMixer: vi.fn(),
    toggleTrackList: vi.fn(),
    toggleVirtualKeyboard: vi.fn(),
    openExportDialog: vi.fn(),
    openPreferencesDialog: vi.fn(),
    getToolForKeyPress: vi.fn(() => null),
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    readMusicalRangeInputs: vi.fn(() => []),
    trackStore: { value: { selectedTrackId: null, tracks: [] } },
    resolveEligibleClipWriteTarget: vi.fn<typeof import('#/modules/Arrangement/stores').resolveEligibleClipWriteTarget>(
        () => ({ status: 'missing' })
    ),
    clipSelectionStore: { value: { selectedClipId: null, selectedClipIds: [], marqueeSelection: null } },
    readMusicalRange: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    zoomTimelineBy: vi.fn(),
    acceptGhostClip: vi.fn(),
    dismissGhostClip: vi.fn(),
    deleteTimeRange: vi.fn(),
    insertTime: vi.fn(),
    duplicateTimeRange: vi.fn(),
    removeClip: vi.fn(),
    addClip: vi.fn(),
    captureRetiredTakeLanes: vi.fn(() => []),
    restoreTakesForClip: vi.fn(),
    clearClipSelection: vi.fn(),
    deleteClips: vi.fn(() => Promise.resolve(true)),
    duplicateSelectedClipsForward: vi.fn(() => Promise.resolve(true)),
    selectAllClips: vi.fn(),
    selectClipWithFocus: vi.fn(),
    setClipSelection: vi.fn(),
    prepareDuplicateClipTargetId: vi.fn(() => 'copy-1'),
    setMarqueeSelection: vi.fn(),
    cancelActiveTimelineGesture: vi.fn(() => false),
    executeUndoableDuplicateTimeRange: vi.fn(),
    executeUndoableInsertTime: vi.fn(),
    getAllTracks: vi.fn(() => []),
    getLastClipEndBeat: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    redo: vi.fn(),
    undo: vi.fn(),
    pushUndoEntry: vi.fn(),
    executeAppAction: vi.fn(),
    executeUserAppAction: vi.fn(),
}));

vi.mock('../../../stores/shortcutStore', () => ({
    shortcutStore: { value: { definitions: [], customMappings: {} } },
}));

vi.mock('../../selectionHelpers/getAllClipIds', () => ({ getAllClipIds: vi.fn() }));
vi.mock('../../selectionHelpers/goToNextMarker', () => ({ goToNextMarker: vi.fn() }));
vi.mock('../../selectionHelpers/goToPreviousMarker', () => ({ goToPreviousMarker: vi.fn() }));

describe('handleKeyboardShortcut', () => {
    beforeEach(() => {
        injectDependencies(handleKeydown, { eventBus });
        injectDependencies(handleKeyup, { eventBus });
        vi.clearAllMocks();
    });

    it('does not synthesize voice admission on keyup for v', () => {
        handleKeyup('v');

        expect(eventBus.emit).not.toHaveBeenCalled();
    });

    it('does not synthesize voice admission on keydown for v', () => {
        const desc: KeyDescriptor = {
            key: 'v',
            mod: false,
            shift: false,
            alt: false,
            repeat: false,
            keyTarget: 'workspace',
        };

        const prevent = handleKeydown(desc);

        expect(prevent).toBe(false);
        expect(eventBus.emit).not.toHaveBeenCalled();
    });
});
