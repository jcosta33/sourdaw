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
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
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
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getChordTrackHandlers,
    getMidiNoteTransformHandlers,
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { readBarStartBeat, tempoMapStore, timeSignatureMapStore } from '#/modules/Transport/stores';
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
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';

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
});
