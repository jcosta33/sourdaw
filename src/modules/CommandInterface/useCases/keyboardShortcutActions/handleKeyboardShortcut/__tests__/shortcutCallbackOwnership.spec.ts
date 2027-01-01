import { describe, expect, it, vi } from 'vitest';

import { parseLoopStationPadCallbackId, shortcutStore } from '../../../../stores/shortcutStore';
import { aiLeaderShortcut } from '../aiLeaderChord';
import { editingCallbackShortcuts } from '../callbackShortcuts/editingCallbackShortcuts';
import { ghostClipCallbackShortcuts } from '../callbackShortcuts/ghostClipCallbackShortcuts';
import { loopStationPadShortcut } from '../callbackShortcuts/loopStationPadCallbackShortcuts';
import { playbackCallbackShortcuts } from '../callbackShortcuts/playbackCallbackShortcuts';
import { workspaceCallbackShortcuts } from '../callbackShortcuts/workspaceCallbackShortcuts';

vi.mock('#/infra/logger/appLogger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('#/modules/Arrangement/stores', () => ({
    clipSelectionStore: { value: null },
    trackStore: { value: null },
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    acceptGhostClip: vi.fn(),
    cancelActiveTimelineGesture: vi.fn(),
    clearClipSelection: vi.fn(),
    deleteClips: vi.fn(),
    deleteTimeRange: vi.fn(),
    dismissGhostClip: vi.fn(),
    executeUndoableDuplicateTimeRange: vi.fn(),
    executeUndoableInsertTime: vi.fn(),
    selectAllClips: vi.fn(),
    selectClipWithFocus: vi.fn(),
    setMarqueeSelection: vi.fn(),
    zoomTimelineBy: vi.fn(),
}));
vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: vi.fn(),
    executeUserRedo: vi.fn(),
    executeUserUndo: vi.fn(),
    pushUndoEntry: vi.fn(),
}));
vi.mock('#/modules/SessionLauncher/stores', () => ({
    loopStationStore: { value: null },
}));
vi.mock('#/modules/SessionLauncher/useCases', () => ({
    stopAllSlots: vi.fn(),
    triggerPad: vi.fn(),
}));
vi.mock('#/modules/Transport/useCases', () => ({
    panicAllNotes: vi.fn(),
    setLoopRegion: vi.fn(),
    stopPlayback: vi.fn(),
}));
vi.mock('#/modules/WorkspaceShell/stores', () => ({
    workspaceStore: { value: null },
}));
vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    closeCollaborationPanel: vi.fn(),
    cycleAutomationVisibility: vi.fn(),
    openExportDialog: vi.fn(),
    openPreferencesDialog: vi.fn(),
    showDevicePanel: vi.fn(),
    toggleCommandPalette: vi.fn(),
    toggleMixer: vi.fn(),
    toggleTrackList: vi.fn(),
    toggleVirtualKeyboard: vi.fn(),
    toggleWorkspaceMode: vi.fn(),
}));
vi.mock('#/utils/UI/activeDragGesture', () => ({
    isDragGestureActive: vi.fn(() => false),
}));
vi.mock('../../../selectionHelpers/getAllClipIds', () => ({ getAllClipIds: vi.fn() }));
vi.mock('../../clipShortcuts/enqueueClipDuplicate', () => ({ enqueueClipDuplicate: vi.fn() }));

const staticCallbackTables = [
    { name: 'playback', table: playbackCallbackShortcuts },
    { name: 'editing', table: editingCallbackShortcuts },
    { name: 'workspace', table: workspaceCallbackShortcuts },
    { name: 'ghostClip', table: ghostClipCallbackShortcuts },
    { name: 'aiLeader', table: aiLeaderShortcut.callbacks },
];

function countStaticOwners(id: string): number {
    let count = 0;
    for (const { table } of staticCallbackTables) {
        if (Object.hasOwn(table, id)) {
            count += 1;
        }
    }
    return count;
}

describe('shortcut callback ownership', () => {
    it('gives each static callback id one table owner', () => {
        const owners = new Map<string, string[]>();
        for (const { name, table } of staticCallbackTables) {
            for (const id of Object.keys(table)) {
                const existing = owners.get(id);
                if (existing) {
                    existing.push(name);
                    continue;
                }
                owners.set(id, [name]);
            }
        }

        expect(owners.size).toBeGreaterThan(0);
        const duplicated = Array.from(owners).filter(([, names]) => names.length > 1);
        expect(duplicated).toEqual([]);
    });

    it('gives every shipped callback id exactly one static or pad owner', () => {
        const definitions = shortcutStore.value?.definitions ?? [];
        const callbackIds = new Set<string>();
        for (const definition of definitions) {
            if (definition.action.type === 'callback') {
                callbackIds.add(definition.action.id);
            }
        }

        expect(callbackIds.size).toBeGreaterThan(0);
        const unowned: string[] = [];
        for (const id of callbackIds) {
            const staticOwners = countStaticOwners(id);
            let padOwners = 0;
            if (parseLoopStationPadCallbackId(id) !== null && loopStationPadShortcut.trigger(id)) {
                padOwners = 1;
            }
            if (staticOwners + padOwners !== 1) {
                unowned.push(id);
            }
        }

        expect(unowned).toEqual([]);
    });
});
