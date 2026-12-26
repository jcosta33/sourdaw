import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    getAutomationLanes,
    getAutomationValueAtBeat,
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
    restoreAutomationSnapshot,
} from '#/modules/Automation/useCases';

const mocks = vi.hoisted(() => {
    const trackState = { value: null as unknown };
    const markerState = { value: null as unknown };
    return {
        trackState,
        markerState,
        getTrackState: vi.fn(() => trackState.value),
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
    getTrackState: mocks.getTrackState,
}));

vi.mock('../../../repositories/track/setTrackState', () => ({
    setTrackState: (state: unknown) => {
        mocks.trackState.value = state;
    },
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
import { type Clip } from '../../../models/Track';
import { createWarpMarker, defaultWarpState, type WarpState } from '../../../models/WarpMarker';
import {
    __resetGainEnvelopesForTest,
    type ClipGainEnvelope,
    getEnvelope,
    setEnvelope,
} from '../../../stores/gainEnvelopeStore';
import { setWarpState, warpStates } from '../../../stores/warpStates';
import { collectTimeOperationPlanBufferIds } from '../collectTimeOperationPlanBufferIds';
import { createUndoableGlobalTimeOperation } from '../createUndoableGlobalTimeOperation';
import { executeGlobalTimeOperation } from '../executeGlobalTimeOperation';
import { timeOperationRestorePlan } from '../prepareTimeOperationStateRestore';
import { reverseRestorePlan } from '../reverseRestorePlan';
import { setTimeOperationDependencies } from '../timeOperationDependencies';

function createClip(input: { id: string; startBeat: number; endBeat: number }) {
    return {
        id: input.id,
        trackId: 'track-1',
        name: input.id,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        type: 'audio' as const,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
    };
}

function setTracks(clips: ReturnType<typeof createClip>[]): void {
    mocks.trackState.value = {
        tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips })],
        selectedTrackId: 'track-1',
    };
    mocks.markerState.value = { markers: [], sections: [] };
    mocks.getTrackState.mockImplementation(() => mocks.trackState.value);
}

