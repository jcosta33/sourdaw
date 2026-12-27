import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clipSelectionStore, defaultClipSelectionState, defaultTrackState } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultPianoRollGridState, midiStore, pianoRollGridStore } from '#/modules/MIDI/stores';
import { setPianoRollGridSnap } from '#/modules/MIDI/useCases';

import { midiCommands } from '../MidiCommands';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

type ArrangementTrackEvents = {
    'track.removed': { trackId: string };
    'track.selectionChanged': { trackId: string | null; previousTrackId: string | null };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const CLIP_ID = 'clip-keys';
// A note on the off-beat, one played slightly early against it, and one that
// lands on a different beat at each of 1/16, 1/8 and 1/4.
const PLAYED_BEATS = [0.5, 0.46, 1.3];

function noteStarts(): number[] | undefined {
    return midiStore.value?.notesByClipId[CLIP_ID]?.map((note) => note.startBeat);
}

function quantizeFromPalette(): Promise<void> {
    const command = midiCommands.find((entry) => entry.id === 'quantize-notes');
    if (!command || typeof command.action !== 'function') {
        throw new Error('Expected a callable Quantize Notes command');
    }
    const run = command.action;
    return new Promise((resolve) => {
        run(resolve);
    });
}

describe('Quantize Notes from the palette', () => {
    beforeEach(() => {
        Container.clear();
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('palette quantize integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        pianoRollGridStore.set(defaultPianoRollGridState);
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: 't-keys', name: 'Keys', kind: 'midi' })],
            selectedTrackId: 't-keys',
        });
        const clip = addClip({
            id: CLIP_ID,
            trackId: 't-keys',
            startBeat: 0,
            endBeat: 4,
            name: 'Keys',
            type: 'midi',
        });
        if (clip === null) {
            throw new Error('Expected MIDI clip fixture');
        }
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipId: CLIP_ID });
        midiStore.set({
            probabilitySeed: 1,
            ccByClipId: {},
            pitchBendByClipId: {},
            notesByClipId: {
                [CLIP_ID]: PLAYED_BEATS.map((startBeat, index) => ({
                    id: `note-${String(index)}`,
                    pitch: 60 + index,
                    startBeat,
                    duration: 0.25,
                    velocity: 100,
                    channel: 0,
                })),
            },
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        clipSelectionStore.set(defaultClipSelectionState);
        pianoRollGridStore.set(defaultPianoRollGridState);
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('quantizes to 1/16 when no Snap has been chosen', async () => {
        await quantizeFromPalette();

        expect(noteStarts()).toEqual([0.5, 0.5, 1.25]);
    });

    it('quantizes to a 1/8 Snap, and undo and redo restore exact starts', async () => {
        setPianoRollGridSnap(0.5);

        await quantizeFromPalette();
        expect(noteStarts()).toEqual([0.5, 0.5, 1.5]);

        await undo();
        expect(noteStarts()).toEqual(PLAYED_BEATS);

        // The recorded edit carries its own grid, whatever Snap says now.
        setPianoRollGridSnap(1);
        await redo();
        expect(noteStarts()).toEqual([0.5, 0.5, 1.5]);
    });

    it('moves the notes to whole beats at a 1/4 Snap', async () => {
        setPianoRollGridSnap(1);

        await quantizeFromPalette();

        expect(noteStarts()).toEqual([1, 0, 1]);
    });

    it('records no history entry when Snap changes', () => {
        setPianoRollGridSnap(0.5);

        expect(undoHistoryStore.value?.past).toEqual([]);
    });
});
