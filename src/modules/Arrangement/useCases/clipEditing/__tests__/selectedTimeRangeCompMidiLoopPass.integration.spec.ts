import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    findAutomergeStorageRawProjectionLosses,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { prepareAutomationTimeOperation, prepareAutomationTimeStateRestore } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore as undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState, midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { prepareMidiGlobalTimeTransaction, prepareMidiTimeStateRestore } from '#/modules/MIDI/useCases';
import { prepareTimelineMapStateRestore, prepareTimelineMapTimeOperation } from '#/modules/Transport/useCases';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Take, createTake, createTakeLane } from '../../../models/TakeLane';
import { takeLaneStore, type TakeLaneStoreState } from '../../../stores/takeLaneStore';
import { trackStore, type TrackStoreState } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { resolveClipsWithComping } from '../../../useCases/resolveComping';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';
import { deleteTimeRange } from '../deleteTimeRange';

import type { automationStore } from '#/modules/Automation/stores';
import type { gainEnvelopeStore } from '../../../stores/gainEnvelopeStore';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type Project = {
    tracks: TrackStoreState;
    takeLanes: TakeLaneStoreState;
    midi: NonNullable<typeof midiStore.value>;
    automation: NonNullable<typeof automationStore.value>;
    gainEnvelopes: NonNullable<typeof gainEnvelopeStore.value>;
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

let stopProjectionBridge: () => void;

function clips() {
    const track = trackStore.value?.tracks[0];
    if (!track) {
        throw new Error('Expected the arrangement track fixture');
    }
    return track.clips;
}

function notesOf(clipId: string): NonNullable<MidiStoreState['notesByClipId'][string]> {
    const notes = midiStore.value?.notesByClipId[clipId];
    if (!notes) {
        throw new Error(`Expected notes for clip ${clipId}`);
    }
    return notes;
}

function ccsOf(clipId: string): NonNullable<MidiStoreState['ccByClipId'][string]> {
    return midiStore.value?.ccByClipId[clipId] ?? [];
}

function pitchBendsOf(clipId: string): NonNullable<MidiStoreState['pitchBendByClipId'][string]> {
    return midiStore.value?.pitchBendByClipId[clipId] ?? [];
}

function noteRows(groups: ReadonlyArray<ReadonlyArray<{ pitch: number; startBeat: number }>>): Array<[number, number]> {
    return groups.flatMap((group) => group.map((note) => [note.pitch, note.startBeat] as [number, number]));
}

function ccRows(
    groups: ReadonlyArray<ReadonlyArray<{ controller: number; value: number; beat: number }>>
): Array<[number, number, number]> {
    return groups.flatMap((group) => group.map((cc) => [cc.controller, cc.value, cc.beat] as [number, number, number]));
}

function pitchBendRows(groups: ReadonlyArray<ReadonlyArray<{ value: number; beat: number }>>): Array<[number, number]> {
    return groups.flatMap((group) => group.map((bend) => [bend.value, bend.beat] as [number, number]));
}

/**
 * One loop-recorded MIDI clip over [8,16): Pass 1 at media [0,8), Pass 2 at
 * media [8,16) with notes, CCs, and pitch bends both inside [8,10) and inside
 * [12,16), Pass 3 at media [16,24), and Pass 2 comped across [8,16).
 */
function arrangeLoopCompMidi(): { compTake: Take } {
    const passLength = 8;
    const clip = ClipDummy.create({
        id: 'source',
        trackId: 'track-1',
        type: 'midi',
        startBeat: 8,
        endBeat: 16,
    });
    const passes = [
        createTake('source', 'Pass 1', 8, 16),
        createTake('source', 'Pass 2', 8, 16, passLength),
        createTake('source', 'Pass 3', 8, 16, passLength * 2),
    ];
    const compTake = passes[1]!;
    trackStore.set({
        tracks: [TrackDummy.create({ id: 'track-1', kind: 'midi', clips: [clip] })],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    takeLaneStore.set({
        lanes: [
            {
                ...createTakeLane('track-1'),
                takes: passes,
                activeCompRegions: [{ startBeat: 8, endBeat: 16, takeId: compTake.id }],
            },
        ],
    });
    midiStore.set({
        ...defaultMidiStoreState,
        notesByClipId: {
            source: [
                { id: 'p1-a', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 },
                { id: 'p1-b', pitch: 60, startBeat: 2.5, duration: 0.5, velocity: 100 },
                { id: 'p1-c', pitch: 60, startBeat: 4.5, duration: 0.5, velocity: 100 },
                { id: 'p2-a', pitch: 62, startBeat: 8.5, duration: 0.5, velocity: 100 },
                { id: 'p2-b', pitch: 62, startBeat: 10.5, duration: 0.5, velocity: 100 },
                { id: 'p2-c', pitch: 62, startBeat: 12.5, duration: 0.5, velocity: 100 },
                { id: 'p3-a', pitch: 64, startBeat: 16.5, duration: 0.5, velocity: 100 },
                { id: 'p3-b', pitch: 64, startBeat: 18.5, duration: 0.5, velocity: 100 },
                { id: 'p3-c', pitch: 64, startBeat: 20.5, duration: 0.5, velocity: 100 },
            ],
        },
        ccByClipId: {
            source: [
                { id: 'cc-p2-left', controller: 1, value: 64, beat: 8.75, channel: 0 },
                { id: 'cc-p2-mid', controller: 1, value: 80, beat: 10.75, channel: 0 },
                { id: 'cc-p2-right', controller: 1, value: 96, beat: 12.75, channel: 0 },
            ],
        },
        pitchBendByClipId: {
            source: [
                { id: 'pb-p2-left', value: 2048, beat: 9.25, channel: 0 },
                { id: 'pb-p2-mid', value: 3072, beat: 11.25, channel: 0 },
                { id: 'pb-p2-right', value: 4096, beat: 13.25, channel: 0 },
            ],
        },
    });
    flushAutomergeStorageWrites();
    return { compTake };
}

function arrangeUncompedMidi(): void {
    const clip = ClipDummy.create({
        id: 'source',
        trackId: 'track-1',
        type: 'midi',
        startBeat: 8,
        endBeat: 16,
    });
    trackStore.set({
        tracks: [TrackDummy.create({ id: 'track-1', kind: 'midi', clips: [clip] })],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    takeLaneStore.set({ lanes: [] });
    midiStore.set({
        ...defaultMidiStoreState,
        notesByClipId: {
            source: [
                { id: 'n-left', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 },
                { id: 'n-cut', pitch: 61, startBeat: 2.5, duration: 0.5, velocity: 100 },
                { id: 'n-right', pitch: 62, startBeat: 4.5, duration: 0.5, velocity: 100 },
            ],
        },
    });
    flushAutomergeStorageWrites();
}

function expectAuthority(): void {
    flushAutomergeStorageWrites();
    const project = getCrdtDoc<Project>('root');
    if (!project) {
        throw new Error('Expected the project document');
    }
    if (!trackStore.value) {
        throw new Error('Expected the track store');
    }
    if (!takeLaneStore.value) {
        throw new Error('Expected the take lane store');
    }
    if (!midiStore.value) {
        throw new Error('Expected the midi store');
    }
    expect(project.tracks.tracks).toEqual(trackStore.value.tracks);
    expect(project.takeLanes.lanes).toEqual(takeLaneStore.value.lanes);
    expect(project.midi.notesByClipId).toEqual(midiStore.value.notesByClipId);
    expect(project.midi.ccByClipId).toEqual(midiStore.value.ccByClipId);
    expect(project.midi.pitchBendByClipId).toEqual(midiStore.value.pitchBendByClipId);
}

function resolvedFragments(): number[][] {
    return resolveClipsWithComping('track-1', clips()).map((clip) => [
        clip.startBeat,
        clip.endBeat,
        clip.sourceStartBeat,
    ]);
}

function fragmentMediaWindow(clipId: string): number[] {
    const fragment = resolveClipsWithComping('track-1', clips()).find((clip) => clip.id === clipId);
    if (!fragment) {
        throw new Error(`Expected a resolved fragment for clip ${clipId}`);
    }
    const midiOffset = fragment.midiOffsetBeats ?? 0;
    return [midiOffset, midiOffset + (fragment.endBeat - fragment.startBeat)];
}

describe('deleteTimeRange through a comped MIDI loop pass (#5212)', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('selected time range comp midi loop pass integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        sessionStorage.removeItem('sourdaw-undo-session');
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        setTimeOperationDependencies({
            savedRestorePlanValidators: { automation: () => false, midi: () => false, timelineMap: () => false },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        stopProjectionBridge();
        configureAutomergeStoragePort(null);
        sessionStorage.removeItem('sourdaw-undo-session');
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it('spanning deleteTimeRange [10,12) retains pass 2 notes, CCs, and pitch bends on both fragments', async () => {
        arrangeLoopCompMidi();

        await deleteTimeRange(10, 12, ['track-1']);

        expect(undoStore.value?.past).toHaveLength(1);
        const rightClip = clips().find((clip) => clip.id !== 'source');
        if (!rightClip) {
            throw new Error('Expected the minted right fragment');
        }
        expect(clips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['source', 8, 10],
            [rightClip.id, 12, 16],
        ]);
        expect(resolvedFragments()).toEqual([
            [8, 10, 0],
            [12, 16, 0],
        ]);
        expect(noteRows([notesOf('source')])).toEqual([
            [60, 0.5],
            [62, 8.5],
        ]);
        expect(ccRows([ccsOf('source')])).toEqual([[1, 64, 8.75]]);
        expect(pitchBendRows([pitchBendsOf('source')])).toEqual([[2048, 9.25]]);

        const rightWindow = fragmentMediaWindow(rightClip.id);
        expect(rightWindow).toEqual([8, 12]);
        expect(
            noteRows([notesOf(rightClip.id)]).filter(
                ([pitch, start]) => pitch === 62 && start >= rightWindow[0]! && start < rightWindow[1]!
            )
        ).toEqual([[62, 8.5]]);
        expect(
            ccRows([ccsOf(rightClip.id)]).filter(([, , beat]) => beat >= rightWindow[0]! && beat < rightWindow[1]!)
        ).toEqual([[1, 96, 8.75]]);
        expect(
            pitchBendRows([pitchBendsOf(rightClip.id)]).filter(
                ([, beat]) => beat >= rightWindow[0]! && beat < rightWindow[1]!
            )
        ).toEqual([[4096, 9.25]]);

        expectAuthority();
        const document = getCrdtDoc<Project>('root');
        if (!document) {
            throw new Error('Expected the project document');
        }
        expect(findAutomergeStorageRawProjectionLosses({ docId: 'root', document })).toEqual([]);
    });

    it('undo restores exact pre-delete state and redo re-distributes identically', async () => {
        arrangeLoopCompMidi();
        const originalNotes = structuredClone(notesOf('source'));
        const originalCcs = structuredClone(ccsOf('source'));
        const originalPitchBends = structuredClone(pitchBendsOf('source'));
        const originalCompRegions = structuredClone(takeLaneStore.value?.lanes[0]?.activeCompRegions ?? []);

        await deleteTimeRange(10, 12, ['track-1']);
        await undo();

        expect(clips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([['source', 8, 16]]);
        expect(notesOf('source')).toEqual(originalNotes);
        expect(ccsOf('source')).toEqual(originalCcs);
        expect(pitchBendsOf('source')).toEqual(originalPitchBends);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toEqual(originalCompRegions);
        expect(resolvedFragments()).toEqual([[8, 16, 0]]);
        expectAuthority();

        await redo();
        const rightClip = clips().find((clip) => clip.id !== 'source');
        if (!rightClip) {
            throw new Error('Expected the re-minted right fragment');
        }
        expect(clips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['source', 8, 10],
            [rightClip.id, 12, 16],
        ]);
        expect(noteRows([notesOf('source')])).toEqual([
            [60, 0.5],
            [62, 8.5],
        ]);
        expect(ccRows([ccsOf('source')])).toEqual([[1, 64, 8.75]]);
        expect(pitchBendRows([pitchBendsOf('source')])).toEqual([[2048, 9.25]]);
        expectAuthority();
    });

    it('tail-trim deleteTimeRange [12,20) retains pass 2 notes in [8,12) on the left fragment', async () => {
        arrangeLoopCompMidi();

        await deleteTimeRange(12, 20, ['track-1']);

        expect(clips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([['source', 8, 12]]);
        expect(resolvedFragments()).toEqual([[8, 12, 0]]);
        expect(
            noteRows([notesOf('source')]).filter(([pitch, start]) => pitch === 62 && start >= 8 && start < 12)
        ).toEqual([
            [62, 8.5],
            [62, 10.5],
        ]);
        expectAuthority();
    });

    it('uncomped MIDI clip spanning [10,12) distributes strictly by stored position', async () => {
        arrangeUncompedMidi();

        await deleteTimeRange(10, 12, ['track-1']);

        const rightClip = clips().find((clip) => clip.id !== 'source');
        if (!rightClip) {
            throw new Error('Expected the minted right fragment');
        }
        expect(clips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['source', 8, 10],
            [rightClip.id, 12, 16],
        ]);
        expect(noteRows([notesOf('source')])).toEqual([[60, 0.5]]);
        expect(noteRows([notesOf(rightClip.id)])).toEqual([[62, 0.5]]);
        expectAuthority();
    });
});
