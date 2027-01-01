import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clipSelectionStore, defaultClipSelectionState, type Track, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import * as command from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { promptUser } from '#/utils/Notification/promptUser';

import { clipCommands } from '../ClipCommands';

vi.mock('#/utils/Notification/promptUser', () => ({ promptUser: vi.fn() }));

beforeEach(() => {
    fillAudioEngineToken();
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

const track: Track = {
    id: 'track-1',
    name: 'Keys',
    kind: 'midi',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#00ff88',
    clips: [
        {
            id: 'clip-1',
            trackId: 'track-1',
            name: 'Verse',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#ff0000',
            locked: false,
            muted: false,
        },
    ],
    devices: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
    midiFx: [],
};

function clipName(): string | undefined {
    return trackStore.value?.tracks[0]?.clips[0]?.name;
}

async function renameFromPalette(name: string, onCommitted: () => void): Promise<void> {
    vi.mocked(promptUser).mockResolvedValue(name);
    const dispatch = vi.spyOn(command, 'executeUserAppAction');
    const renameCommand = clipCommands.find((entry) => entry.id === 'rename-clip');
    if (!renameCommand || typeof renameCommand.action !== 'function') {
        throw new Error('Expected a callable rename-clip command');
    }

    renameCommand.action(onCommitted);

    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    await dispatch.mock.results[0]?.value;
}

describe('Command palette Rename Clip through the real action and history', () => {
    beforeEach(async () => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip commands rename integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
        registerHandlerMap(getArrangementHandlers());
        command.clearUndoHistory();
        command.resetActionReplayAuthority();
        command.setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        agentProjectRepairStateStore.set(null);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        trackStore.set({ tracks: [structuredClone(track)], selectedTrackId: 'track-1', ghostClips: [] });
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipId: 'clip-1', selectedClipIds: ['clip-1'] });
        settlePendingProjectWritesAndCaptureRevision();
    });

    afterEach(() => {
        command.clearUndoHistory();
        command.resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        clipSelectionStore.set(defaultClipSelectionState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it('records one named undo step for a new name, which Undo and Redo reverse', async () => {
        const onCommitted = vi.fn();
        await renameFromPalette('Chorus', onCommitted);

        await vi.waitFor(() => expect(undoStore.value?.past).toHaveLength(1));
        expect(undoStore.value?.past[0]?.label).toBe('Rename clip to "Chorus"');
        expect(clipName()).toBe('Chorus');
        expect(onCommitted).toHaveBeenCalledTimes(1);

        await command.undo();
        expect(clipName()).toBe('Verse');
        expect(undoStore.value?.past).toHaveLength(0);

        await command.redo();
        expect(clipName()).toBe('Chorus');
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('records no undo step and reports no commit for an unchanged name', async () => {
        const onCommitted = vi.fn();
        await renameFromPalette('Verse', onCommitted);

        expect(undoStore.value?.past).toEqual([]);
        expect(onCommitted).not.toHaveBeenCalled();
        expect(clipName()).toBe('Verse');
    });
});
