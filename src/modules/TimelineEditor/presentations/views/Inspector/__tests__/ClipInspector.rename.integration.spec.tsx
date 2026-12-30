import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { TooltipProvider } from '#/components/ui/tooltip';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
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

import { ClipInspector } from '../ClipInspector';

vi.mock('../ClipMidiAiSection', () => ({ ClipMidiAiSection: () => null }));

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

function Inspector() {
    const clip = useStore(trackStore)?.tracks[0]?.clips[0];
    if (!clip) {
        throw new Error('Expected the seeded clip');
    }
    return (
        <TooltipProvider>
            <ClipInspector clip={clip} trackId="track-1" trackName="Keys" trackColor="#00ff88" onBack={vi.fn()} />
        </TooltipProvider>
    );
}

function clipName(): string | undefined {
    return trackStore.value?.tracks[0]?.clips[0]?.name;
}

function typeNewName(value: string): HTMLElement {
    fireEvent.doubleClick(screen.getByText('Verse'));
    const field = screen.getByRole('textbox', { name: 'Rename clip Verse' });
    fireEvent.change(field, { target: { value } });
    return field;
}

describe('ClipInspector clip rename through the real action and history', () => {
    beforeEach(async () => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Inspector clip rename');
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
        settlePendingProjectWritesAndCaptureRevision();
    });

    afterEach(() => {
        cleanup();
        command.clearUndoHistory();
        command.resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it.each([
        { gesture: 'Enter', commit: (field: HTMLElement) => fireEvent.keyDown(field, { key: 'Enter' }) },
        { gesture: 'leaving the field', commit: (field: HTMLElement) => fireEvent.blur(field) },
    ])('records one named undo step on $gesture, which Undo and Redo reverse', async ({ commit }) => {
        render(<Inspector />);
        commit(typeNewName('  Chorus  '));

        await waitFor(() => expect(undoStore.value?.past).toHaveLength(1));
        expect(undoStore.value?.past[0]?.label).toBe('Rename clip to "Chorus"');
        expect(clipName()).toBe('Chorus');

        await act(() => command.undo());
        expect(clipName()).toBe('Verse');
        expect(undoStore.value?.past).toHaveLength(0);

        await act(() => command.redo());
        expect(clipName()).toBe('Chorus');
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it.each([
        { typed: '  Verse  ', key: 'Enter' },
        { typed: '   ', key: 'Enter' },
        { typed: 'Chorus', key: 'Escape' },
    ])('records no undo step on $key with "$typed" typed', ({ typed, key }) => {
        const dispatch = vi.spyOn(command, 'executeUserAppAction');
        render(<Inspector />);
        fireEvent.keyDown(typeNewName(typed), { key });

        expect(screen.queryByRole('textbox', { name: 'Rename clip Verse' })).not.toBeInTheDocument();
        expect(dispatch).not.toHaveBeenCalled();
        expect(clipName()).toBe('Verse');
        expect(undoStore.value?.past).toEqual([]);
    });
});
