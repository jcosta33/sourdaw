import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import * as automergeStorage from '#/infra/store/storage/createAutomergeStorage';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import {
    getAutomationHandlers,
    getAutomationLanes,
    restoreAutomationLanes,
    restoreAutomationSnapshot,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    resetActionReplayAuthority,
    registerProductionCommandHandlers,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    replaceCrdtDocInLineage,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    addMidiNote,
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { loopPhaseControllers, loopPhaseNotes, scoreMidiClips } from '../../../__tests__/midiClipScore';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTake, createTakeLane } from '../../../models/TakeLane';
import { __resetGainEnvelopesForTest, getEnvelope } from '../../../stores/gainEnvelopeStore';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { addGainEnvelopePoint } from '../../clipGainEnvelope/addGainEnvelopePoint';
import { getArrangementHandlers } from '../../getArrangementHandlers';
import { splitClipWithUndo } from '../splitClipWithUndo';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

type NotificationEvents = { 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload };
const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};
const EMPTY_MIDI = { probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };

function hydrateProductionContracts(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers([
        getArrangementHandlers(),
        getAudioRenderingHandlers(),
        getAutomationHandlers(),
        getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
        getMidiNoteTransformHandlers(),
        getChordTrackHandlers(),
        getMidiGrooveHandlers(),
        getProjectHandlers(),
        getTransportHandlers(),
        getYeastHandlers(),
    ]);
}

function reopenSavedProject(): void {
    flushAutomergeStorageWrites();
    const doc = getCrdtDoc('root');
    if (!doc) {
        throw new Error('Expected a project document to save');
    }
    const loaded = Automerge.load(Automerge.save(doc));
    expect(loaded).toEqual(doc);
    replaceCrdtDocInLineage({ id: 'root', doc: loaded });
    projectCrdtToStores({ resetProjections: true });
    hydrateProductionContracts();
}

type SeedVariant = { label: string; loopLength: number | undefined; cutBeat: number };

/**
 * The phrase seeds: a stored loop of 4, and a loop-enabled clip with no
 * stored length, which loops its own duration and whose left fragment the
 * split writes that length onto.
 */
const SEED_VARIANTS: SeedVariant[] = [
    { label: 'a stored loop length', loopLength: 4, cutBeat: 5 },
    { label: 'no stored loop length', loopLength: undefined, cutBeat: 6 },
];

function storedLoopLength(loopLength: number | undefined): { loopLength?: number } {
    if (loopLength === undefined) {
        return {};
    }
    return { loopLength };
}

/** A looping phrase over [0,16), its loop anchored at beat 0. */
function seedLoopingPhrase(loopLength: number | undefined): void {
    const clip = ClipDummy.create({
        id: 'source',
        trackId: 'keys',
        name: 'Phrase',
        type: 'midi',
        startBeat: 0,
        endBeat: 16,
        midiOffsetBeats: 0,
        loopEnabled: true,
        ...storedLoopLength(loopLength),
        loopOriginBeat: 0,
    });
    trackStore.set({
        tracks: [TrackDummy.create({ id: 'keys', kind: 'midi', clips: [clip] })],
        selectedTrackId: 'keys',
        ghostClips: [],
    });
    midiStore.set({
        ...EMPTY_MIDI,
        notesByClipId: { source: loopPhaseNotes() },
        ccByClipId: { source: loopPhaseControllers() },
    });
    flushAutomergeStorageWrites();
}

function projectSnapshot() {
    return structuredClone({
        clips: trackStore.value!.tracks[0]!.clips,
        notes: midiStore.value!.notesByClipId,
        controllers: midiStore.value!.ccByClipId,
    });
}

function savedUndo(): { past: unknown[]; future: unknown[] } {
    const raw = sessionStorage.getItem('sourdaw-undo-session');
    if (!raw) {
        return { past: [], future: [] };
    }
    return JSON.parse(raw);
}

function expectDocumentParity(): void {
    flushAutomergeStorageWrites();
    const doc = getCrdtDoc<{
        tracks: unknown;
        midi: { notesByClipId: unknown; ccByClipId: unknown };
    }>('root');
    expect(doc?.tracks).toEqual({ tracks: trackStore.value!.tracks });
    expect(doc?.midi.notesByClipId).toEqual(midiStore.value!.notesByClipId);
    expect(doc?.midi.ccByClipId).toEqual(midiStore.value!.ccByClipId);
}

