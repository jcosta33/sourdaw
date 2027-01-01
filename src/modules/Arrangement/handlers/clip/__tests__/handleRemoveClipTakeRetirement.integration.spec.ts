import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTake, createTakeLane, type Take, type TakeLane } from '../../../models/TakeLane';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

// `undo()` reports a refused inverse through `notifyUser`; the desktop
// notification bus does not exist in this environment.
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

function laneForClip(clipId: string): { lane: TakeLane; take: Take } {
    const take = createTake(clipId, 'Recorded take', 0, 4);
    const lane: TakeLane = {
        ...createTakeLane('track-1'),
        takes: [take],
        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: take.id }],
    };
    return { lane, take };
}

async function removeClipThroughHandler(clipId: string): Promise<void> {
    await executeAppAction({ type: 'removeClip', payload: { clipId } }, { source: 'prompt' });
}

describe('removeClip take retirement (ripple route)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('remove clip take retirement integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        const clip = ClipDummy.create({ id: 'clip-1', startBeat: 0, endBeat: 4 });
        const track = TrackDummy.create({ id: 'track-1', clips: [clip] });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('retires the removed clip take on the ripple delete route', async () => {
        const { lane } = laneForClip('clip-1');
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();

        await removeClipThroughHandler('clip-1');

        expect(trackStore.value?.tracks[0]?.clips).toHaveLength(0);
        expect(takeLaneStore.value?.lanes).toEqual([]);
    });

    it('restores the clip and its retired take when the ripple delete is undone', async () => {
        const { lane, take } = laneForClip('clip-1');
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();

        await removeClipThroughHandler('clip-1');
        await undo();

        expect(trackStore.value?.tracks[0]?.clips.map((clip) => clip.id)).toEqual(['clip-1']);
        const restoredLane = takeLaneStore.value?.lanes[0];
        expect(restoredLane?.id).toBe(lane.id);
        expect(restoredLane?.takes.map((candidate) => candidate.id)).toEqual([take.id]);
        expect(restoredLane?.activeCompRegions).toEqual([{ startBeat: 0, endBeat: 4, takeId: take.id }]);
    });

    it('re-retires the take when the ripple delete is redone', async () => {
        const { lane } = laneForClip('clip-1');
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();

        await removeClipThroughHandler('clip-1');
        await undo();
        await redo();

        expect(trackStore.value?.tracks[0]?.clips).toHaveLength(0);
        expect(takeLaneStore.value?.lanes).toEqual([]);
    });

    it('ripple deletes and restores a physical loop neighbor without moving its source phase or comp mask', async () => {
        const removed = ClipDummy.create({ id: 'clip-1', trackId: 'track-1', startBeat: 4, endBeat: 8 });
        const neighbor = ClipDummy.create({
            id: 'neighbor',
            trackId: 'track-1',
            startBeat: 12,
            endBeat: 20,
            audioOffsetBeats: 99,
            audioOffsetSeconds: -0.25,
            audioUnwrappedOffsetSeconds: 3.5,
            audioLoopStartSeconds: 1.5,
            audioLoopPassEntrySeconds: 4.5,
            audioLoopPassOriginBeat: 10,
            loopOriginBeat: 8,
            loopEnabled: true,
            loopLength: 4,
            stretchMode: 'timestretch',
            stretchRatio: 2,
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [removed, neighbor] })],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        const take = createTake('neighbor', 'Surviving take', 12, 16);
        const compMask = [{ startBeat: 12, endBeat: 14, takeId: take.id }];
        takeLaneStore.set({
            lanes: [{ ...createTakeLane('track-1'), takes: [take], activeCompRegions: compMask }],
        });
        flushAutomergeStorageWrites();

        const rawNeighbor = () =>
            getCrdtDoc<{ tracks?: NonNullable<(typeof trackStore)['value']> }>('root')?.tracks?.tracks[0]?.clips.find(
                (clip) => clip.id === 'neighbor'
            );
        const projectedNeighbor = () => trackStore.value?.tracks[0]?.clips.find((clip) => clip.id === 'neighbor');
        const expectPhase = (startBeat: number, passOriginBeat: number) => {
            for (const clip of [rawNeighbor(), projectedNeighbor()]) {
                expect(clip).toMatchObject({
                    startBeat,
                    endBeat: startBeat + 8,
                    audioOffsetSeconds: -0.25,
                    audioUnwrappedOffsetSeconds: 3.5,
                    audioLoopStartSeconds: 1.5,
                    audioLoopPassEntrySeconds: 4.5,
                    audioLoopPassOriginBeat: passOriginBeat,
                    loopOriginBeat: startBeat - 4,
                });
            }
            expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toEqual(compMask);
            const clip = projectedNeighbor()!;
            const secondsAtBeat = (beat: number) => (beat <= 12 ? beat / 2 : 6 + beat - 12);
            const windows = [startBeat, startBeat + 4].flatMap((iterationStartBeat) =>
                projectAudioLoopPassSegments({
                    clip,
                    loopLengthBeats: 4,
                    iterationStartBeat,
                    iterationEndBeat: iterationStartBeat + 4,
                    stretchRatio: 2,
                    tempoAtClipStart: startBeat < 12 ? 120 : 60,
                    secondsAtBeat,
                }).map((part) => [iterationStartBeat + part.startOffsetBeats, part.sourceStartSeconds])
            );
            expect(windows).toEqual([
                [startBeat, -0.25],
                [startBeat + 2, 4.5],
                [startBeat + 4, 1.5],
                [startBeat + 6, 4.5],
            ]);
        };

        await executeAppAction(
            { type: 'removeClip', payload: { clipId: 'clip-1', ripple: true } },
            { source: 'prompt' }
        );
        expectPhase(8, 6);
        await undo();
        expectPhase(12, 10);
        await redo();
        expectPhase(8, 6);
    });

    it('retires only the deleted clip take and keeps an unrelated lane take', async () => {
        const { lane } = laneForClip('clip-1');
        const keptTake = createTake('clip-2', 'Survivor', 0, 4);
        const keptLane: TakeLane = { ...createTakeLane('track-1'), takes: [keptTake] };
        takeLaneStore.set({ lanes: [lane, keptLane] });
        flushAutomergeStorageWrites();

        await removeClipThroughHandler('clip-1');

        const lanes = takeLaneStore.value?.lanes;
        expect(lanes).toHaveLength(1);
        expect(lanes?.[0]?.takes.map((candidate) => candidate.id)).toEqual([keptTake.id]);
    });

    it('keeps a take projected into the lane after the removal when the removal is undone', async () => {
        const retiredTake = createTake('clip-1', 'Retired', 0, 4);
        const survivorTake = createTake('clip-2', 'Survivor', 4, 8);
        const lane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [retiredTake, survivorTake],
            activeCompRegions: [],
        };
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();

        await removeClipThroughHandler('clip-1');

        // A collaborator's take-add projects in while the removal's capture is
        // absent; there is no local undo entry for it.
        const projectedTake = createTake('clip-2', 'Projected', 8, 12);
        const afterRemoval = takeLaneStore.value;
        if (!afterRemoval) {
            throw new Error('expected the take-lane store to hold the post-removal lane');
        }
        takeLaneStore.set({
            lanes: afterRemoval.lanes.map((candidate) =>
                candidate.id === lane.id ? { ...candidate, takes: [...candidate.takes, projectedTake] } : candidate
            ),
        });
        flushAutomergeStorageWrites();

        await undo();

        const restoredLane = takeLaneStore.value?.lanes[0];
        expect(restoredLane?.takes.map((candidate) => candidate.id)).toEqual([
            retiredTake.id,
            survivorTake.id,
            projectedTake.id,
        ]);
    });

    it('puts back a retired comp region when a projection already put its take back', async () => {
        const { lane, take } = laneForClip('clip-1');
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();

        await removeClipThroughHandler('clip-1');
        expect(takeLaneStore.value?.lanes).toEqual([]);

        // A projection puts the retired take back while the removal's capture is absent,
        // and leaves the region the removal deleted deleted.
        takeLaneStore.set({ lanes: [{ ...createTakeLane('track-1'), takes: [take], activeCompRegions: [] }] });
        flushAutomergeStorageWrites();

        await undo();

        const restoredLane = takeLaneStore.value?.lanes[0];
        expect(restoredLane?.takes.map((candidate) => candidate.id)).toEqual([take.id]);
        // The removal deleted the region that comped this take, so the undo has to put it
        // back: a missing region leaves the resolver playing the source clip's material
        // over the span instead of the take.
        expect(restoredLane?.activeCompRegions).toEqual([{ startBeat: 0, endBeat: 4, takeId: take.id }]);
    });

    it('keeps a comp region authored after the removal when it overlaps a restored region', async () => {
        const retiredTake = createTake('clip-1', 'Retired', 0, 4);
        const survivorTake = createTake('clip-2', 'Survivor', 0, 8);
        const lane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [retiredTake, survivorTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: retiredTake.id }],
        };
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();

        await removeClipThroughHandler('clip-1');

        // After the removal, a comp region is authored for the surviving take over a
        // span that overlaps the retired one the undo is about to put back.
        const liveRegion = { startBeat: 2, endBeat: 6, takeId: survivorTake.id };
        const afterRemoval = takeLaneStore.value;
        if (!afterRemoval) {
            throw new Error('expected the take-lane store to hold the post-removal lane');
        }
        takeLaneStore.set({
            lanes: afterRemoval.lanes.map((candidate) =>
                candidate.id === lane.id ? { ...candidate, activeCompRegions: [liveRegion] } : candidate
            ),
        });
        flushAutomergeStorageWrites();

        await undo();
        flushAutomergeStorageWrites();

        const restoredLane = takeLaneStore.value?.lanes[0];
        expect(restoredLane?.takes.map((candidate) => candidate.id)).toEqual([retiredTake.id, survivorTake.id]);
        // Live wins: the restored region overlapped one authored after the removal,
        // so the later one is the only one left and the store did not have to drop it.
        expect(restoredLane?.activeCompRegions).toEqual([liveRegion]);
    });

    it('leaves no lane behind when the removed clip track is gone by the undo', async () => {
        const { lane } = laneForClip('clip-1');
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();

        await removeClipThroughHandler('clip-1');
        expect(takeLaneStore.value?.lanes).toEqual([]);

        // A projection removes the clip's track, re-creates the clip on another one, and
        // takes the lane with it. The take's clip is live again, so only the lane's own
        // missing track can refuse this capture.
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-2',
                    clips: [ClipDummy.create({ id: 'clip-1', trackId: 'track-2' })],
                }),
            ],
            selectedTrackId: 'track-2',
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        flushAutomergeStorageWrites();

        await undo();

        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-2']);
        // Nothing may come back keyed to a track that is gone.
        expect(takeLaneStore.value?.lanes).toEqual([]);
    });

    it('restores both lanes when a grouped removal is undone', async () => {
        const firstClip = ClipDummy.create({ id: 'clip-1', startBeat: 0, endBeat: 4 });
        const secondClip = ClipDummy.create({ id: 'clip-2', trackId: 'track-2', startBeat: 0, endBeat: 4 });
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'track-1', clips: [firstClip] }),
                TrackDummy.create({ id: 'track-2', clips: [secondClip] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        const { lane: firstLane, take: firstTake } = laneForClip('clip-1');
        const secondTake = createTake('clip-2', 'Second take', 0, 4);
        const secondLane: TakeLane = { ...createTakeLane('track-2'), takes: [secondTake] };
        takeLaneStore.set({ lanes: [firstLane, secondLane] });
        flushAutomergeStorageWrites();

        const result = await executeAppActionBatch(
            [
                { type: 'removeClip', payload: { clipId: 'clip-1' } },
                { type: 'removeClip', payload: { clipId: 'clip-2' } },
            ],
            { source: 'prompt', groupId: 'grouped-removals' }
        );
        expect(result.status).toBe('committed');
        expect(takeLaneStore.value?.lanes).toEqual([]);

        await undo();

        const lanes = takeLaneStore.value?.lanes ?? [];
        expect(lanes.map((candidate) => candidate.id).sort()).toEqual([firstLane.id, secondLane.id].sort());
        expect(lanes.flatMap((candidate) => candidate.takes.map((take) => take.id)).sort()).toEqual(
            [firstTake.id, secondTake.id].sort()
        );
    });
});