function createLane(input: { id: string; clipId?: string; beat: number }) {
    const lane: {
        id: string;
        trackId: string;
        clipId?: string;
        parameterId: string;
        parameterName: string;
        points: Array<{ beat: number; value: number; curve: 'linear'; tension: number }>;
        objects: never[];
        visible: boolean;
        enabled: boolean;
        collapsed: boolean;
        minValue: number;
        maxValue: number;
    } = {
        id: input.id,
        trackId: 'track-1',
        parameterId: 'gain',
        parameterName: 'Gain',
        points: [{ beat: input.beat, value: 0.5, curve: 'linear', tension: 0 }],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
    if (input.clipId !== undefined) {
        lane.clipId = input.clipId;
    }
    return lane;
}

function createGainEnvelope(clipId: string): ClipGainEnvelope {
    return {
        clipId,
        enabled: true,
        points: [{ id: `${clipId}-point`, beatOffset: 1, gainDb: -6 }],
    };
}

function createWarpState(): WarpState {
    return {
        ...defaultWarpState,
        enabled: true,
        markers: [{ id: 'warp-1', originalBeat: 0, warpedBeat: 0.5, origin: 'user', locked: false }],
    };
}

/** Only Automation runs for real; the other owners stay out of the way. */
function registerRealAutomationDependencies(validateAutomationPlan: (value: unknown) => boolean = () => false) {
    const idle = {
        status: 'ready' as const,
        hasChanges: false,
        replayPlan: { version: 1 as const, notes: [] },
        inversePlan: null,
        apply: () => true,
        revert: () => true,
    };
    setTimeOperationDependencies({
        savedRestorePlanValidators: {
            automation: validateAutomationPlan,
            midi: () => false,
            timelineMap: () => false,
        },
        prepareAutomationTimeOperation,
        prepareAutomationTimeStateRestore,
        prepareTimelineMapTimeOperation: () => idle,
        prepareTimelineMapStateRestore: () => idle,
        prepareMidiGlobalTimeTransaction: () => idle,
        prepareMidiTimeStateRestore: () => idle,
    });
}

function laneIds(): string[] {
    return getAutomationLanes().map((lane) => lane.id);
}

describe('global time operations retire per-clip satellite data', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.batchDepth = 0;
        warpStates.clear();
        __resetGainEnvelopesForTest();
        restoreAutomationSnapshot({ lanes: [] });
        setTracks([]);
    });

    it('leaves later global time operations working after deleting time over an automated clip', () => {
        setTracks([
            createClip({ id: 'automated', startBeat: 0, endBeat: 4 }),
            createClip({ id: 'keeper', startBeat: 8, endBeat: 12 }),
        ]);
        restoreAutomationSnapshot({
            lanes: [
                createLane({ id: 'lane-clip', clipId: 'automated', beat: 2 }),
                createLane({ id: 'lane-track', beat: 10 }),
            ],
        });
        registerRealAutomationDependencies();

        const deleted = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 0, endBeat: 4 } });
        expect(deleted.status).toBe('applied');

        // Before the fix the deleted clip's lane survived, and every later
        // global time operation aborted on Automation's orphaned-lane check.
        const inserted = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 0, durationBeats: 4 } });
        expect(inserted.status).toBe('applied');

        const duplicated = executeGlobalTimeOperation({ operation: { type: 'duplicate', startBeat: 8, endBeat: 12 } });
        expect(duplicated.status).toBe('applied');
    });

    it('removes the automation lane, gain envelope, and warp state of a deleted clip', () => {
        setTracks([
            createClip({ id: 'automated', startBeat: 0, endBeat: 4 }),
            createClip({ id: 'keeper', startBeat: 8, endBeat: 12 }),
        ]);
        restoreAutomationSnapshot({
            lanes: [
                createLane({ id: 'lane-clip', clipId: 'automated', beat: 2 }),
                createLane({ id: 'lane-keeper', clipId: 'keeper', beat: 10 }),
                createLane({ id: 'lane-track', beat: 10 }),
            ],
        });
        setEnvelope('automated', createGainEnvelope('automated'));
        setEnvelope('keeper', createGainEnvelope('keeper'));
        setWarpState('automated', createWarpState());
        setWarpState('keeper', createWarpState());
        registerRealAutomationDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 0, endBeat: 4 } });

        expect(result.status).toBe('applied');
        expect(laneIds()).toEqual(['lane-keeper', 'lane-track']);
        expect(getEnvelope('automated')).toBeUndefined();
        expect(warpStates.has('automated')).toBe(false);
        expect(getEnvelope('keeper')).toEqual(createGainEnvelope('keeper'));
        expect(warpStates.get('keeper')).toEqual(createWarpState());
    });

    it('migrates the satellites of a clip the delete re-identifies onto its new id', () => {
        setTracks([createClip({ id: 'straddler', startBeat: 4, endBeat: 12 })]);
        restoreAutomationSnapshot({
            lanes: [
                createLane({ id: 'lane-clip', clipId: 'straddler', beat: 10 }),
                createLane({ id: 'lane-track', beat: 10 }),
            ],
        });
        setEnvelope('straddler', createGainEnvelope('straddler'));
        setWarpState('straddler', createWarpState());
        registerRealAutomationDependencies();

        const initialResult = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 0, endBeat: 8 } });

        expect(initialResult.status).toBe('applied');
        if (initialResult.status !== 'applied') {
            throw new Error('Expected an applied delete');
        }
        const survivingTracks = mocks.trackState.value as { tracks: Array<{ clips: Array<{ id: string }> }> };
        const survivingClipId = survivingTracks.tracks[0]?.clips[0]?.id;
        expect(survivingClipId).toBeDefined();
        expect(survivingClipId).not.toBe('straddler');
        if (survivingClipId === undefined) {
            throw new Error('Expected the trimmed clip to survive under a new id');
        }

        // The clip is still in the arrangement, only re-keyed. Destroying its
        // automation, envelope and warp would be a silent, unasked-for edit.
        expect(laneIds()).toEqual(['lane-clip', 'lane-track']);
        expect(getAutomationLanes()[0]?.clipId).toBe(survivingClipId);
        expect(getAutomationLanes()[0]?.points[0]?.beat).toBe(2);
        expect(getEnvelope('straddler')).toBeUndefined();
        expect(getEnvelope(survivingClipId)).toEqual({ ...createGainEnvelope('straddler'), clipId: survivingClipId });
        expect(warpStates.has('straddler')).toBe(false);
        expect(warpStates.get(survivingClipId)).toEqual(createWarpState());

        createUndoableGlobalTimeOperation({ initialResult }).undo();

        expect(getAutomationLanes()[0]?.clipId).toBe('straddler');
        expect(getAutomationLanes()[0]?.points[0]?.beat).toBe(10);
        expect(getEnvelope(survivingClipId)).toBeUndefined();
        expect(getEnvelope('straddler')).toEqual(createGainEnvelope('straddler'));
        expect(warpStates.has(survivingClipId)).toBe(false);
        expect(warpStates.get('straddler')).toEqual(createWarpState());
    });

    it('moves the satellites of a faded clip whose head is deleted and accepts its saved undo and redo plans', () => {
        const straddler = {
            ...createClip({ id: 'straddler', startBeat: 4, endBeat: 12 }),
            fadeInBeats: 1.5,
            fadeOutBeats: 2.5,
        };
        setTracks([straddler]);
        restoreAutomationSnapshot({ lanes: [createLane({ id: 'lane-clip', clipId: 'straddler', beat: 10 })] });
        setEnvelope('straddler', createGainEnvelope('straddler'));
        setWarpState('straddler', createWarpState());
        registerRealAutomationDependencies(isValidAutomationTimeStateRestorePlan);
        const liveClips = () => (mocks.trackState.value as { tracks: Array<{ clips: Clip[] }> }).tracks[0]!.clips;

        const range = { startBeat: 0, endBeat: 8 };
        const initialResult = executeGlobalTimeOperation({ operation: { type: 'delete', ...range } });
        expect(initialResult.status).toBe('applied');
        if (initialResult.status !== 'applied') {
            throw new Error('Expected an applied delete');
        }
        const survivor = liveClips()[0]!;
        expect([survivor.fadeInBeats, survivor.fadeOutBeats]).toEqual([0, 2.5]);
        expect(survivor.id).not.toBe('straddler');
        const expectSatellitesOn = (heldBy: string, emptied: string) => {
            expect(getAutomationLanes()[0]?.clipId).toBe(heldBy);
            expect(getEnvelope(heldBy)).toEqual({ ...createGainEnvelope('straddler'), clipId: heldBy });
            expect(getEnvelope(emptied)).toBeUndefined();
            expect(warpStates.get(heldBy)).toEqual(createWarpState());
            expect(warpStates.has(emptied)).toBe(false);
        };
        expectSatellitesOn(survivor.id, 'straddler');

        // A saved session entry is replayable only when both directions name the survivor the delete produced.
        expect(timeOperationRestorePlan.isValid(initialResult.inversePlan, range)).toBe(true);
        expect(timeOperationRestorePlan.isValid(reverseRestorePlan(initialResult.inversePlan), range)).toBe(true);

        const transaction = createUndoableGlobalTimeOperation({ initialResult });
        transaction.undo();
        expect(liveClips()).toEqual([straddler]);
        expectSatellitesOn('straddler', survivor.id);

        transaction.redo();
        expect(liveClips()).toEqual([survivor]);
        expectSatellitesOn(survivor.id, 'straddler');
    });

    it('undoes and redoes a delete over a clip carrying a hand-placed warp marker', () => {
        setTracks([
            createClip({ id: 'warped', startBeat: 0, endBeat: 4 }),
            createClip({ id: 'keeper', startBeat: 8, endBeat: 12 }),
        ]);
        // `createWarpMarker` writes `confidence: options?.confidence`, so every
        // production marker owns a `confidence` key holding `undefined`. That key
        // survives a structured clone but not the canonical JSON round trip the
        // inverse-plan encoder verifies, which used to push the satellite plan
        // onto the opaque path and corrupt the reversed redo plan.
        const warpState: WarpState = {
            ...defaultWarpState,
            enabled: true,
            markers: [createWarpMarker(0, 0.5, { origin: 'user' })],
        };
        expect(Object.hasOwn(warpState.markers[0] ?? {}, 'confidence')).toBe(true);
        setWarpState('warped', warpState);
        restoreAutomationSnapshot({ lanes: [createLane({ id: 'lane-track', beat: 10 })] });
        registerRealAutomationDependencies();

        const initialResult = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 0, endBeat: 4 } });
        expect(initialResult.status).toBe('applied');
        if (initialResult.status !== 'applied') {
            throw new Error('Expected an applied delete');
        }
        const transaction = createUndoableGlobalTimeOperation({ initialResult });

        expect(warpStates.has('warped')).toBe(false);

        transaction.undo();
        expect(warpStates.get('warped')).toEqual(warpState);

        transaction.redo();
        expect(warpStates.has('warped')).toBe(false);
    });

    it('restores every retired satellite on undo and retires them again on redo', () => {
        setTracks([
            createClip({ id: 'automated', startBeat: 0, endBeat: 4 }),
            createClip({ id: 'keeper', startBeat: 8, endBeat: 12 }),
        ]);
        restoreAutomationSnapshot({
            lanes: [
                createLane({ id: 'lane-clip', clipId: 'automated', beat: 2 }),
                createLane({ id: 'lane-track', beat: 10 }),
            ],
        });
        setEnvelope('automated', createGainEnvelope('automated'));
        setWarpState('automated', createWarpState());
        registerRealAutomationDependencies();

        const initialResult = executeGlobalTimeOperation({ operation: { type: 'delete', startBeat: 0, endBeat: 4 } });
        expect(initialResult.status).toBe('applied');
        if (initialResult.status !== 'applied') {
            throw new Error('Expected an applied delete');
        }
        const transaction = createUndoableGlobalTimeOperation({ initialResult });

        transaction.undo();

        expect(laneIds()).toEqual(['lane-clip', 'lane-track']);
        expect(getAutomationLanes()[0]?.points[0]?.beat).toBe(2);
        expect(getEnvelope('automated')).toEqual(createGainEnvelope('automated'));
        expect(warpStates.get('automated')).toEqual(createWarpState());

        transaction.redo();

        expect(laneIds()).toEqual(['lane-track']);
        expect(getEnvelope('automated')).toBeUndefined();
        expect(warpStates.has('automated')).toBe(false);
    });

    it('retires and restores the satellites of a deleted inactive-alternative clip', () => {
        const inactiveClip = {
            ...createClip({ id: 'inactive-automated', startBeat: 0, endBeat: 4 }),
            audioBufferId: 'inactive-buffer',
        };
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
            ghostClips: [],
        };
        mocks.markerState.value = { markers: [], sections: [] };
        restoreAutomationSnapshot({
            lanes: [createLane({ id: 'lane-inactive', clipId: 'inactive-automated', beat: 2 })],
        });
        setEnvelope('inactive-automated', createGainEnvelope('inactive-automated'));
        setWarpState('inactive-automated', createWarpState());
        registerRealAutomationDependencies();

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'delete', startBeat: 0, endBeat: 4 },
        });
        expect(initialResult.status).toBe('applied');
        if (initialResult.status !== 'applied') {
            throw new Error('Expected an applied delete');
        }
        expect(collectTimeOperationPlanBufferIds(initialResult.inversePlan)).toContain('inactive-buffer');
        const transaction = createUndoableGlobalTimeOperation({ initialResult });

        expect(laneIds()).toEqual([]);
        expect(getEnvelope('inactive-automated')).toBeUndefined();
        expect(warpStates.has('inactive-automated')).toBe(false);

        transaction.undo();

        expect(laneIds()).toEqual(['lane-inactive']);
        expect(getAutomationLanes()[0]?.clipId).toBe('inactive-automated');
        expect(getEnvelope('inactive-automated')).toEqual(createGainEnvelope('inactive-automated'));
        expect(warpStates.get('inactive-automated')).toEqual(createWarpState());

        transaction.redo();

        expect(laneIds()).toEqual([]);
        expect(getEnvelope('inactive-automated')).toBeUndefined();
        expect(warpStates.has('inactive-automated')).toBe(false);
    });

    it('splits an inserted inactive-alternative audio clip with its satellites', () => {
        mocks.trackState.value = {
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'audio',
                    activeAlternativeId: 'alt-active',
                    clips: [],
                    alternatives: [
                        { id: 'alt-active', name: 'Active', clips: [] },
                        {
                            id: 'alt-inactive',
                            name: 'Inactive',
                            clips: [createClip({ id: 'inactive-straddler', startBeat: 0, endBeat: 16 })],
                        },
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        };
        mocks.markerState.value = { markers: [], sections: [] };
        const initialLane = {
            ...createLane({ id: 'lane-inactive-clip', clipId: 'inactive-straddler', beat: 2 }),
            points: [
                { beat: 2, value: 0.2, curve: 'linear' as const, tension: 0 },
                { beat: 10, value: 0.8, curve: 'linear' as const, tension: 0 },
            ],
        };
        restoreAutomationSnapshot({ lanes: [initialLane] });
        const initialEnvelope: ClipGainEnvelope = {
            clipId: 'inactive-straddler',
            enabled: true,
            points: [
                { id: 'inactive-left', beatOffset: 2, gainDb: -3 },
                { id: 'inactive-right', beatOffset: 10, gainDb: -9 },
            ],
        };
        setEnvelope('inactive-straddler', initialEnvelope);
        const initialWarp: WarpState = {
            ...defaultWarpState,
            enabled: true,
            markers: [
                { id: 'warp-inactive-before', originalBeat: 1, warpedBeat: 1, origin: 'user', locked: false },
                { id: 'warp-inactive-after', originalBeat: 8, warpedBeat: 8.5, origin: 'user', locked: false },
            ],
        };
        setWarpState('inactive-straddler', initialWarp);
        registerRealAutomationDependencies();
        const inactiveClipsNow = () => {
            const state = mocks.trackState.value as {
                tracks: Array<{
                    alternatives: Array<{
                        id: string;
                        clips: Array<{ id: string; startBeat: number; endBeat: number }>;
                    }>;
                }>;
            };
            return state.tracks[0]?.alternatives.find((alternative) => alternative.id === 'alt-inactive')?.clips ?? [];
        };

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
        });
        expect(initialResult.status).toBe('applied');
        if (initialResult.status !== 'applied') {
            throw new Error('Expected an applied insert');
        }
        const appliedInactiveClips = structuredClone(inactiveClipsNow());
        const rightClipId = appliedInactiveClips[1]?.id;
        expect(rightClipId).toBeDefined();
        if (rightClipId === undefined) {
            throw new Error('Expected an inactive-alternative right fragment clip id');
        }
        expect(appliedInactiveClips.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['inactive-straddler', 0, 4],
            [rightClipId, 8, 20],
        ]);

        const leftEnvelope = getEnvelope('inactive-straddler');
        expect(leftEnvelope?.points.map((point) => point.beatOffset)).toEqual([2, 4, 10]);
        expect(leftEnvelope?.points.find((point) => point.beatOffset === 4)?.gainDb).toBe(-4.5);
        expect(warpStates.get('inactive-straddler')).toEqual({
            ...initialWarp,
            markers: [{ id: 'warp-inactive-before', originalBeat: 1, warpedBeat: 1, origin: 'user', locked: false }],
        });
        const rightEnvelope = getEnvelope(rightClipId);
        expect(rightEnvelope?.points.map((point) => point.beatOffset)).toEqual([-2, 0, 6]);
        expect(rightEnvelope?.points.find((point) => point.beatOffset === 6)?.gainDb).toBe(-9);
        expect(warpStates.get(rightClipId)).toEqual({
            ...initialWarp,
            markers: [{ id: 'warp-inactive-after', originalBeat: 8, warpedBeat: 8.5, origin: 'user', locked: false }],
        });
        const rightLane = getAutomationLanes().find((lane) => lane.clipId === rightClipId);
        expect(rightLane?.points.map((point) => point.beat)).toEqual([8, 14]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult });
        transaction.undo();
        expect(inactiveClipsNow().map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['inactive-straddler', 0, 16],
        ]);
        expect(getAutomationLanes()).toEqual([initialLane]);
        expect(getEnvelope('inactive-straddler')).toEqual(initialEnvelope);
        expect(getEnvelope(rightClipId)).toBeUndefined();
        expect(warpStates.get('inactive-straddler')).toEqual(initialWarp);
        expect(warpStates.has(rightClipId)).toBe(false);

        transaction.redo();
        expect(inactiveClipsNow()).toEqual(appliedInactiveClips);
        expect(
            getAutomationLanes()
                .find((lane) => lane.clipId === rightClipId)
                ?.points.map((point) => point.beat)
        ).toEqual([8, 14]);
        expect(getEnvelope(rightClipId)).toEqual(rightEnvelope);
        expect(warpStates.get(rightClipId)).toEqual({
            ...initialWarp,
            markers: [{ id: 'warp-inactive-after', originalBeat: 8, warpedBeat: 8.5, origin: 'user', locked: false }],
        });
    });

    it('leaves satellites untouched when the operation retires no clip id', () => {
        setTracks([createClip({ id: 'keeper', startBeat: 8, endBeat: 12 })]);
        restoreAutomationSnapshot({ lanes: [createLane({ id: 'lane-keeper', clipId: 'keeper', beat: 10 })] });
        setEnvelope('keeper', createGainEnvelope('keeper'));
        setWarpState('keeper', createWarpState());
        registerRealAutomationDependencies();

        const result = executeGlobalTimeOperation({ operation: { type: 'insert', atBeat: 0, durationBeats: 4 } });

        expect(result.status).toBe('applied');
        expect(laneIds()).toEqual(['lane-keeper']);
        expect(getEnvelope('keeper')).toEqual(createGainEnvelope('keeper'));
        expect(warpStates.get('keeper')).toEqual(createWarpState());
    });

    it('splits gain envelope, warp state, and clip-scoped automation onto the right fragment of an inserted straddling audio clip', () => {
        setTracks([createClip({ id: 'straddler', startBeat: 0, endBeat: 16 })]);
        const initialLane = {
            ...createLane({ id: 'lane-clip', clipId: 'straddler', beat: 2 }),
            points: [
                { beat: 2, value: 0.2, curve: 'linear' as const, tension: 0 },
                { beat: 10, value: 0.8, curve: 'linear' as const, tension: 0 },
            ],
        };
        restoreAutomationSnapshot({ lanes: [initialLane] });
        const initialEnvelope: ClipGainEnvelope = {
            clipId: 'straddler',
            enabled: true,
            points: [
                { id: 'p-left', beatOffset: 2, gainDb: -3 },
                { id: 'p-right', beatOffset: 10, gainDb: -9 },
            ],
        };
        setEnvelope('straddler', initialEnvelope);
        const initialWarp: WarpState = {
            ...defaultWarpState,
            enabled: true,
            markers: [
                { id: 'warp-before', originalBeat: 1, warpedBeat: 1, origin: 'user', locked: false },
                { id: 'warp-after', originalBeat: 8, warpedBeat: 8.5, origin: 'user', locked: false },
            ],
        };
        setWarpState('straddler', initialWarp);
        registerRealAutomationDependencies();

        const initialResult = executeGlobalTimeOperation({
            operation: { type: 'insert', atBeat: 4, durationBeats: 4 },
        });
        expect(initialResult.status).toBe('applied');
        if (initialResult.status !== 'applied') {
            throw new Error('Expected an applied insert');
        }

        const tracks = (mocks.trackState.value as { tracks: Array<{ clips: Array<{ id: string }> }> }).tracks;
        const rightClipId = tracks[0]?.clips[1]?.id;
        expect(rightClipId).toBeDefined();
        if (rightClipId === undefined) {
            throw new Error('Expected right fragment clip id');
        }

        const leftEnvelope = getEnvelope('straddler');
        expect(leftEnvelope?.clipId).toBe('straddler');
        expect(leftEnvelope?.points.map((point) => point.beatOffset)).toEqual([2, 4, 10]);
        expect(leftEnvelope?.points.find((point) => point.beatOffset === 4)?.gainDb).toBe(-4.5);

        expect(warpStates.get('straddler')).toEqual({
            ...initialWarp,
            markers: [{ id: 'warp-before', originalBeat: 1, warpedBeat: 1, origin: 'user', locked: false }],
        });

        const rightEnvelope = getEnvelope(rightClipId);
        expect(rightEnvelope?.clipId).toBe(rightClipId);
        expect(rightEnvelope?.points.map((point) => point.beatOffset)).toEqual([-2, 0, 6]);
        expect(rightEnvelope?.points.find((point) => point.beatOffset === 6)?.gainDb).toBe(-9);

        expect(warpStates.get(rightClipId)).toEqual({
            ...initialWarp,
            markers: [{ id: 'warp-after', originalBeat: 8, warpedBeat: 8.5, origin: 'user', locked: false }],
        });

        const lanes = getAutomationLanes();
        const leftLane = lanes.find((lane) => lane.clipId === 'straddler');
        expect(leftLane?.points).toEqual(initialLane.points);
        if (!leftLane) {
            throw new Error('Expected left fragment automation lane');
        }
        expect(getAutomationValueAtBeat(leftLane.id, 4)).toBeCloseTo(0.35);

        const rightLane = lanes.find((lane) => lane.clipId === rightClipId);
        expect(rightLane).toBeDefined();
        expect(rightLane?.points.map((point) => point.beat)).toEqual([8, 14]);

        const transaction = createUndoableGlobalTimeOperation({ initialResult });
        transaction.undo();

        expect(getAutomationLanes()).toEqual([initialLane]);
        expect(getEnvelope('straddler')).toEqual(initialEnvelope);
        expect(getEnvelope(rightClipId)).toBeUndefined();
        expect(warpStates.get('straddler')).toEqual(initialWarp);
        expect(warpStates.has(rightClipId)).toBe(false);

        transaction.redo();

        expect(getEnvelope('straddler')).toEqual(leftEnvelope);
        expect(warpStates.get('straddler')).toEqual({
            ...initialWarp,
            markers: [{ id: 'warp-before', originalBeat: 1, warpedBeat: 1, origin: 'user', locked: false }],
        });
        expect(getEnvelope(rightClipId)).toEqual(rightEnvelope);
        expect(warpStates.get(rightClipId)).toEqual({
            ...initialWarp,
            markers: [{ id: 'warp-after', originalBeat: 8, warpedBeat: 8.5, origin: 'user', locked: false }],
        });
        expect(getAutomationLanes().find((lane) => lane.clipId === 'straddler')?.points).toEqual(initialLane.points);
        expect(
            getAutomationLanes()
                .find((lane) => lane.clipId === rightClipId)
                ?.points.map((p) => p.beat)
        ).toEqual([8, 14]);
    });
});