describe.each(SEED_VARIANTS)(
    'splitting a looping MIDI clip with $label through typed Undo',
    ({ loopLength, cutBeat }) => {
        beforeEach(() => {
            Container.clear();
            configureAutomergeStoragePort(null);
            resetCrdtProjectAuthority('looping MIDI split undo');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            registerProjectSlotProjections();
            sessionStorage.removeItem('sourdaw-undo-session');
            hydrateProductionContracts();
            setNotificationEventBus(createEventBus<NotificationEvents>());
            clearUndoHistory();
            resetActionReplayAuthority();
            setActionHistoryMetadataPort(noActionHistoryMetadataPort);
            macroStore.set({ macros: [], recording: false, currentRecording: [] });
            takeLaneStore.set({ lanes: [] });
            midiStore.set(EMPTY_MIDI);
            tempoMapStore.set({ changes: [] });
            transportStore.set({ ...defaultTransportState, tempo: 120 });
        });

        afterEach(() => {
            clearUndoHistory();
            resetActionReplayAuthority();
            clearHandlerRegistry();
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
            takeLaneStore.set({ lanes: [] });
            midiStore.set(EMPTY_MIDI);
            tempoMapStore.set({ changes: [] });
            transportStore.set(structuredClone(defaultTransportState));
            configureAutomergeStoragePort(null);
            removeCrdtDoc('root');
            Container.clear();
        });

        it('keeps every beat on an off-grid split, and undo and redo restore each side exactly after saving', async () => {
            seedLoopingPhrase(loopLength);
            const before = projectSnapshot();
            const beforeRaw = structuredClone(getCrdtDoc('root'));
            const played = scoreMidiClips(before.clips, 0, 16);

            await executeAppAction(
                { type: 'splitClip', payload: { clipId: 'source', beat: cutBeat, rightClipId: 'right' } },
                { source: 'manual' }
            );
            await vi.waitFor(() => expect(savedUndo().past).toHaveLength(1));
            const after = projectSnapshot();
            expect(after.clips.map((clip) => clip.id)).toEqual(['source', 'right']);
            expect(scoreMidiClips(after.clips, 0, 16)).toEqual(played);
            expectDocumentParity();
            const afterRaw = structuredClone(getCrdtDoc('root'));

            for (let cycle = 0; cycle < 2; cycle++) {
                reopenSavedProject();
                expect((await undo()).headConsumed).toBe(true);
                expect(projectSnapshot()).toEqual(before);
                expect(getCrdtDoc('root')).toEqual(beforeRaw);
                expectDocumentParity();
                await vi.waitFor(() => expect(savedUndo().future).toHaveLength(1));
                reopenSavedProject();
                await redo();
                expect(projectSnapshot()).toEqual(after);
                expect(getCrdtDoc('root')).toEqual(afterRaw);
                expect(scoreMidiClips(projectSnapshot().clips, 0, 16)).toEqual(played);
                expectDocumentParity();
                await vi.waitFor(() => expect(savedUndo().past).toHaveLength(1));
            }
        });

        it('restores each side exactly through the timeline split gesture and persisted CRDT reload', async () => {
            seedLoopingPhrase(loopLength);
            const before = projectSnapshot();
            const beforeRaw = structuredClone(getCrdtDoc('root'));
            const played = scoreMidiClips(before.clips, 0, 16);

            splitClipWithUndo('source', cutBeat);
            await vi.waitFor(() => expect(undoStore.value?.past).toHaveLength(1));
            await vi.waitFor(() => expect(savedUndo().past).toHaveLength(1));
            const after = projectSnapshot();
            expect(after.clips).toHaveLength(2);
            expect(scoreMidiClips(after.clips, 0, 16)).toEqual(played);
            expectDocumentParity();
            const afterRaw = structuredClone(getCrdtDoc('root'));

            for (let cycle = 0; cycle < 2; cycle++) {
                reopenSavedProject();
                expect(undoStore.value?.past).toHaveLength(1);
                expect((await undo()).headConsumed).toBe(true);
                expect(projectSnapshot()).toEqual(before);
                expect(getCrdtDoc('root')).toEqual(beforeRaw);
                expectDocumentParity();
                await vi.waitFor(() => expect(savedUndo().future).toHaveLength(1));
                reopenSavedProject();
                await redo();
                expect(projectSnapshot()).toEqual(after);
                expect(getCrdtDoc('root')).toEqual(afterRaw);
                expect(scoreMidiClips(projectSnapshot().clips, 0, 16)).toEqual(played);
                expectDocumentParity();
                await vi.waitFor(() => expect(savedUndo().past).toHaveLength(1));
            }
        });
    }
);

