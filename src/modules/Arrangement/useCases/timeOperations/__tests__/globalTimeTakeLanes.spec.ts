import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';

const mocks = vi.hoisted(() => {
    const trackState = { value: null as unknown };
    const markerState = { value: null as unknown };
    return {
        trackState,
        markerState,
        batchDepth: 0,
    };
});

vi.mock('#/infra/store/createStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/store/createStore')>();
    return {
        ...actual,
        batchStoreUpdates<TResult>(update: () => TResult): TResult {
            mocks.batchDepth++;
            try {
                return update();
            } finally {
                mocks.batchDepth--;
            }
        },
    };
});

vi.mock('../../../repositories/track/getTrackState', () => ({
    getTrackState: () => mocks.trackState.value,
}));

vi.mock('../../../repositories/track/setTrackState', () => ({
    setTrackState: (state: unknown) => {
        mocks.trackState.value = state;
    },
}));

// The comping restore guards read the store-facing accessor rather than the
// repository: point it at the same state so the undo path sees the clips the
// restore just brought back.
vi.mock('../../getTrackStoreState', () => ({
    getTrackStoreState: () => mocks.trackState.value,
}));

vi.mock('../../../stores/markerStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../stores/markerStore')>();
    return {
        ...actual,
        markerStore: {
            get value() {
                return mocks.markerState.value;
            },
            set(state: unknown) {
                mocks.markerState.value = state;
            },
        },
    };
});

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTake, createTakeLane, type Take, type TakeLane } from '../../../models/TakeLane';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { type Clip } from '../../../stores/trackStore';
import { resolveClipsWithComping } from '../../resolveComping';
import { createUndoableGlobalTimeOperation } from '../createUndoableGlobalTimeOperation';
import { executeGlobalTimeOperation } from '../executeGlobalTimeOperation';
import { setTimeOperationDependencies } from '../timeOperationDependencies';

function createClip(input: {
    id: string;
    startBeat: number;
    endBeat: number;
    trackId?: string;
    audioOffsetSeconds?: number;
}): Clip {
    const clip: Clip = {
        id: input.id,
        trackId: input.trackId ?? 'track-1',
        name: input.id,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
    };
    if (input.audioOffsetSeconds !== undefined) {
        clip.audioOffsetSeconds = input.audioOffsetSeconds;
    }
    return clip;
}

function setTracks(clips: Clip[]): void {
    mocks.trackState.value = {
        tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips })],
        selectedTrackId: 'track-1',
    };
    mocks.markerState.value = { markers: [], sections: [] };
}

/** Every owner idles: the take-lane leg under test owns no dependency. */
function registerIdleDependencies(): void {
    const idle = {
        status: 'ready' as const,
        hasChanges: false,
        replayPlan: { version: 1 as const, notes: [] },
        inversePlan: null,
        apply: () => true,
        revert: () => true,
    };
    setTimeOperationDependencies({
        savedRestorePlanValidators: { automation: () => false, midi: () => false, timelineMap: () => false },
        prepareAutomationTimeOperation: () => idle,
        prepareAutomationTimeStateRestore: () => idle,
        prepareTimelineMapTimeOperation: () => idle,
        prepareTimelineMapStateRestore: () => idle,
        prepareMidiGlobalTimeTransaction: () => idle,
        prepareMidiTimeStateRestore: () => idle,
    });
}

/**
 * The #4520 arrangement: a clip the deleted span fully contains, comped by a
 * take with an active region, and a later clip on the same track that the
 * delete shifts left into exactly that span.
 */
function setCompedArrangement(): { compedTake: Take; keeperTake: Take; lane: TakeLane } {
    setTracks([
        createClip({ id: 'comped', startBeat: 2, endBeat: 6 }),
        createClip({ id: 'keeper', startBeat: 6, endBeat: 10 }),
    ]);
    const compedTake = createTake('comped', 'Comped take', 2, 6);
    const keeperTake = createTake('keeper', 'Keeper take', 6, 10);
    const lane: TakeLane = {
        ...createTakeLane('track-1'),
        takes: [compedTake, keeperTake],
        activeCompRegions: [{ startBeat: 2, endBeat: 6, takeId: compedTake.id }],
    };
    takeLaneStore.set({ lanes: [lane] });
    return { compedTake, keeperTake, lane };
}

function liveTrackClips(): readonly Clip[] {
    const state = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
    return state.tracks[0]?.clips ?? [];
}

function requireApplied(result: ReturnType<typeof executeGlobalTimeOperation>) {
    expect(result.status).toBe('applied');
    if (result.status !== 'applied') {
        throw new Error('Expected an applied global time operation');
    }
    return result;
}

