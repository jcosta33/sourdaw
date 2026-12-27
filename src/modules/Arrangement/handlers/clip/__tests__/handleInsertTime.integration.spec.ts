import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import {
    getAutomationHandlers,
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore as undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    mutateCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { readBarStartBeat, readTempoAtBeat, tempoMapStore, timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    getTransportHandlers,
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import {
    arrangeMapsAroundTimeEdit,
    countUndoEntriesIn,
    expectedOriginalMaps,
    readMapsAroundTimeEdit,
} from '../../../__tests__/timeEditMapFixture';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { markerStore } from '../../../stores/markerStore';
import { persistDeviceParam } from '../../../stores/persistDeviceParam';
import { trackStore } from '../../../stores/trackStore';
import { toggleFolderCollapse } from '../../../useCases/folder/toggleFolderCollapse';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';
import { toggleVariationLanes } from '../../../useCases/toggleTrackState/toggleVariationLanes';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const AT_BEAT = 8;
const DURATION_BEATS = 4;

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

let stopProjectionBridge: () => void;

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

function arrangeMaterialAt(beat: number): void {
    trackStore.set({
        tracks: [
            TrackDummy.create({
                id: 'track-1',
                kind: 'midi',
                clips: [
                    ClipDummy.create({ id: 'clip', trackId: 'track-1', type: 'midi', startBeat: beat, endBeat: 16 }),
                ],
            }),
        ],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    markerStore.set({ markers: [{ id: 'marker', beat, name: 'Verse', color: '#ffffff' }], sections: [] });
    tempoMapStore.set({
        changes: [
            { id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'tempo', beat, tempo: 90, curve: 'instant' },
        ],
    });
    timeSignatureMapStore.set({
        changes: [
            { id: 'meter-start', beat: 0, numerator: 4, denominator: 4 },
            { id: 'meter', beat, numerator: 3, denominator: 4 },
        ],
    });
    flushAutomergeStorageWrites();
}

function beatOf(changes: readonly { id: string; beat: number }[] | undefined, id: string): number | undefined {
    return changes?.find((change) => change.id === id)?.beat;
}

describe('Insert Time moves each tempo and meter change with the material on its beat', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('insert time map integration');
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

    it.each([
        { name: 'a float step before the insert point', beat: AT_BEAT - 5e-7, expected: AT_BEAT - 5e-7 },
        { name: 'on the insert point', beat: AT_BEAT, expected: AT_BEAT + DURATION_BEATS },
        {
            name: 'a float step after the insert point',
            beat: AT_BEAT + 5e-7,
            expected: AT_BEAT + 5e-7 + DURATION_BEATS,
        },
    ])('keeps a change $name on the beat of its clip and marker', async ({ beat, expected }) => {
        arrangeMaterialAt(beat);

        await executeAppAction({ type: 'insertTime', payload: { atBeat: AT_BEAT, durationBeats: DURATION_BEATS } });

        const clipStart = trackStore.value?.tracks[0]?.clips.find((clip) => clip.id === 'clip')?.startBeat;
        expect(clipStart).toBe(expected);
        expect(beatOf(markerStore.value?.markers, 'marker')).toBe(expected);
        expect(beatOf(tempoMapStore.value?.changes, 'tempo')).toBe(expected);
        expect(beatOf(timeSignatureMapStore.value?.changes, 'meter')).toBe(expected);
    });

    it('keeps a clip that starts on a downbeat on that downbeat when the span is not a whole number of bars', async () => {
        const clipBeat = 8;
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'clip',
                            trackId: 'track-1',
                            type: 'midi',
                            startBeat: clipBeat,
                            endBeat: 16,
                        }),
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        timeSignatureMapStore.set({ changes: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }] });
        flushAutomergeStorageWrites();
        expect(readBarStartBeat({ bar: 3 })).toBe(clipBeat);

        await executeAppAction({ type: 'insertTime', payload: { atBeat: 4, durationBeats: 2 } });

        const clipStart = trackStore.value?.tracks[0]?.clips.find((clip) => clip.id === 'clip')?.startBeat;
        expect(clipStart).toBe(clipBeat + 2);
        expect(readBarStartBeat({ bar: 3 })).toBe(clipStart);
    });

    describe('the meter list, tempo map and automation points through undo, redo and a reload', () => {
        beforeEach(() => {
            hydrateProductionContracts();
            setTimeOperationDependencies({
                savedRestorePlanValidators: {
                    automation: isValidAutomationTimeStateRestorePlan,
                    midi: isValidMidiTimeStateRestorePlan,
                    timelineMap: isValidTimelineMapStateRestorePlan,
                },
                prepareAutomationTimeOperation,
                prepareAutomationTimeStateRestore,
                prepareMidiGlobalTimeTransaction,
                prepareMidiTimeStateRestore,
                prepareTimelineMapTimeOperation,
                prepareTimelineMapStateRestore,
            });
        });

        it.each([
            { name: 'Insert Time', action: { type: 'insertTime' as const, payload: { atBeat: 8, durationBeats: 4 } } },
            {
                // The copy goes in at the range end, so this inserts four beats at beat 8.
                name: 'Duplicate Time Range',
                action: { type: 'duplicateTimeRange' as const, payload: { startBeat: 4, endBeat: 8 } },
            },
        ])('$name restores the maps on undo, redo and a reload followed by undo', async ({ action }) => {
            arrangeMapsAroundTimeEdit();
            const original = expectedOriginalMaps();
            expect(readMapsAroundTimeEdit()).toEqual(original);

            await executeAppAction(action);
            const edited = readMapsAroundTimeEdit();
            expect(edited.meters).toEqual([original.meters[0], { ...original.meters[1], beat: 20 }]);
            expect(edited.tempo).toEqual([original.tempo[0], { ...original.tempo[1], beat: 20 }]);
            expect(edited.automationPoints).not.toEqual(original.automationPoints);

            await undo();
            expect(readMapsAroundTimeEdit()).toEqual(original);

            await redo();
            expect(readMapsAroundTimeEdit()).toEqual(edited);

            await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
            expect(readMapsAroundTimeEdit()).toEqual(edited);
            await undo();
            expect(readMapsAroundTimeEdit()).toEqual(original);
        });

        it('Insert Time splits a straddling audio clip and restores it across undo, redo and a reload', async () => {
            const straddler = ClipDummy.create({
                id: 'straddler',
                trackId: 'track-1',
                name: 'Vocal',
                type: 'audio',
                startBeat: 0,
                endBeat: 16,
                audioOffsetBeats: 0,
            });
            const afterClip = ClipDummy.create({
                id: 'after',
                trackId: 'track-2',
                name: 'Guitar',
                type: 'audio',
                startBeat: 8,
                endBeat: 12,
                audioOffsetBeats: 0,
            });
            trackStore.set({
                tracks: [
                    TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [straddler] }),
                    TrackDummy.create({ id: 'track-2', kind: 'audio', clips: [afterClip] }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            flushAutomergeStorageWrites();

            await executeAppAction({ type: 'insertTime', payload: { atBeat: 4, durationBeats: 4 } });

            const readClips = () => ({
                track1: trackStore.value?.tracks[0]?.clips ?? [],
                track2: trackStore.value?.tracks[1]?.clips ?? [],
            });

            const afterInsert = readClips();
            expect(afterInsert.track1).toHaveLength(2);
            const leftFragment = afterInsert.track1[0]!;
            const rightFragment = afterInsert.track1[1]!;
            expect(leftFragment.id).toBe('straddler');
            expect(leftFragment.name).toBe('Vocal (L)');
            expect(leftFragment.startBeat).toBe(0);
            expect(leftFragment.endBeat).toBe(4);
            expect(leftFragment.audioOffsetSeconds).toBe(0);

            expect(rightFragment.id).not.toBe('straddler');
            expect(rightFragment.name).toBe('Vocal (R)');
            expect(rightFragment.startBeat).toBe(8);
            expect(rightFragment.endBeat).toBe(20);
            expect(rightFragment.audioOffsetBeats).toBe(4);
            expect(rightFragment.audioOffsetSeconds).toBe(2);

            expect(afterInsert.track2).toHaveLength(1);
            expect(afterInsert.track2[0]?.startBeat).toBe(12);
            expect(afterInsert.track2[0]?.endBeat).toBe(16);

            await undo();
            const afterUndo = readClips();
            expect(afterUndo.track1.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
                ['straddler', 0, 16],
            ]);
            expect(afterUndo.track2.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([['after', 8, 12]]);

            await redo();
            const afterRedo = readClips();
            expect(afterRedo.track1.map((clip) => [clip.id, clip.name, clip.startBeat, clip.endBeat])).toEqual([
                ['straddler', 'Vocal (L)', 0, 4],
                [rightFragment.id, 'Vocal (R)', 8, 20],
            ]);
            expect(afterRedo.track2.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
                ['after', 12, 16],
            ]);

            await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
            const afterReload = readClips();
            expect(afterReload.track1.map((clip) => [clip.id, clip.name, clip.startBeat, clip.endBeat])).toEqual([
                ['straddler', 'Vocal (L)', 0, 4],
                [rightFragment.id, 'Vocal (R)', 8, 20],
            ]);

            await undo();
            const afterReloadUndo = readClips();
            expect(afterReloadUndo.track1.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
                ['straddler', 0, 16],
            ]);
            expect(afterReloadUndo.track2.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
                ['after', 8, 12],
            ]);
        });

        it('Duplicate Time Range repeats tempo and meter transitions inside [8, 16) at 16 and 20, shifts 32 to 40, and survives undo/redo/reload', async () => {
            const clipInside = ClipDummy.create({
                id: 'inside',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 8,
                endBeat: 16,
            });
            const clipAfter = ClipDummy.create({
                id: 'after',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 32,
                endBeat: 36,
            });
            trackStore.set({
                tracks: [TrackDummy.create({ id: 'track-1', kind: 'midi', clips: [clipInside, clipAfter] })],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            const initialTempo = [
                { id: 't-0', beat: 0, tempo: 120, curve: 'instant' as const },
                { id: 't-8', beat: 8, tempo: 90, curve: 'instant' as const },
                { id: 't-12', beat: 12, tempo: 140, curve: 'instant' as const },
                { id: 't-32', beat: 32, tempo: 110, curve: 'instant' as const },
            ];
            const initialMeters = [
                { id: 'm-0', beat: 0, numerator: 4, denominator: 4 },
                { id: 'm-8', beat: 8, numerator: 3, denominator: 4 },
                { id: 'm-12', beat: 12, numerator: 6, denominator: 8 },
                { id: 'm-32', beat: 32, numerator: 4, denominator: 4 },
            ];
            tempoMapStore.set({ changes: structuredClone(initialTempo) });
            timeSignatureMapStore.set({ changes: structuredClone(initialMeters) });
            flushAutomergeStorageWrites();

            await executeAppAction({ type: 'duplicateTimeRange', payload: { startBeat: 8, endBeat: 16 } });

            const afterTempos = structuredClone(tempoMapStore.value?.changes ?? []);
            expect(afterTempos.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual([
                [0, 120, 'instant'],
                [8, 90, 'instant'],
                [12, 140, 'instant'],
                [16, 90, 'instant'],
                [20, 140, 'instant'],
                [40, 110, 'instant'],
            ]);
            expect(afterTempos[5]?.id).toBe('t-32');
            expect(new Set(afterTempos.map(({ id }) => id)).size).toBe(6);

            const afterMeters = structuredClone(timeSignatureMapStore.value?.changes ?? []);
            expect(afterMeters.map(({ beat, numerator, denominator }) => [beat, numerator, denominator])).toEqual([
                [0, 4, 4],
                [8, 3, 4],
                [12, 6, 8],
                [16, 3, 4],
                [20, 6, 8],
                [40, 4, 4],
            ]);
            expect(afterMeters[5]?.id).toBe('m-32');
            expect(new Set(afterMeters.map(({ id }) => id)).size).toBe(6);

            await undo();
            expect(tempoMapStore.value?.changes).toEqual(initialTempo);
            expect(timeSignatureMapStore.value?.changes).toEqual(initialMeters);

            await redo();
            expect(tempoMapStore.value?.changes).toEqual(afterTempos);
            expect(timeSignatureMapStore.value?.changes).toEqual(afterMeters);

            await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
            expect(tempoMapStore.value?.changes).toEqual(afterTempos);
            expect(timeSignatureMapStore.value?.changes).toEqual(afterMeters);

            await undo();
            expect(tempoMapStore.value?.changes).toEqual(initialTempo);
            expect(timeSignatureMapStore.value?.changes).toEqual(initialMeters);
        });

        it('Duplicate Time Range handles off-grid tempo and meter transitions inside [startBeat, endBeat) and after endBeat', async () => {
            const clipInside = ClipDummy.create({
                id: 'inside',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 9,
                endBeat: 15,
            });
            const clipAfter = ClipDummy.create({
                id: 'after',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 20,
                endBeat: 24,
            });
            trackStore.set({
                tracks: [TrackDummy.create({ id: 'track-1', kind: 'midi', clips: [clipInside, clipAfter] })],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            const initialTempo = [
                { id: 't-0', beat: 0, tempo: 100, curve: 'linear' as const },
                { id: 't-12', beat: 12, tempo: 160, curve: 'instant' as const },
                { id: 't-20', beat: 20, tempo: 130, curve: 'instant' as const },
            ];
            const initialMeters = [
                { id: 'm-0', beat: 0, numerator: 4, denominator: 4 },
                { id: 'm-12', beat: 12, numerator: 3, denominator: 4 },
                { id: 'm-20', beat: 20, numerator: 4, denominator: 4 },
            ];
            tempoMapStore.set({ changes: structuredClone(initialTempo) });
            timeSignatureMapStore.set({ changes: structuredClone(initialMeters) });
            flushAutomergeStorageWrites();

            await executeAppAction({ type: 'duplicateTimeRange', payload: { startBeat: 9, endBeat: 15 } });

            const clips = trackStore.value?.tracks[0]?.clips ?? [];
            expect(clips.map((clip) => [clip.startBeat, clip.endBeat])).toEqual([
                [9, 15],
                [26, 30],
                [15, 21],
            ]);

            const afterTempos = structuredClone(tempoMapStore.value?.changes ?? []);
            expect(afterTempos.map(({ beat, tempo, curve }) => [beat, tempo, curve])).toEqual([
                [0, 100, 'linear'],
                [12, 160, 'instant'],
                [15, 145, 'linear'],
                [18, 160, 'instant'],
                [26, 130, 'instant'],
            ]);
            expect(readTempoAtBeat({ beat: 15 })).toBe(145);
            expect(readTempoAtBeat({ beat: 18 })).toBe(160);
            expect(readTempoAtBeat({ beat: 26 })).toBe(130);

            const afterMeters = structuredClone(timeSignatureMapStore.value?.changes ?? []);
            expect(afterMeters.map(({ beat, numerator, denominator }) => [beat, numerator, denominator])).toEqual([
                [0, 4, 4],
                [12, 3, 4],
                [15, 4, 4],
                [18, 3, 4],
                [26, 4, 4],
            ]);
            expect(new Set(afterTempos.map(({ id }) => id)).size).toBe(5);
            expect(new Set(afterMeters.map(({ id }) => id)).size).toBe(5);
            expect(readBarStartBeat({ bar: 4 })).toBe(12);
            expect(readBarStartBeat({ bar: 5 })).toBe(15);
            expect(readBarStartBeat({ bar: 6 })).toBe(21);
            expect(readBarStartBeat({ bar: 7 })).toBe(24);
            expect(readBarStartBeat({ bar: 8 })).toBe(30);

            await undo();
            expect(tempoMapStore.value?.changes).toEqual(initialTempo);
            expect(timeSignatureMapStore.value?.changes).toEqual(initialMeters);

            await redo();
            expect(tempoMapStore.value?.changes).toEqual(afterTempos);
            expect(timeSignatureMapStore.value?.changes).toEqual(afterMeters);

            await vi.waitFor(() => expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1));
            projectCrdtToStores({ resetProjections: true });
            hydrateProductionContracts();
            expect(tempoMapStore.value?.changes).toEqual(afterTempos);
            expect(timeSignatureMapStore.value?.changes).toEqual(afterMeters);

            await undo();
            expect(tempoMapStore.value?.changes).toEqual(initialTempo);
            expect(timeSignatureMapStore.value?.changes).toEqual(initialMeters);
        });

        it.each([
            {
                name: 'peer edits tempo@0 to 100',
                initialTempo: [{ id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const }],
                initialMeters: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }],
                applyPeerEdit: () => {
                    mutateCrdtDoc<{
                        tempoMap: NonNullable<typeof tempoMapStore.value>;
                        timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value>;
                    }>({
                        id: 'root',
                        changeFn: (project) => {
                            const firstTempo = project.tempoMap.changes[0];
                            if (!firstTempo) {
                                throw new Error('Expected initial tempo change');
                            }
                            firstTempo.tempo = 100;
                        },
                    });
                },
                expectedUndoneTempo: [{ id: 'tempo-start', beat: 0, tempo: 100, curve: 'instant' as const }],
                expectedUndoneMeters: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }],
                expectedRedoneTempo: [{ id: 'tempo-start', beat: 0, tempo: 100, curve: 'instant' as const }],
                expectedRedoneMeters: [
                    { id: 'meter-start', beat: 0, numerator: 4, denominator: 4 },
                    { beat: 6, numerator: 4, denominator: 4 },
                ],
            },
            {
                name: 'peer adds meter 6/8 at beat 64',
                initialTempo: [{ id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const }],
                initialMeters: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }],
                applyPeerEdit: () => {
                    mutateCrdtDoc<{
                        tempoMap: NonNullable<typeof tempoMapStore.value>;
                        timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value>;
                    }>({
                        id: 'root',
                        changeFn: (project) => {
                            project.timeSignatureMap.changes.push({
                                id: 'peer-meter-64',
                                beat: 64,
                                numerator: 6,
                                denominator: 8,
                            });
                        },
                    });
                },
                expectedUndoneTempo: [{ id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const }],
                expectedUndoneMeters: [
                    { id: 'meter-start', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'peer-meter-64', beat: 64, numerator: 6, denominator: 8 },
                ],
                expectedRedoneTempo: [{ id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const }],
                expectedRedoneMeters: [
                    { id: 'meter-start', beat: 0, numerator: 4, denominator: 4 },
                    { beat: 6, numerator: 4, denominator: 4 },
                    { id: 'peer-meter-64', beat: 64, numerator: 6, denominator: 8 },
                ],
            },
            {
                name: 'shifted tempo and meter coexist with disjoint peer edits on both maps',
                initialTempo: [
                    { id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const },
                    { id: 'tempo-shift', beat: 8, tempo: 140, curve: 'instant' as const },
                ],
                initialMeters: [
                    { id: 'meter-start', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'meter-shift', beat: 8, numerator: 3, denominator: 4 },
                ],
                applyPeerEdit: () => {
                    mutateCrdtDoc<{
                        tempoMap: NonNullable<typeof tempoMapStore.value>;
                        timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value>;
                    }>({
                        id: 'root',
                        changeFn: (project) => {
                            const firstTempo = project.tempoMap.changes[0];
                            if (!firstTempo) {
                                throw new Error('Expected initial tempo change');
                            }
                            firstTempo.tempo = 100;
                            project.timeSignatureMap.changes.push({
                                id: 'peer-meter-64',
                                beat: 64,
                                numerator: 6,
                                denominator: 8,
                            });
                        },
                    });
                },
                expectedUndoneTempo: [
                    { id: 'tempo-start', beat: 0, tempo: 100, curve: 'instant' as const },
                    { id: 'tempo-shift', beat: 8, tempo: 140, curve: 'instant' as const },
                ],
                expectedUndoneMeters: [
                    { id: 'meter-start', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'meter-shift', beat: 8, numerator: 3, denominator: 4 },
                    { id: 'peer-meter-64', beat: 64, numerator: 6, denominator: 8 },
                ],
                expectedRedoneTempo: [
                    { id: 'tempo-start', beat: 0, tempo: 100, curve: 'instant' as const },
                    { id: 'tempo-shift', beat: 10, tempo: 140, curve: 'instant' as const },
                ],
                expectedRedoneMeters: [
                    { id: 'meter-start', beat: 0, numerator: 4, denominator: 4 },
                    { beat: 6, numerator: 4, denominator: 4 },
                    { id: 'meter-shift', beat: 10, numerator: 3, denominator: 4 },
                    { id: 'peer-meter-64', beat: 64, numerator: 6, denominator: 8 },
                ],
            },
        ])(
            'Insert Time undo preserves disjoint peer timeline map edits when $name across undo, redo, and reload',
            async ({
                initialTempo,
                initialMeters,
                applyPeerEdit,
                expectedUndoneTempo,
                expectedUndoneMeters,
                expectedRedoneTempo,
                expectedRedoneMeters,
            }) => {
                trackStore.set({
                    tracks: [
                        TrackDummy.create({
                            id: 'track-1',
                            kind: 'midi',
                            clips: [
                                ClipDummy.create({
                                    id: 'clip',
                                    trackId: 'track-1',
                                    type: 'midi',
                                    startBeat: 8,
                                    endBeat: 16,
                                }),
                            ],
                        }),
                    ],
                    selectedTrackId: 'track-1',
                    ghostClips: [],
                });
                tempoMapStore.set({ changes: initialTempo });
                timeSignatureMapStore.set({ changes: initialMeters });
                flushAutomergeStorageWrites();

                await executeAppAction({ type: 'insertTime', payload: { atBeat: 4, durationBeats: 2 } });
                expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ startBeat: 10, endBeat: 18 });
                const carriedMeter = timeSignatureMapStore.value?.changes.find((change) => change.beat === 6);
                expect(carriedMeter).toMatchObject({ beat: 6, numerator: 4, denominator: 4 });

                applyPeerEdit();
                const redoneMetersWithId = expectedRedoneMeters.map((change) =>
                    'id' in change ? change : { ...change, id: carriedMeter!.id }
                );

                await expect(undo()).resolves.toEqual({ headConsumed: true });
                expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ startBeat: 8, endBeat: 16 });
                expect(tempoMapStore.value?.changes).toEqual(expectedUndoneTempo);
                expect(timeSignatureMapStore.value?.changes).toEqual(expectedUndoneMeters);

                await redo();
                expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ startBeat: 10, endBeat: 18 });
                expect(tempoMapStore.value?.changes).toEqual(expectedRedoneTempo);
                expect(timeSignatureMapStore.value?.changes).toEqual(redoneMetersWithId);

                await vi.waitFor(() =>
                    expect(countUndoEntriesIn(sessionStorage.getItem('sourdaw-undo-session'))).toBe(1)
                );
                projectCrdtToStores({ resetProjections: true });
                hydrateProductionContracts();
                await expect(undo()).resolves.toEqual({ headConsumed: true });
                expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ startBeat: 8, endBeat: 16 });
                expect(tempoMapStore.value?.changes).toEqual(expectedUndoneTempo);
                expect(timeSignatureMapStore.value?.changes).toEqual(expectedUndoneMeters);
            }
        );

        it.each([
            {
                name: 'peer edits carried meter',
                initialTempo: [{ id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const }],
                initialMeters: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }],
                applyConflict: () => {
                    mutateCrdtDoc<{ timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value> }>({
                        id: 'root',
                        changeFn: (project) => {
                            const carried = project.timeSignatureMap.changes.find((change) => change.beat === 6);
                            if (!carried) {
                                throw new Error('Expected carried meter at beat 6');
                            }
                            carried.numerator = 3;
                        },
                    });
                },
            },
            {
                name: 'peer deletes carried meter',
                initialTempo: [{ id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const }],
                initialMeters: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }],
                applyConflict: () => {
                    mutateCrdtDoc<{ timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value> }>({
                        id: 'root',
                        changeFn: (project) => {
                            const index = project.timeSignatureMap.changes.findIndex((change) => change.beat === 6);
                            if (index === -1) {
                                throw new Error('Expected carried meter at beat 6');
                            }
                            project.timeSignatureMap.changes.splice(index, 1);
                        },
                    });
                },
            },
            {
                name: 'peer edits governing meter predecessor before carried meter',
                initialTempo: [{ id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const }],
                initialMeters: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }],
                applyConflict: () => {
                    mutateCrdtDoc<{ timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value> }>({
                        id: 'root',
                        changeFn: (project) => {
                            const governing = project.timeSignatureMap.changes.find(
                                (change) => change.id === 'meter-start'
                            );
                            if (!governing) {
                                throw new Error('Expected meter-start at beat 0');
                            }
                            governing.numerator = 3;
                        },
                    });
                },
            },
            {
                name: 'peer inserts intervening meter before carried meter',
                initialTempo: [{ id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const }],
                initialMeters: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }],
                applyConflict: () => {
                    mutateCrdtDoc<{ timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value> }>({
                        id: 'root',
                        changeFn: (project) => {
                            project.timeSignatureMap.changes.splice(1, 0, {
                                id: 'peer-meter-2',
                                beat: 2,
                                numerator: 3,
                                denominator: 4,
                            });
                        },
                    });
                },
            },
            {
                name: 'peer edits shifted tempo change',
                initialTempo: [
                    { id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const },
                    { id: 'tempo-shift', beat: 8, tempo: 140, curve: 'instant' as const },
                ],
                initialMeters: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }],
                applyConflict: () => {
                    mutateCrdtDoc<{ tempoMap: NonNullable<typeof tempoMapStore.value> }>({
                        id: 'root',
                        changeFn: (project) => {
                            const shifted = project.tempoMap.changes.find((change) => change.id === 'tempo-shift');
                            if (!shifted) {
                                throw new Error('Expected tempo-shift');
                            }
                            shifted.tempo = 155;
                        },
                    });
                },
            },
            {
                name: 'peer edits shifted meter change',
                initialTempo: [{ id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const }],
                initialMeters: [
                    { id: 'meter-start', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'meter-shift', beat: 8, numerator: 3, denominator: 4 },
                ],
                applyConflict: () => {
                    mutateCrdtDoc<{ timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value> }>({
                        id: 'root',
                        changeFn: (project) => {
                            const shifted = project.timeSignatureMap.changes.find(
                                (change) => change.id === 'meter-shift'
                            );
                            if (!shifted) {
                                throw new Error('Expected meter-shift');
                            }
                            shifted.numerator = 5;
                        },
                    });
                },
            },
            {
                name: 'peer edits predecessor of a split linear ramp',
                initialTempo: [
                    { id: 'ramp-start', beat: 0, tempo: 100, curve: 'linear' as const },
                    { id: 'ramp-end', beat: 8, tempo: 140, curve: 'instant' as const },
                ],
                initialMeters: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }],
                applyConflict: () => {
                    mutateCrdtDoc<{ tempoMap: NonNullable<typeof tempoMapStore.value> }>({
                        id: 'root',
                        changeFn: (project) => {
                            const rampStart = project.tempoMap.changes.find((change) => change.id === 'ramp-start');
                            if (!rampStart) {
                                throw new Error('Expected ramp-start');
                            }
                            rampStart.tempo = 110;
                        },
                    });
                },
            },
            {
                name: 'peer inserts a tempo change inside a split linear ramp',
                initialTempo: [
                    { id: 'ramp-start', beat: 0, tempo: 100, curve: 'linear' as const },
                    { id: 'ramp-end', beat: 8, tempo: 140, curve: 'instant' as const },
                ],
                initialMeters: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }],
                applyConflict: () => {
                    mutateCrdtDoc<{ tempoMap: NonNullable<typeof tempoMapStore.value> }>({
                        id: 'root',
                        changeFn: (project) => {
                            project.tempoMap.changes.splice(1, 0, {
                                id: 'peer-mid-ramp',
                                beat: 2,
                                tempo: 115,
                                curve: 'instant',
                            });
                        },
                    });
                },
            },
        ])(
            'Insert Time undo refuses with state untouched when $name',
            async ({ initialTempo, initialMeters, applyConflict }) => {
                trackStore.set({
                    tracks: [
                        TrackDummy.create({
                            id: 'track-1',
                            kind: 'midi',
                            clips: [
                                ClipDummy.create({
                                    id: 'clip',
                                    trackId: 'track-1',
                                    type: 'midi',
                                    startBeat: 8,
                                    endBeat: 16,
                                }),
                            ],
                        }),
                    ],
                    selectedTrackId: 'track-1',
                    ghostClips: [],
                });
                tempoMapStore.set({ changes: initialTempo });
                timeSignatureMapStore.set({ changes: initialMeters });
                flushAutomergeStorageWrites();

                await executeAppAction({ type: 'insertTime', payload: { atBeat: 4, durationBeats: 2 } });
                applyConflict();

                const tempoBeforeUndo = structuredClone(tempoMapStore.value);
                const metersBeforeUndo = structuredClone(timeSignatureMapStore.value);
                const clipsBeforeUndo = structuredClone(trackStore.value?.tracks[0]?.clips);
                const historyBeforeUndo = undoStore.value;

                await expect(undo()).resolves.toEqual({ headConsumed: false });
                expect(trackStore.value?.tracks[0]?.clips).toEqual(clipsBeforeUndo);
                expect(tempoMapStore.value).toEqual(tempoBeforeUndo);
                expect(timeSignatureMapStore.value).toEqual(metersBeforeUndo);
                expect(undoStore.value).toBe(historyBeforeUndo);
            }
        );
    });

    describe('a point inside a bar keeps the clips after it on their beats', () => {
        function arrangeClipsInFourFour(): void {
            trackStore.set({
                tracks: [
                    TrackDummy.create({
                        id: 'track-1',
                        kind: 'midi',
                        clips: [
                            ClipDummy.create({
                                id: 'beat-three',
                                trackId: 'track-1',
                                type: 'midi',
                                startBeat: 6,
                                endBeat: 7,
                            }),
                            ClipDummy.create({
                                id: 'bar-three',
                                trackId: 'track-1',
                                type: 'midi',
                                startBeat: 8,
                                endBeat: 16,
                            }),
                        ],
                    }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            timeSignatureMapStore.set({ changes: [{ id: 'meter-start', beat: 0, numerator: 4, denominator: 4 }] });
            flushAutomergeStorageWrites();
            expect(readBarStartBeat({ bar: 3 })).toBe(8);
        }

        function clipStart(id: string): number | undefined {
            return trackStore.value?.tracks[0]?.clips.find((clip) => clip.id === id)?.startBeat;
        }

        function meterBeats(): number[] {
            return (timeSignatureMapStore.value?.changes ?? []).map(({ beat }) => beat);
        }

        it.each([
            {
                name: 'Insert Time',
                action: { type: 'insertTime' as const, payload: { atBeat: 5, durationBeats: 2 } },
            },
            {
                // The copy goes in at the range end, so this is the same insert of two beats at beat 5.
                name: 'Duplicate Time Range',
                action: { type: 'duplicateTimeRange' as const, payload: { startBeat: 3, endBeat: 5 } },
            },
        ])('$name restarts the bar grid at the end of the split bar', async ({ action }) => {
            arrangeClipsInFourFour();

            await executeAppAction(action);

            // Beat 3 of bar 2 is now beat 3 of the bar the carried meter opens on beat 6, and the
            // downbeat clip is on the downbeat of bar 3.
            expect(clipStart('beat-three')).toBe(8);
            expect(clipStart('bar-three')).toBe(10);
            expect(meterBeats()).toEqual([0, 6]);
            expect(readBarStartBeat({ bar: 3 })).toBe(10);
        });
    });

    describe('a view change after it is no edit for undo or redo to refuse', () => {
        const insertTime = {
            type: 'insertTime' as const,
            payload: { atBeat: AT_BEAT, durationBeats: DURATION_BEATS },
        };

        function readTrack(id: string) {
            return trackStore.value?.tracks.find((track) => track.id === id);
        }

        function clipStart(): number | undefined {
            return readTrack('track-1')?.clips[0]?.startBeat;
        }

        beforeEach(() => {
            trackStore.set({
                tracks: [
                    TrackDummy.create({ id: 'folder', kind: 'folder' }),
                    TrackDummy.create({
                        id: 'track-1',
                        kind: 'midi',
                        clips: [
                            ClipDummy.create({
                                id: 'clip',
                                trackId: 'track-1',
                                type: 'midi',
                                startBeat: AT_BEAT,
                                endBeat: 16,
                            }),
                        ],
                    }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
        });

        it.each([
            {
                name: 'showing and hiding variation lanes',
                toggle: () => toggleVariationLanes('track-1'),
                isOn: () => readTrack('track-1')?.showVariationLanes === true,
            },
            {
                name: 'collapsing and expanding a folder',
                toggle: () => toggleFolderCollapse('folder'),
                isOn: () => readTrack('folder')?.collapsed === true,
            },
        ])('keeps $name as last set through undo and redo', async ({ toggle, isOn }) => {
            await executeAppAction(insertTime);
            toggle();
            expect(isOn()).toBe(true);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(clipStart()).toBe(AT_BEAT);
            expect(isOn()).toBe(true);

            toggle();
            await redo();
            expect(clipStart()).toBe(AT_BEAT + DURATION_BEATS);
            expect(isOn()).toBe(false);
        });

        it('still refuses undo when the track itself changed as well', async () => {
            await executeAppAction(insertTime);
            toggleVariationLanes('track-1');
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => (track.id === 'track-1' ? { ...track, name: 'Renamed' } : track)),
            });

            await expect(undo()).resolves.toEqual({ headConsumed: false });
            expect(readTrack('track-1')?.name).toBe('Renamed');
            expect(clipStart()).toBe(AT_BEAT + DURATION_BEATS);
        });

        describe('beside the fields a save wrote on a hosted device', () => {
            const SAVED = { externalStateChunk: 'bmV3', externalPluginPortableId: 'clap:com.vendor.reverb' };

            function readDevice() {
                return readTrack('track-1')?.devices[0];
            }

            /** Insert Time, then the save's state capture and a view change, neither of which has an undo entry. */
            async function insertSaveAndShowLanes(): Promise<void> {
                await executeAppAction(insertTime);
                await executeAppAction(
                    {
                        type: 'setExternalPluginState',
                        payload: {
                            intent: 'capture',
                            deviceId: 'hosted',
                            stateChunk: SAVED.externalStateChunk,
                            expectedInstanceId: 'hosted-instance',
                            expectedStateChunk: 'b2xk',
                            portableId: SAVED.externalPluginPortableId,
                        },
                    },
                    { source: 'manual', skipMacroRecording: true }
                );
                toggleVariationLanes('track-1');
                expect(readDevice()).toMatchObject(SAVED);
                expect(readTrack('track-1')?.showVariationLanes).toBe(true);
            }

            beforeEach(() => {
                const state = trackStore.value!;
                const hosted = {
                    id: 'hosted',
                    name: 'Reverb',
                    type: 'external-plugin',
                    bypassed: false,
                    parameterValues: {},
                    externalPluginId: 'plugin-abc',
                    externalInstanceId: 'hosted-instance',
                    externalStateChunk: 'b2xk',
                };
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'track-1' ? { ...track, devices: [hosted] } : track
                    ),
                });
                flushAutomergeStorageWrites();
            });

            it('undoes and redoes, keeping what the save wrote and the lanes shown', async () => {
                await insertSaveAndShowLanes();

                await expect(undo()).resolves.toEqual({ headConsumed: true });
                expect(clipStart()).toBe(AT_BEAT);
                expect(readDevice()).toMatchObject(SAVED);
                expect(readTrack('track-1')?.showVariationLanes).toBe(true);

                await redo();
                expect(clipStart()).toBe(AT_BEAT + DURATION_BEATS);
                expect(readDevice()).toMatchObject(SAVED);
                expect(readTrack('track-1')?.showVariationLanes).toBe(true);
            });

            it('still refuses undo when a device parameter changed as well', async () => {
                await insertSaveAndShowLanes();
                persistDeviceParam('hosted', 'mix', 0.25);
                flushAutomergeStorageWrites();

                await expect(undo()).resolves.toEqual({ headConsumed: false });
                expect(readDevice()?.parameterValues).toEqual({ mix: 0.25 });
                expect(clipStart()).toBe(AT_BEAT + DURATION_BEATS);
            });
        });

        describe('markers and sections during concurrent disjoint edits', () => {
            it('preserves disjoint peer marker and section additions across Insert Time undo and redo', async () => {
                type MarkerDoc = {
                    markers: NonNullable<typeof markerStore.value>;
                };

                trackStore.set({
                    tracks: [
                        TrackDummy.create({
                            id: 'track-1',
                            kind: 'midi',
                            clips: [
                                ClipDummy.create({
                                    id: 'clip',
                                    trackId: 'track-1',
                                    type: 'midi',
                                    startBeat: AT_BEAT,
                                    endBeat: 16,
                                }),
                            ],
                        }),
                    ],
                    selectedTrackId: 'track-1',
                    ghostClips: [],
                });
                markerStore.set({
                    markers: [
                        { id: 'm-before', beat: 2, name: 'Before', color: '#111111' },
                        { id: 'm-after', beat: AT_BEAT, name: 'After', color: '#222222' },
                    ],
                    sections: [{ id: 'sec-span', startBeat: 0, endBeat: 12, name: 'Verse', color: '#333333' }],
                });
                flushAutomergeStorageWrites();

                const originalMarkers = structuredClone(markerStore.value!);

                await executeAppAction({
                    type: 'insertTime',
                    payload: { atBeat: AT_BEAT, durationBeats: DURATION_BEATS },
                });
                const insertedMarkers = structuredClone(markerStore.value!);
                expect(insertedMarkers.markers).toEqual([
                    { id: 'm-before', beat: 2, name: 'Before', color: '#111111' },
                    { id: 'm-after', beat: AT_BEAT + DURATION_BEATS, name: 'After', color: '#222222' },
                ]);
                expect(insertedMarkers.sections).toEqual([
                    { id: 'sec-span', startBeat: 0, endBeat: 12 + DURATION_BEATS, name: 'Verse', color: '#333333' },
                ]);

                const peerMarker = { id: 'peer-m', beat: 1, name: 'Peer', color: '#444444' };
                const peerSection = { id: 'peer-sec', startBeat: 20, endBeat: 24, name: 'Outro', color: '#555555' };
                mutateCrdtDoc<MarkerDoc>({
                    id: 'root',
                    changeFn: (project) => {
                        project.markers.markers.push(peerMarker);
                        project.markers.sections.push(peerSection);
                    },
                });
                flushAutomergeStorageWrites();

                await expect(undo()).resolves.toEqual({ headConsumed: true });
                expect(markerStore.value).toEqual({
                    markers: [...originalMarkers.markers, peerMarker],
                    sections: [...originalMarkers.sections, peerSection],
                });
                expect(getCrdtDoc<MarkerDoc>('root')?.markers).toEqual({
                    markers: [...originalMarkers.markers, peerMarker],
                    sections: [...originalMarkers.sections, peerSection],
                });
                expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ startBeat: AT_BEAT, endBeat: 16 });

                await redo();
                expect(markerStore.value).toEqual({
                    markers: [...insertedMarkers.markers, peerMarker],
                    sections: [...insertedMarkers.sections, peerSection],
                });
                expect(getCrdtDoc<MarkerDoc>('root')?.markers).toEqual({
                    markers: [...insertedMarkers.markers, peerMarker],
                    sections: [...insertedMarkers.sections, peerSection],
                });
                expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({
                    startBeat: AT_BEAT + DURATION_BEATS,
                    endBeat: 16 + DURATION_BEATS,
                });
            });

            it.each([
                {
                    name: 'peer edits a shifted marker',
                    applyConflict: () => {
                        mutateCrdtDoc<{ markers: NonNullable<typeof markerStore.value> }>({
                            id: 'root',
                            changeFn: (project) => {
                                const shifted = project.markers.markers.find((m) => m.id === 'm-after');
                                if (!shifted) {
                                    throw new Error('Expected shifted marker m-after');
                                }
                                shifted.name = 'Renamed';
                            },
                        });
                    },
                },
                {
                    name: 'peer edits a stretched section',
                    applyConflict: () => {
                        mutateCrdtDoc<{ markers: NonNullable<typeof markerStore.value> }>({
                            id: 'root',
                            changeFn: (project) => {
                                const sec = project.markers.sections.find((s) => s.id === 'sec-span');
                                if (!sec) {
                                    throw new Error('Expected stretched section sec-span');
                                }
                                sec.name = 'Renamed Section';
                            },
                        });
                    },
                },
            ])('refuses Insert Time undo atomically when $name', async ({ applyConflict }) => {
                trackStore.set({
                    tracks: [
                        TrackDummy.create({
                            id: 'track-1',
                            kind: 'midi',
                            clips: [
                                ClipDummy.create({
                                    id: 'clip',
                                    trackId: 'track-1',
                                    type: 'midi',
                                    startBeat: AT_BEAT,
                                    endBeat: 16,
                                }),
                            ],
                        }),
                    ],
                    selectedTrackId: 'track-1',
                    ghostClips: [],
                });
                markerStore.set({
                    markers: [
                        { id: 'm-before', beat: 2, name: 'Before', color: '#111111' },
                        { id: 'm-after', beat: AT_BEAT, name: 'After', color: '#222222' },
                    ],
                    sections: [{ id: 'sec-span', startBeat: 0, endBeat: 12, name: 'Verse', color: '#333333' }],
                });
                flushAutomergeStorageWrites();

                await executeAppAction({
                    type: 'insertTime',
                    payload: { atBeat: AT_BEAT, durationBeats: DURATION_BEATS },
                });
                applyConflict();
                flushAutomergeStorageWrites();

                const markersBefore = structuredClone(markerStore.value);
                const clipsBefore = structuredClone(trackStore.value?.tracks[0]?.clips);
                const historyBefore = undoStore.value;

                await expect(undo()).resolves.toEqual({ headConsumed: false });
                expect(markerStore.value).toEqual(markersBefore);
                expect(trackStore.value?.tracks[0]?.clips).toEqual(clipsBefore);
                expect(undoStore.value).toBe(historyBefore);
            });
        });
    });
});