describe('concurrent back-to-back MIDI splitClipWithUndo calls', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('concurrent MIDI split undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        sessionStorage.removeItem('sourdaw-undo-session');
        hydrateProductionContracts();
        const bus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = bus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(bus);
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(EMPTY_MIDI);
        tempoMapStore.set({ changes: [] });
        transportStore.set({ ...defaultTransportState, tempo: 120 });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        __resetGainEnvelopesForTest();
        restoreAutomationSnapshot({ lanes: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(EMPTY_MIDI);
        tempoMapStore.set({ changes: [] });
        transportStore.set(structuredClone(defaultTransportState));
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Container.clear();
    });

    it('conflicts the stale second split and preserves clean undo of the first [0, 8] -> [0, 4] + [4, 8] MIDI split', async () => {
        const clip = ClipDummy.create({
            id: 'midi-concurrent',
            trackId: 'keys',
            name: 'Lead',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            midiOffsetBeats: 0,
        });
        const originalNotes = [
            { id: 'n1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
            { id: 'n2', pitch: 64, startBeat: 5, duration: 1, velocity: 90 },
        ];
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'keys', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'keys',
            ghostClips: [],
        });
        midiStore.set({
            ...EMPTY_MIDI,
            notesByClipId: { 'midi-concurrent': originalNotes },
        });
        flushAutomergeStorageWrites();
        const before = projectSnapshot();

        splitClipWithUndo('midi-concurrent', 4);
        splitClipWithUndo('midi-concurrent', 2);

        await vi.waitFor(() => {
            expect(undoStore.value?.past).toHaveLength(1);
            expect(notifications).toHaveLength(1);
        });

        expect(notifications[0]?.level).toBe('warning');
        expect(trackStore.value?.tracks[0]?.clips.map((c) => [c.startBeat, c.endBeat])).toEqual([
            [0, 4],
            [4, 8],
        ]);
        expectDocumentParity();

        expect(await undo()).toEqual({ headConsumed: true });
        expect(projectSnapshot()).toEqual(before);
        expectDocumentParity();
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('conflicts a pending splitClip when a concurrent MIDI note addition lands across waitForAutomergeSnapshotTransaction', async () => {
        const clip = ClipDummy.create({
            id: 'midi-concurrent',
            trackId: 'keys',
            name: 'Lead',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            midiOffsetBeats: 0,
        });
        const originalNotes = [
            { id: 'n1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
            { id: 'n2', pitch: 64, startBeat: 5, duration: 1, velocity: 90 },
        ];
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'keys', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'keys',
            ghostClips: [],
        });
        midiStore.set({
            ...EMPTY_MIDI,
            notesByClipId: { 'midi-concurrent': originalNotes },
        });
        flushAutomergeStorageWrites();

        const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
        const waitSpy = vi
            .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
            .mockImplementationOnce((transaction) => {
                addMidiNote('midi-concurrent', 67, 5, 1, 95);
                return originalWait(transaction);
            });

        splitClipWithUndo('midi-concurrent', 4);

        await vi.waitFor(() => {
            expect(notifications).toHaveLength(1);
        });
        expect(waitSpy).toHaveBeenCalledTimes(1);
        expect(notifications[0]?.level).toBe('warning');
        expect(trackStore.value?.tracks[0]?.clips).toEqual([clip]);
        expect(midiStore.value?.notesByClipId['midi-concurrent']?.map((note) => note.pitch)).toEqual([60, 64, 67]);
        expect(undoStore.value?.past).toEqual([]);
        expect(savedUndo().past).toEqual([]);
    });

    it.each(['clipSatellites', 'clipAutomationLanes'] as const)(
        'conflicts a pending splitClip when a concurrent %s write lands across waitForAutomergeSnapshotTransaction',
        async (owner) => {
            const clip = ClipDummy.create({
                id: 'midi-concurrent',
                trackId: 'keys',
                name: 'Lead',
                type: 'midi',
                startBeat: 0,
                endBeat: 8,
                midiOffsetBeats: 0,
            });
            trackStore.set({
                tracks: [TrackDummy.create({ id: 'keys', kind: 'midi', clips: [clip] })],
                selectedTrackId: 'keys',
                ghostClips: [],
            });
            flushAutomergeStorageWrites();

            const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
            vi.spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction').mockImplementationOnce((transaction) => {
                if (owner === 'clipSatellites') {
                    addGainEnvelopePoint('midi-concurrent', 2, -3);
                } else {
                    restoreAutomationLanes([
                        {
                            id: 'lane-concurrent',
                            trackId: 'keys',
                            clipId: 'midi-concurrent',
                            parameterId: 'gain',
                            parameterName: 'Gain',
                            points: [{ beat: 2, value: 0.5, curve: 'linear', tension: 0 }],
                            objects: [],
                            visible: true,
                            enabled: true,
                            collapsed: false,
                            minValue: 0,
                            maxValue: 1,
                        },
                    ]);
                }
                return originalWait(transaction);
            });

            splitClipWithUndo('midi-concurrent', 4);

            await vi.waitFor(() => {
                expect(notifications).toHaveLength(1);
            });
            expect(notifications[0]?.level).toBe('warning');
            expect(trackStore.value?.tracks[0]?.clips).toEqual([clip]);
            expect(getEnvelope('midi-concurrent')?.points ?? []).toHaveLength(owner === 'clipSatellites' ? 2 : 0);
            expect(getAutomationLanes().filter((lane) => lane.clipId === 'midi-concurrent')).toHaveLength(
                owner === 'clipAutomationLanes' ? 1 : 0
            );
            expect(undoStore.value?.past).toEqual([]);
            expect(savedUndo().past).toEqual([]);
        }
    );

    it.each(['existing-take-mutated', 'late-take-added-to-empty-store'] as const)(
        'conflicts a pending MIDI splitClip when %s lands across waitForAutomergeSnapshotTransaction',
        async (mode) => {
            const clip = ClipDummy.create({
                id: 'midi-concurrent',
                trackId: 'keys',
                name: 'Lead',
                type: 'midi',
                startBeat: 0,
                endBeat: 8,
                midiOffsetBeats: 0,
            });
            trackStore.set({
                tracks: [TrackDummy.create({ id: 'keys', kind: 'midi', clips: [clip] })],
                selectedTrackId: 'keys',
                ghostClips: [],
            });
            if (mode === 'existing-take-mutated') {
                const initialTake = createTake('midi-concurrent', 'Initial take', 0, 8);
                takeLaneStore.set({
                    lanes: [
                        {
                            ...createTakeLane('keys'),
                            takes: [initialTake],
                            activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: initialTake.id }],
                        },
                    ],
                });
            }
            flushAutomergeStorageWrites();

            const lateTake = createTake('midi-concurrent', 'Concurrent take', 2, 6);
            const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
            vi.spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction').mockImplementationOnce((transaction) => {
                if (mode === 'existing-take-mutated') {
                    const existingLane = takeLaneStore.value!.lanes[0]!;
                    takeLaneStore.set({
                        lanes: [{ ...existingLane, takes: [...existingLane.takes, lateTake] }],
                    });
                } else {
                    takeLaneStore.set({
                        lanes: [
                            {
                                ...createTakeLane('keys'),
                                takes: [lateTake],
                                activeCompRegions: [{ startBeat: 2, endBeat: 6, takeId: lateTake.id }],
                            },
                        ],
                    });
                }
                return originalWait(transaction);
            });

            splitClipWithUndo('midi-concurrent', 4);

            await vi.waitFor(() => {
                expect(notifications).toHaveLength(1);
            });
            expect(notifications[0]?.level).toBe('warning');
            expect(trackStore.value?.tracks[0]?.clips).toEqual([clip]);
            expect(takeLaneStore.value?.lanes[0]?.takes.map((take) => take.id)).toContain(lateTake.id);
            expect(undoStore.value?.past).toEqual([]);
            expect(savedUndo().past).toEqual([]);
        }
    );
});