describe('global time operations retire take-lane state (#4520)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.batchDepth = 0;
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({ changes: [] });
        setTracks([]);
        takeLaneStore.set({ lanes: [] });
    });

    afterEach(() => {
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({ changes: [] });
        takeLaneStore.set({ lanes: [] });
    });

    it('retires the take and comp region of a clip the deleted span fully contains', () => {
        const { compedTake, keeperTake, lane } = setCompedArrangement();
        registerIdleDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });

        expect(result.status).toBe('applied');
        expect(liveTrackClips().map((clip) => clip.id)).toEqual(['keeper']);
        // The lane survives on its other take; the deleted clip's take and the
        // region naming it are gone.
        const lanes = takeLaneStore.value?.lanes ?? [];
        expect(lanes).toHaveLength(1);
        expect(lanes[0]?.id).toBe(lane.id);
        expect(lanes[0]?.takes.map((take) => take.id)).toEqual([keeperTake.id]);
        expect(lanes[0]?.activeCompRegions).toEqual([]);
        expect(lanes[0]?.takes.some((take) => take.id === compedTake.id)).toBe(false);
    });

    it('lets the clip shifted into the deleted span resolve its fragment instead of going silent', () => {
        setCompedArrangement();
        registerIdleDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });

        expect(result.status).toBe('applied');
        const keeper = liveTrackClips()[0];
        expect(keeper?.startBeat).toBe(2);
        expect(keeper?.endBeat).toBe(6);
        if (!keeper) {
            throw new Error('Expected the keeper clip to survive');
        }
        // Before the fix the orphan region [2,6] still advanced the comp
        // cursor, so the shifted keeper was treated as already comped over its
        // whole span and resolved to nothing.
        const resolved = resolveClipsWithComping('track-1', [keeper]);
        expect(resolved.map((fragment) => [fragment.startBeat, fragment.endBeat])).toEqual([[2, 6]]);
    });

    it('retires the whole lane when the deleted clip held its last take', () => {
        setTracks([
            createClip({ id: 'comped', startBeat: 2, endBeat: 6 }),
            createClip({ id: 'keeper', startBeat: 6, endBeat: 10 }),
        ]);
        const compedTake = createTake('comped', 'Comped take', 2, 6);
        const lonelyLane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [compedTake],
            activeCompRegions: [{ startBeat: 2, endBeat: 6, takeId: compedTake.id }],
        };
        takeLaneStore.set({ lanes: [lonelyLane] });
        registerIdleDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });

        expect(result.status).toBe('applied');
        expect(takeLaneStore.value?.lanes).toEqual([]);
    });

    it('restores the retired lanes on undo and retires them again on redo', () => {
        const { compedTake, keeperTake, lane } = setCompedArrangement();
        registerIdleDependencies();

        const initialResult = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });
        const applied = requireApplied(initialResult);
        // The capture rides the inverse plan as plain JSON, like every other slot.
        const serializedPlan = JSON.stringify(applied.inversePlan);
        expect(JSON.parse(serializedPlan)).toEqual(applied.inversePlan);
        const transaction = createUndoableGlobalTimeOperation({ initialResult: applied });

        expect(takeLaneStore.value?.lanes[0]?.takes.map((take) => take.id)).toEqual([keeperTake.id]);

        transaction.undo();

        expect(liveTrackClips().map((clip) => clip.id)).toEqual(['comped', 'keeper']);
        const restoredLane = takeLaneStore.value?.lanes[0];
        expect(restoredLane?.id).toBe(lane.id);
        expect(restoredLane?.takes.map((take) => take.id)).toEqual([compedTake.id, keeperTake.id]);
        expect(restoredLane?.activeCompRegions).toEqual([{ startBeat: 2, endBeat: 6, takeId: compedTake.id }]);

        transaction.redo();

        expect(liveTrackClips().map((clip) => clip.id)).toEqual(['keeper']);
        expect(takeLaneStore.value?.lanes[0]?.takes.map((take) => take.id)).toEqual([keeperTake.id]);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toEqual([]);
        const keeper = liveTrackClips()[0];
        if (!keeper) {
            throw new Error('Expected the keeper clip to survive the redo');
        }
        expect(resolveClipsWithComping('track-1', [keeper]).map((fragment) => fragment.id)).toEqual(['keeper']);
    });

    it('retires and restores a take whose clip lives in an inactive alternative', () => {
        const inactiveClip = createClip({ id: 'inactive-comped', startBeat: 2, endBeat: 6 });
        mocks.trackState.value = {
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'audio',
                    activeAlternativeId: 'alt-active',
                    clips: [],
                    alternatives: [
                        { id: 'alt-active', name: 'Active', clips: [] },
                        { id: 'alt-inactive', name: 'Inactive', clips: [inactiveClip] },
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
        };
        mocks.markerState.value = { markers: [], sections: [] };
        const take = createTake('inactive-comped', 'Inactive take', 2, 6);
        const lane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [take],
            activeCompRegions: [{ startBeat: 2, endBeat: 6, takeId: take.id }],
        };
        takeLaneStore.set({ lanes: [lane] });
        registerIdleDependencies();

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'delete', startBeat: 2, endBeat: 6 },
        });
        const applied = requireApplied(initialResult);
        expect(takeLaneStore.value?.lanes).toEqual([]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: applied });
        transaction.undo();
        expect(takeLaneStore.value?.lanes[0]?.takes.map((entry) => entry.id)).toEqual([take.id]);
        const restoredState = mocks.trackState.value as {
            tracks: Array<{ alternatives: Array<{ id: string; clips: Clip[] }> }>;
        };
        expect(
            restoredState.tracks[0]?.alternatives.find((alternative) => alternative.id === 'alt-inactive')?.clips
        ).toEqual([inactiveClip]);

        transaction.redo();
        expect(takeLaneStore.value?.lanes).toEqual([]);
        const redoneState = mocks.trackState.value as {
            tracks: Array<{ alternatives: Array<{ id: string; clips: Clip[] }> }>;
        };
        expect(
            redoneState.tracks[0]?.alternatives.find((alternative) => alternative.id === 'alt-inactive')?.clips
        ).toEqual([]);
    });

    it('carries the captured lanes in the inverse plan and flips them in the reversed plan', () => {
        const { compedTake, lane } = setCompedArrangement();
        registerIdleDependencies();

        const initialResult = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });
        const applied = requireApplied(initialResult);

        expect(applied.inversePlan).toMatchObject({
            takeLanes: {
                version: 1,
                appliedEffect: 'restore',
                removedClipIds: ['comped'],
                retiredLanes: [
                    {
                        laneIndex: 0,
                        retiredTakeIds: [compedTake.id],
                    },
                ],
            },
        });
        const slot = applied.inversePlan.takeLanes as {
            retiredLanes: Array<{ lane: TakeLane }>;
        };
        expect(slot.retiredLanes[0]?.lane.id).toBe(lane.id);
    });

    it("shifts a surviving clip's take geometry even when no take names the removed clip", () => {
        setTracks([
            createClip({ id: 'comped', startBeat: 2, endBeat: 6 }),
            createClip({ id: 'keeper', startBeat: 6, endBeat: 10 }),
        ]);
        const keeperTake = createTake('keeper', 'Keeper take', 6, 10);
        takeLaneStore.set({
            lanes: [{ ...createTakeLane('track-1'), takes: [keeperTake] }],
        });
        registerIdleDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 2, endBeat: 6 } });
        const applied = requireApplied(result);

        // No take named the deleted clip, so nothing retires — but the
        // keeper's take follows its clip to [2,6]: left at [6,10] it would
        // resolve against the clip's old span (#4841).
        const lanes = takeLaneStore.value?.lanes ?? [];
        expect(lanes[0]?.takes).toEqual([{ ...keeperTake, startBeat: 2, endBeat: 6 }]);
        expect(applied.inversePlan).toMatchObject({
            takeLanes: {
                removedClipIds: ['comped'],
                retiredLanes: [],
                reKeyedLanes: [{ trackId: 'track-1' }],
            },
        });
    });

    it('re-keys an inactive-alternative take to its surviving right fragment and restores it', () => {
        const inactiveClip = createClip({ id: 'inactive-tail', startBeat: 6, endBeat: 10 });
        mocks.trackState.value = {
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'audio',
                    activeAlternativeId: 'alt-active',
                    clips: [],
                    alternatives: [
                        { id: 'alt-active', name: 'Active', clips: [] },
                        { id: 'alt-inactive', name: 'Inactive', clips: [inactiveClip] },
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
        };
        mocks.markerState.value = { markers: [], sections: [] };
        const take = createTake('inactive-tail', 'Inactive tail take', 6, 10);
        const lane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [take],
            activeCompRegions: [{ startBeat: 6, endBeat: 10, takeId: take.id }],
        };
        takeLaneStore.set({ lanes: [lane] });
        registerIdleDependencies();

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'delete', startBeat: 4, endBeat: 8 },
        });
        const applied = requireApplied(initialResult);
        const readInactiveClips = () => {
            const state = mocks.trackState.value as {
                tracks: Array<{ alternatives: Array<{ id: string; clips: Clip[] }> }>;
            };
            return state.tracks[0]?.alternatives.find((alternative) => alternative.id === 'alt-inactive')?.clips ?? [];
        };
        const transformed = readInactiveClips();
        expect(transformed).toHaveLength(1);
        const rightClip = transformed[0];
        if (!rightClip) {
            throw new Error('Expected the surviving inactive-alternative fragment');
        }
        expect(rightClip.id).not.toBe('inactive-tail');
        expect([rightClip.startBeat, rightClip.endBeat]).toEqual([4, 6]);
        const lanes = takeLaneStore.value?.lanes ?? [];
        const transformedTake = lanes[0]?.takes[0];
        expect(transformedTake).toMatchObject({ clipId: rightClip.id, startBeat: 4, endBeat: 6 });
        expect(lanes[0]?.activeCompRegions).toMatchObject([{ startBeat: 4, endBeat: 6, takeId: transformedTake?.id }]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: applied });
        transaction.undo();
        expect(readInactiveClips()).toEqual([inactiveClip]);
        expect(takeLaneStore.value?.lanes[0]?.takes).toEqual([take]);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toEqual([
            { startBeat: 6, endBeat: 10, takeId: take.id },
        ]);

        transaction.redo();
        expect(readInactiveClips()).toEqual(transformed);
        expect(takeLaneStore.value?.lanes[0]?.takes).toMatchObject([
            { clipId: rightClip.id, startBeat: 4, endBeat: 6 },
        ]);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toMatchObject([
            { startBeat: 4, endBeat: 6, takeId: transformedTake?.id },
        ]);
    });

    it('inserts and duplicates leave take lanes untouched', () => {
        const { compedTake } = setCompedArrangement();
        registerIdleDependencies();

        const inserted = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 0, durationBeats: 2 } });
        expect(inserted.status).toBe('applied');
        expect(takeLaneStore.value?.lanes[0]?.takes.map((take) => take.id)).toHaveLength(2);

        const duplicated = executeGlobalTimeOperation({ operation: { type: 'duplicate', startBeat: 6, endBeat: 10 } });
        expect(duplicated.status).toBe('applied');
        const lanes = takeLaneStore.value?.lanes ?? [];
        expect(lanes[0]?.takes.map((take) => take.id)).toContain(compedTake.id);
        expect(lanes[0]?.activeCompRegions).toEqual([{ startBeat: 2, endBeat: 6, takeId: compedTake.id }]);
    });

    it('splits takes and active comp regions across both fragments of a straddling audio clip on insert', () => {
        setTracks([createClip({ id: 'straddler', startBeat: 0, endBeat: 16 })]);
        const compedTake = createTake('straddler', 'Comped take', 0, 16);
        const lane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [compedTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 16, takeId: compedTake.id }],
        };
        takeLaneStore.set({ lanes: [lane] });
        registerIdleDependencies();

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
        });
        const applied = requireApplied(initialResult);

        const clipsAfter = liveTrackClips();
        expect(clipsAfter.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['straddler', 0, 4],
            [clipsAfter[1]!.id, 8, 20],
        ]);
        const rightClipId = clipsAfter[1]!.id;
        const rightTakeId = `${compedTake.id}:time-delete-right:4:4`;

        const lanesAfter = takeLaneStore.value?.lanes ?? [];
        expect(lanesAfter[0]?.takes).toMatchObject([
            { id: compedTake.id, clipId: 'straddler', startBeat: 0, endBeat: 4 },
            { id: rightTakeId, clipId: rightClipId, startBeat: 8, endBeat: 20 },
        ]);
        expect(lanesAfter[0]?.activeCompRegions).toMatchObject([
            { startBeat: 0, endBeat: 4, takeId: compedTake.id },
            { startBeat: 8, endBeat: 20, takeId: rightTakeId },
        ]);
        expect(resolveClipsWithComping('track-1', [...clipsAfter]).map((f) => [f.id, f.startBeat, f.endBeat])).toEqual([
            ['straddler', 0, 4],
            [rightClipId, 8, 20],
        ]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: applied });
        transaction.undo();

        expect(liveTrackClips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([['straddler', 0, 16]]);
        expect(takeLaneStore.value?.lanes[0]?.takes).toEqual([compedTake]);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toEqual([
            { startBeat: 0, endBeat: 16, takeId: compedTake.id },
        ]);

        transaction.redo();

        expect(liveTrackClips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['straddler', 0, 4],
            [rightClipId, 8, 20],
        ]);
        expect(takeLaneStore.value?.lanes[0]?.takes).toMatchObject([
            { id: compedTake.id, clipId: 'straddler', startBeat: 0, endBeat: 4 },
            { id: rightTakeId, clipId: rightClipId, startBeat: 8, endBeat: 20 },
        ]);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toMatchObject([
            { startBeat: 0, endBeat: 4, takeId: compedTake.id },
            { startBeat: 8, endBeat: 20, takeId: rightTakeId },
        ]);
    });

    it('shifts post-insert same-track takes and comp regions alongside a split straddling audio clip', () => {
        setTracks([
            createClip({ id: 'straddler', startBeat: 0, endBeat: 16 }),
            createClip({ id: 'after', startBeat: 16, endBeat: 20 }),
        ]);
        const take1 = createTake('straddler', 'Take 1', 0, 16);
        const take2 = createTake('after', 'Take 2', 16, 20);
        const lane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [take1, take2],
            activeCompRegions: [
                { startBeat: 0, endBeat: 16, takeId: take1.id },
                { startBeat: 16, endBeat: 20, takeId: take2.id },
            ],
        };
        takeLaneStore.set({ lanes: [lane] });
        registerIdleDependencies();

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
        });
        const applied = requireApplied(initialResult);

        const clipsAfter = liveTrackClips();
        expect(clipsAfter.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['straddler', 0, 4],
            [clipsAfter[1]!.id, 8, 20],
            ['after', 20, 24],
        ]);
        const rightClipId = clipsAfter[1]!.id;
        const rightTakeId = `${take1.id}:time-delete-right:4:4`;

        const lanesAfter = takeLaneStore.value?.lanes ?? [];
        expect(lanesAfter[0]?.takes).toMatchObject([
            { id: take1.id, clipId: 'straddler', startBeat: 0, endBeat: 4 },
            { id: rightTakeId, clipId: rightClipId, startBeat: 8, endBeat: 20 },
            { id: take2.id, clipId: 'after', startBeat: 20, endBeat: 24 },
        ]);
        expect(lanesAfter[0]?.activeCompRegions).toMatchObject([
            { startBeat: 0, endBeat: 4, takeId: take1.id },
            { startBeat: 8, endBeat: 20, takeId: rightTakeId },
            { startBeat: 20, endBeat: 24, takeId: take2.id },
        ]);
        expect(resolveClipsWithComping('track-1', [...clipsAfter]).map((f) => [f.id, f.startBeat, f.endBeat])).toEqual([
            ['straddler', 0, 4],
            [rightClipId, 8, 20],
            ['after', 20, 24],
        ]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: applied });
        transaction.undo();

        expect(liveTrackClips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['straddler', 0, 16],
            ['after', 16, 20],
        ]);
        expect(takeLaneStore.value?.lanes[0]?.takes).toEqual([take1, take2]);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toEqual([
            { startBeat: 0, endBeat: 16, takeId: take1.id },
            { startBeat: 16, endBeat: 20, takeId: take2.id },
        ]);

        transaction.redo();

        expect(liveTrackClips().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['straddler', 0, 4],
            [rightClipId, 8, 20],
            ['after', 20, 24],
        ]);
        expect(takeLaneStore.value?.lanes[0]?.takes).toMatchObject([
            { id: take1.id, clipId: 'straddler', startBeat: 0, endBeat: 4 },
            { id: rightTakeId, clipId: rightClipId, startBeat: 8, endBeat: 20 },
            { id: take2.id, clipId: 'after', startBeat: 20, endBeat: 24 },
        ]);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toMatchObject([
            { startBeat: 0, endBeat: 4, takeId: take1.id },
            { startBeat: 8, endBeat: 20, takeId: rightTakeId },
            { startBeat: 20, endBeat: 24, takeId: take2.id },
        ]);
    });

    it('shifts post-insert takes and active comp regions on other tracks when a straddling audio clip splits on insert', () => {
        mocks.trackState.value = {
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'audio',
                    clips: [createClip({ id: 'straddler', startBeat: 0, endBeat: 16 })],
                }),
                TrackDummy.create({
                    id: 'track-2',
                    kind: 'audio',
                    clips: [createClip({ id: 'track2-after', trackId: 'track-2', startBeat: 16, endBeat: 20 })],
                }),
            ],
            selectedTrackId: 'track-1',
        };
        mocks.markerState.value = { markers: [], sections: [] };

        const take2 = createTake('track2-after', 'Track 2 take', 16, 20);
        const track2Lane: TakeLane = {
            ...createTakeLane('track-2'),
            takes: [take2],
            activeCompRegions: [{ startBeat: 16, endBeat: 20, takeId: take2.id }],
        };
        takeLaneStore.set({ lanes: [track2Lane] });
        registerIdleDependencies();

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
        });
        const applied = requireApplied(initialResult);

        const trackStateAfter = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const track1ClipsAfter = trackStateAfter.tracks[0]!.clips;
        const track2ClipsAfter = trackStateAfter.tracks[1]!.clips;
        expect(track1ClipsAfter.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['straddler', 0, 4],
            [track1ClipsAfter[1]!.id, 8, 20],
        ]);
        expect(track2ClipsAfter.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['track2-after', 20, 24],
        ]);

        const lanesAfter = takeLaneStore.value?.lanes ?? [];
        expect(lanesAfter[0]?.takes).toMatchObject([
            { id: take2.id, clipId: 'track2-after', startBeat: 20, endBeat: 24 },
        ]);
        expect(lanesAfter[0]?.activeCompRegions).toMatchObject([{ startBeat: 20, endBeat: 24, takeId: take2.id }]);
        expect(
            resolveClipsWithComping('track-2', [...track2ClipsAfter]).map((f) => [f.id, f.startBeat, f.endBeat])
        ).toEqual([['track2-after', 20, 24]]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: applied });
        transaction.undo();

        const trackStateUndone = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const track2ClipsUndone = trackStateUndone.tracks[1]!.clips;
        expect(track2ClipsUndone.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['track2-after', 16, 20],
        ]);
        expect(takeLaneStore.value?.lanes[0]?.takes).toEqual([take2]);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toEqual([
            { startBeat: 16, endBeat: 20, takeId: take2.id },
        ]);
        expect(
            resolveClipsWithComping('track-2', [...track2ClipsUndone]).map((f) => [f.id, f.startBeat, f.endBeat])
        ).toEqual([['track2-after', 16, 20]]);

        transaction.redo();

        const trackStateRedone = mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> };
        const track2ClipsRedone = trackStateRedone.tracks[1]!.clips;
        expect(track2ClipsRedone.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['track2-after', 20, 24],
        ]);
        expect(takeLaneStore.value?.lanes[0]?.takes).toMatchObject([
            { id: take2.id, clipId: 'track2-after', startBeat: 20, endBeat: 24 },
        ]);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toMatchObject([
            { startBeat: 20, endBeat: 24, takeId: take2.id },
        ]);
        expect(
            resolveClipsWithComping('track-2', [...track2ClipsRedone]).map((f) => [f.id, f.startBeat, f.endBeat])
        ).toEqual([['track2-after', 20, 24]]);
    });

    it('preserves comped audioOffsetSeconds across a pre-insert tempo change when a straddling audio clip splits on insert', () => {
        tempoMapStore.set({
            changes: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 't2', beat: 2, tempo: 60, curve: 'instant' },
            ],
        });
        setTracks([createClip({ id: 'straddler', startBeat: 0, endBeat: 16 })]);
        const take1 = createTake('straddler', 'Take 1', 0, 16);
        const lane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [take1],
            activeCompRegions: [{ startBeat: 0, endBeat: 16, takeId: take1.id }],
        };
        takeLaneStore.set({ lanes: [lane] });
        registerIdleDependencies();

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
        });
        const applied = requireApplied(initialResult);

        const clipsAfter = liveTrackClips();
        const rightClipId = clipsAfter[1]!.id;
        const resolvedAfter = resolveClipsWithComping('track-1', [...clipsAfter]);
        expect(resolvedAfter.map((f) => [f.id, f.startBeat, f.endBeat, f.audioOffsetSeconds])).toEqual([
            ['straddler', 0, 4, 0],
            [rightClipId, 8, 20, 3],
        ]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: applied });
        transaction.undo();

        const clipsUndone = liveTrackClips();
        expect(clipsUndone.map((c) => [c.id, c.startBeat, c.endBeat])).toEqual([['straddler', 0, 16]]);
        expect(takeLaneStore.value?.lanes[0]?.takes).toEqual([take1]);
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toEqual([
            { startBeat: 0, endBeat: 16, takeId: take1.id },
        ]);
        expect(resolveClipsWithComping('track-1', [...clipsUndone]).map((f) => [f.id, f.startBeat, f.endBeat])).toEqual(
            [['straddler', 0, 16]]
        );

        transaction.redo();

        const clipsRedone = liveTrackClips();
        const resolvedRedone = resolveClipsWithComping('track-1', [...clipsRedone]);
        expect(resolvedRedone.map((f) => [f.id, f.startBeat, f.endBeat, f.audioOffsetSeconds])).toEqual([
            ['straddler', 0, 4, 0],
            [rightClipId, 8, 20, 3],
        ]);
    });

    it('preserves uncomped baseGapAudioSources audioOffsetSeconds across a pre-insert tempo change when a straddling audio clip splits on insert', () => {
        tempoMapStore.set({
            changes: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 't2', beat: 2, tempo: 60, curve: 'instant' },
            ],
        });
        setTracks([createClip({ id: 'straddler', startBeat: 0, endBeat: 16 })]);
        const lane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [],
            activeCompRegions: [],
        };
        takeLaneStore.set({ lanes: [lane] });
        registerIdleDependencies();

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
        });
        const applied = requireApplied(initialResult);

        const clipsAfter = liveTrackClips();
        const rightClipId = clipsAfter[1]!.id;
        const baseGapsAfter = takeLaneStore.value?.lanes[0]?.baseGapAudioSources ?? [];
        const rightTileAfter = baseGapsAfter.find((tile) => tile.clipId === rightClipId);
        expect(rightTileAfter?.audioSource).toMatchObject({
            startBeat: 8,
            audioOffsetSeconds: 3,
        });
        const resolvedAfter = resolveClipsWithComping('track-1', [...clipsAfter]);
        expect(resolvedAfter.map((f) => [f.id, f.startBeat, f.endBeat, f.audioOffsetSeconds])).toEqual([
            ['straddler', 0, 4, 0],
            [rightClipId, 8, 20, 3],
        ]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: applied });
        transaction.undo();

        const clipsUndone = liveTrackClips();
        expect(clipsUndone.map((c) => [c.id, c.startBeat, c.endBeat])).toEqual([['straddler', 0, 16]]);
        expect(takeLaneStore.value?.lanes[0]?.baseGapAudioSources).toBeUndefined();
        expect(resolveClipsWithComping('track-1', [...clipsUndone]).map((f) => [f.id, f.startBeat, f.endBeat])).toEqual(
            [['straddler', 0, 16]]
        );

        transaction.redo();

        const clipsRedone = liveTrackClips();
        const baseGapsRedone = takeLaneStore.value?.lanes[0]?.baseGapAudioSources ?? [];
        const rightTileRedone = baseGapsRedone.find((tile) => tile.clipId === rightClipId);
        expect(rightTileRedone?.audioSource).toMatchObject({
            startBeat: 8,
            audioOffsetSeconds: 3,
        });
        const resolvedRedone = resolveClipsWithComping('track-1', [...clipsRedone]);
        expect(resolvedRedone.map((f) => [f.id, f.startBeat, f.endBeat, f.audioOffsetSeconds])).toEqual([
            ['straddler', 0, 4, 0],
            [rightClipId, 8, 20, 3],
        ]);
    });

    it('rebases placed-pass passOriginBeat and passOriginSourceSeconds across a pre-insert tempo change on split', () => {
        tempoMapStore.set({
            changes: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 't2', beat: 2, tempo: 60, curve: 'instant' },
            ],
        });
        const straddler = createClip({ id: 'straddler', startBeat: 0, endBeat: 16, audioOffsetSeconds: 0 });
        setTracks([straddler]);
        const take: Take = {
            ...createTake('straddler', 'Placed pass', 0, 16, 0),
            passAnchorSeconds: 1,
            passDepthSeconds: 1,
            passOriginBeat: 0,
            passOriginSourceSeconds: 0,
        };
        const lane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [take],
            activeCompRegions: [{ startBeat: 0, endBeat: 16, takeId: take.id }],
        };
        takeLaneStore.set({ lanes: [lane] });
        registerIdleDependencies();

        const resolvedBefore = resolveClipsWithComping('track-1', [straddler]);
        expect(resolvedBefore.map((f) => [f.id, f.startBeat, f.endBeat, f.audioOffsetSeconds])).toEqual([
            ['straddler', 2, 16, 1],
        ]);

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
        });
        const applied = requireApplied(initialResult);

        const clipsAfter = liveTrackClips();
        const rightClipId = clipsAfter[1]!.id;
        const rightTakeId = `${take.id}:time-delete-right:4:4`;
        expect(takeLaneStore.value?.lanes[0]?.takes).toMatchObject([
            {
                id: take.id,
                clipId: 'straddler',
                startBeat: 0,
                endBeat: 4,
                passOriginBeat: 0,
                passOriginSourceSeconds: 0,
            },
            {
                id: rightTakeId,
                clipId: rightClipId,
                startBeat: 8,
                endBeat: 20,
                passOriginBeat: 8,
                passOriginSourceSeconds: 3,
            },
        ]);
        const resolvedAfter = resolveClipsWithComping('track-1', [...clipsAfter]);
        expect(resolvedAfter.map((f) => [f.id, f.startBeat, f.endBeat, f.audioOffsetSeconds])).toEqual([
            ['straddler', 2, 4, 1],
            [rightClipId, 8, 20, 3],
        ]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: applied });
        transaction.undo();

        const clipsUndone = liveTrackClips();
        expect(takeLaneStore.value?.lanes[0]?.takes).toEqual([take]);
        expect(
            resolveClipsWithComping('track-1', [...clipsUndone]).map((f) => [
                f.id,
                f.startBeat,
                f.endBeat,
                f.audioOffsetSeconds,
            ])
        ).toEqual([['straddler', 2, 16, 1]]);

        transaction.redo();

        const clipsRedone = liveTrackClips();
        expect(takeLaneStore.value?.lanes[0]?.takes).toMatchObject([
            {
                id: take.id,
                clipId: 'straddler',
                startBeat: 0,
                endBeat: 4,
                passOriginBeat: 0,
                passOriginSourceSeconds: 0,
            },
            {
                id: rightTakeId,
                clipId: rightClipId,
                startBeat: 8,
                endBeat: 20,
                passOriginBeat: 8,
                passOriginSourceSeconds: 3,
            },
        ]);
        const resolvedRedone = resolveClipsWithComping('track-1', [...clipsRedone]);
        expect(resolvedRedone.map((f) => [f.id, f.startBeat, f.endBeat, f.audioOffsetSeconds])).toEqual([
            ['straddler', 2, 4, 1],
            [rightClipId, 8, 20, 3],
        ]);
    });

    it('preserves post-split region audioSource starting strictly after atBeat without rebasing back to the split seam', () => {
        tempoMapStore.set({
            changes: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 't2', beat: 2, tempo: 60, curve: 'instant' },
            ],
        });
        const straddler = createClip({ id: 'straddler', startBeat: 0, endBeat: 16 });
        setTracks([straddler]);
        const take1 = createTake('straddler', 'Take 1', 0, 16);
        const lane: TakeLane = {
            ...createTakeLane('track-1'),
            takes: [take1],
            activeCompRegions: [{ startBeat: 6, endBeat: 16, takeId: take1.id }],
        };
        takeLaneStore.set({ lanes: [lane] });
        registerIdleDependencies();

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
        });
        const applied = requireApplied(initialResult);

        const clipsAfter = liveTrackClips();
        const rightClipId = clipsAfter[1]!.id;
        const rightTakeId = `${take1.id}:time-delete-right:4:4`;
        const regionsAfter = takeLaneStore.value?.lanes[0]?.activeCompRegions ?? [];
        expect(regionsAfter).toMatchObject([
            {
                startBeat: 10,
                endBeat: 20,
                takeId: rightTakeId,
                audioSource: {
                    startBeat: 10,
                    audioOffsetSeconds: 5,
                },
            },
        ]);
        const resolvedAfter = resolveClipsWithComping('track-1', [...clipsAfter]);
        expect(resolvedAfter.map((f) => [f.id, f.startBeat, f.endBeat, f.audioOffsetSeconds])).toEqual([
            ['straddler', 0, 4, 0],
            [rightClipId, 8, 10, 3],
            [rightClipId, 10, 20, 5],
        ]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult: applied });
        transaction.undo();

        const clipsUndone = liveTrackClips();
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toEqual([
            { startBeat: 6, endBeat: 16, takeId: take1.id },
        ]);
        expect(resolveClipsWithComping('track-1', [...clipsUndone]).map((f) => [f.id, f.startBeat, f.endBeat])).toEqual(
            [
                ['straddler', 0, 6],
                ['straddler', 6, 16],
            ]
        );

        transaction.redo();

        const clipsRedone = liveTrackClips();
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toMatchObject([
            {
                startBeat: 10,
                endBeat: 20,
                takeId: rightTakeId,
                audioSource: {
                    startBeat: 10,
                    audioOffsetSeconds: 5,
                },
            },
        ]);
        const resolvedRedone = resolveClipsWithComping('track-1', [...clipsRedone]);
        expect(resolvedRedone.map((f) => [f.id, f.startBeat, f.endBeat, f.audioOffsetSeconds])).toEqual([
            ['straddler', 0, 4, 0],
            [rightClipId, 8, 10, 3],
            [rightClipId, 10, 20, 5],
        ]);
    });
});
