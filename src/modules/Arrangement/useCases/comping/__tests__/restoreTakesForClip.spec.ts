import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTake, createTakeLane, type TakeLane } from '../../../models/TakeLane';
import { type TakeLaneStoreState, takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { resolveClipsWithComping } from '../../resolveComping';
import { reKeyedTakeLaneOwnersMatchStore } from '../reKeyedTakeLaneOwnersMatchStore';
import { removeTakesForClips } from '../removeTakesForClips';
import { restoreTakesForClip } from '../restoreTakesForClip';
import { retiredTakeLaneOwnersMatchStore } from '../retiredTakeLaneOwnersMatchStore';

const mocks = vi.hoisted(() => ({
    takeLaneStoreValue: { value: null as TakeLaneStoreState | null },
}));

vi.mock('../../../stores/takeLaneStore', () => ({
    takeLaneStore: {
        get value() {
            return mocks.takeLaneStoreValue.value;
        },
        set: vi.fn((state: TakeLaneStoreState) => {
            mocks.takeLaneStoreValue.value = state;
        }),
    },
}));

function laneWithTakes(trackId: string, takes: TakeLane['takes']): TakeLane {
    return { ...createTakeLane(trackId), takes };
}

describe('restoreTakesForClip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneStoreValue.value = null;
        // The restore refuses a capture whose lane track or take clips have left the
        // project, so the cases below need the world those ids live in.
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 't1',
                    clips: ['c1', 'c2', 'c3'].map((id) => ClipDummy.create({ id, trackId: 't1' })),
                }),
                TrackDummy.create({ id: 't2', clips: [ClipDummy.create({ id: 'c9', trackId: 't2' })] }),
                TrackDummy.create({
                    id: 't3',
                    clips: ['c7', 'c8'].map((id) => ClipDummy.create({ id, trackId: 't3' })),
                }),
            ],
            selectedTrackId: 't1',
            ghostClips: [],
        });
    });

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('no-ops when the take-lane store is absent', () => {
        mocks.takeLaneStoreValue.value = null;

        restoreTakesForClip([
            {
                laneIndex: 0,
                lane: { id: 'lane-1', trackId: 't1', takes: [], activeCompRegions: [] },
            },
        ]);

        expect(takeLaneStore.set).not.toHaveBeenCalled();
    });

    it('no-ops when nothing was retired', () => {
        mocks.takeLaneStoreValue.value = { lanes: [] };

        restoreTakesForClip([]);

        expect(takeLaneStore.set).not.toHaveBeenCalled();
    });

    it.each([
        { name: 'omitted', retiredTakeIds: undefined },
        { name: 'empty', retiredTakeIds: [] },
        { name: 'unmatched', retiredTakeIds: ['not-captured'] },
    ])('admits legacy inert missing-host captures with $name retired ids', ({ retiredTakeIds }) => {
        const take = createTake('c1', 'Legacy take', 0, 4);
        const lane = { ...laneWithTakes('missing-recording-host', [take]), id: 'legacy-lane' };
        const capture = [{ laneIndex: 0, lane, retiredTakeIds }];
        mocks.takeLaneStoreValue.value = { lanes: [] };

        expect(retiredTakeLaneOwnersMatchStore(capture)).toBe(true);
        restoreTakesForClip(capture);
        expect(takeLaneStore.set).not.toHaveBeenCalled();

        mocks.takeLaneStoreValue.value = { lanes: [{ ...lane, trackId: 't2', takes: [] }] };
        expect(retiredTakeLaneOwnersMatchStore(capture)).toBe(false);
        expect(takeLaneStore.set).not.toHaveBeenCalled();
    });

    it('admits an absent captured lane or a new lane for its track, but refuses a foreign reuse of its id', () => {
        const capture = [
            { laneIndex: 0, lane: { id: 'captured-lane', trackId: 't1', takes: [], activeCompRegions: [] } },
        ];
        mocks.takeLaneStoreValue.value = { lanes: [] };
        expect(retiredTakeLaneOwnersMatchStore(capture)).toBe(true);
        const replacement = { id: 'replacement-lane', trackId: 't1', takes: [], activeCompRegions: [] };
        mocks.takeLaneStoreValue.value = { lanes: [replacement] };
        expect(retiredTakeLaneOwnersMatchStore(capture)).toBe(true);
        mocks.takeLaneStoreValue.value = {
            lanes: [replacement, { ...replacement, id: 'captured-lane', trackId: 't2' }],
        };
        expect(retiredTakeLaneOwnersMatchStore(capture)).toBe(false);
        expect(takeLaneStore.set).not.toHaveBeenCalled();
    });

    it.each(['t1', 't2'])('refuses a retired take id occupied by another clip on %s', (trackId) => {
        const retired = { ...createTake('c1', 'Retired', 0, 4), id: 'retired-take' };
        const captured = { ...laneWithTakes('t1', [retired]), id: 'captured-lane' };
        const peer = { ...retired, clipId: trackId === 't1' ? 'c2' : 'c9', selected: true };
        mocks.takeLaneStoreValue.value = { lanes: [{ ...laneWithTakes(trackId, [peer]), id: 'peer-lane' }] };

        expect(retiredTakeLaneOwnersMatchStore([{ laneIndex: 0, lane: captured, retiredTakeIds: [retired.id] }])).toBe(
            false
        );
        expect(takeLaneStore.set).not.toHaveBeenCalled();
    });

    it('admits the same retired take owner in a replacement lane without claiming untouched captured takes', () => {
        const retired = { ...createTake('c1', 'Retired', 0, 4), id: 'retired-take' };
        const untouched = { ...createTake('c2', 'Untouched', 4, 8), id: 'untouched-take' };
        const captured = { ...laneWithTakes('t1', [retired, untouched]), id: 'captured-lane' };
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    ...laneWithTakes('t1', [{ ...retired, name: 'Later name', selected: true }]),
                    id: 'replacement-lane',
                },
                laneWithTakes('t2', [{ ...untouched, clipId: 'c9' }]),
            ],
        };

        expect(retiredTakeLaneOwnersMatchStore([{ laneIndex: 0, lane: captured, retiredTakeIds: [retired.id] }])).toBe(
            true
        );
        expect(takeLaneStore.set).not.toHaveBeenCalled();
    });

    it.each(['apply', 'restore'] as const)(
        'authenticates the %s source take owner and reserves minted target ids globally',
        (direction) => {
            const before = { ...createTake('c1', 'Before', 0, 4), id: 'moved-take' };
            const after = { ...before, clipId: 'c2', startBeat: 4, endBeat: 8 };
            const minted = { ...createTake('c3', 'Minted', 8, 12), id: 'minted-take' };
            const transition = {
                laneId: 'captured-lane',
                trackId: 't1',
                takesBefore: [before],
                takesAfter: [after, minted],
                regionsBefore: [],
                regionsAfter: [],
            };
            const source = direction === 'apply' ? before : after;
            mocks.takeLaneStoreValue.value = {
                lanes: [{ ...laneWithTakes('t1', [{ ...source, selected: true }]), id: 'replacement-lane' }],
            };
            expect(reKeyedTakeLaneOwnersMatchStore([transition], direction)).toBe(true);

            mocks.takeLaneStoreValue.value.lanes[0]!.takes[0] = direction === 'apply' ? after : before;
            expect(reKeyedTakeLaneOwnersMatchStore([transition], direction)).toBe(false);

            mocks.takeLaneStoreValue.value.lanes[0]!.takes[0] = source;
            mocks.takeLaneStoreValue.value.lanes.push(laneWithTakes('t2', [{ ...minted, clipId: 'c9' }]));
            expect(reKeyedTakeLaneOwnersMatchStore([transition], direction)).toBe(false);
            expect(takeLaneStore.set).not.toHaveBeenCalled();
        }
    );

    it.each(['apply', 'restore'] as const)(
        'authenticates changed and deleted source comp regions on the %s leg while their take remains live',
        (direction) => {
            const before = { ...createTake('c1', 'Before', 0, 4), id: 'owned-take' };
            const after = { ...before, clipId: 'c2', startBeat: 4, endBeat: 8 };
            const beforeRegion = { startBeat: 0, endBeat: 4, takeId: before.id };
            const afterRegion = { startBeat: 4, endBeat: 8, takeId: before.id };
            const transition = {
                laneId: 'captured-lane',
                trackId: 't1',
                takesBefore: [before],
                takesAfter: [after],
                regionsBefore: [beforeRegion],
                regionsAfter: [afterRegion],
            };
            const source = direction === 'apply' ? before : after;
            const sourceRegion = direction === 'apply' ? beforeRegion : afterRegion;
            const live = {
                ...laneWithTakes('t1', [{ ...source, selected: true }]),
                id: 'replacement-lane',
                activeCompRegions: [sourceRegion],
            };
            mocks.takeLaneStoreValue.value = { lanes: [live] };
            expect(reKeyedTakeLaneOwnersMatchStore([transition], direction)).toBe(true);
            live.activeCompRegions = [{ ...sourceRegion, startBeat: sourceRegion.startBeat + 1 }];
            expect(reKeyedTakeLaneOwnersMatchStore([transition], direction)).toBe(false);
            live.activeCompRegions = [];
            expect(reKeyedTakeLaneOwnersMatchStore([transition], direction)).toBe(false);
            // Missing-owner recovery stays distinct from deleting a region on a live owner.
            live.takes = [];
            expect(reKeyedTakeLaneOwnersMatchStore([transition], direction)).toBe(true);
            expect(takeLaneStore.set).not.toHaveBeenCalled();
        }
    );

    it('re-inserts a lane retired whole at the index it held', () => {
        const firstLane = laneWithTakes('t2', [createTake('c9', 'First survivor', 0, 4)]);
        const secondLane = laneWithTakes('t3', [createTake('c8', 'Second survivor', 0, 4)]);
        mocks.takeLaneStoreValue.value = { lanes: [firstLane, secondLane] };
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const retiredLane = laneWithTakes('t1', [retiredTake]);

        // The retired lane held index 1, between two lanes that outlive it: an
        // insertion anywhere else puts it back in a place it never occupied.
        restoreTakesForClip([{ laneIndex: 1, lane: retiredLane, retiredTakeIds: [retiredTake.id] }]);

        expect(takeLaneStore.set).toHaveBeenCalledTimes(1);
        expect(mocks.takeLaneStoreValue.value?.lanes.map((lane) => lane.id)).toEqual([
            firstLane.id,
            retiredLane.id,
            secondLane.id,
        ]);
        expect(mocks.takeLaneStoreValue.value?.lanes[1]?.takes.map((take) => take.id)).toEqual([retiredTake.id]);
    });

    it('inserts a lane whose captured index is past the surviving lanes at the end', () => {
        const firstLane = laneWithTakes('t2', [createTake('c9', 'First survivor', 0, 4)]);
        const secondLane = laneWithTakes('t3', [createTake('c8', 'Second survivor', 0, 4)]);
        mocks.takeLaneStoreValue.value = { lanes: [firstLane, secondLane] };
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const retiredLane = laneWithTakes('t1', [retiredTake]);

        // Index 3 no longer exists — the lanes that followed the retired one are
        // gone too — so the capture's index has to clamp to the end, not to the
        // last existing lane.
        restoreTakesForClip([{ laneIndex: 3, lane: retiredLane, retiredTakeIds: [retiredTake.id] }]);

        expect(mocks.takeLaneStoreValue.value?.lanes.map((lane) => lane.id)).toEqual([
            firstLane.id,
            secondLane.id,
            retiredLane.id,
        ]);
    });

    it("drops a take whose clip only the active alternative's stale stored copy still names", () => {
        // `x` was deleted from t1's main row after the last alternative switch, so
        // the active alternative's stored copy still names it; `y` lives in an
        // inactive alternative, which the track holds now.
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 't1',
                    clips: [ClipDummy.create({ id: 'c1', trackId: 't1' })],
                    activeAlternativeId: 'alt-1',
                    alternatives: [
                        {
                            id: 'alt-1',
                            name: 'Alternative 1',
                            clips: ['c1', 'x'].map((id) => ClipDummy.create({ id, trackId: 't1' })),
                        },
                        {
                            id: 'alt-2',
                            name: 'Alternative 2',
                            clips: [ClipDummy.create({ id: 'y', trackId: 't1' })],
                        },
                    ],
                }),
            ],
            selectedTrackId: 't1',
            ghostClips: [],
        });
        mocks.takeLaneStoreValue.value = { lanes: [] };
        const staleTake = createTake('x', 'Deleted from the main row', 0, 4);
        const inactiveTake = createTake('y', 'Held by an inactive alternative', 4, 8);
        const retiredLane = laneWithTakes('t1', [staleTake, inactiveTake]);

        restoreTakesForClip([{ laneIndex: 0, lane: retiredLane, retiredTakeIds: [staleTake.id, inactiveTake.id] }]);

        expect(mocks.takeLaneStoreValue.value?.lanes[0]?.takes.map((take) => take.id)).toEqual([inactiveTake.id]);
    });

    it('re-adds the retired take onto a lane thinned by the removal', () => {
        const take = createTake('c1', 'Retired take', 0, 4);
        const survivorTake = createTake('c2', 'Survivor', 4, 8);
        // The post-removal lane kept a take for another clip; the captured lane
        // is the same lane's pre-removal state with both takes and comp regions.
        const survivingLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [survivorTake],
        };
        const thinnedLane: TakeLane = {
            ...survivingLane,
            takes: [take, survivorTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: take.id }],
        };
        mocks.takeLaneStoreValue.value = { lanes: [survivingLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: thinnedLane, retiredTakeIds: [take.id] }]);

        expect(takeLaneStore.set).toHaveBeenCalledTimes(1);
        const restored = mocks.takeLaneStoreValue.value?.lanes[0];
        expect(restored?.takes.map((candidate) => candidate.id)).toEqual(
            thinnedLane.takes.map((candidate) => candidate.id)
        );
        expect(restored?.activeCompRegions).toEqual(thinnedLane.activeCompRegions);
    });

    it('leaves lanes the removal never touched untouched', () => {
        const untouchedLane = laneWithTakes('t3', [createTake('c7', 'Untouched', 0, 4)]);
        const retiredLane = laneWithTakes('t1', [createTake('c1', 'Retired', 0, 4)]);
        mocks.takeLaneStoreValue.value = { lanes: [untouchedLane, retiredLane] };

        restoreTakesForClip([{ laneIndex: 1, lane: retiredLane }]);

        const lanes = mocks.takeLaneStoreValue.value?.lanes;
        expect(lanes?.map((lane) => lane.id)).toEqual([untouchedLane.id, retiredLane.id]);
        expect(lanes?.[0]).toBe(untouchedLane);
    });

    it('does not duplicate a lane that is already present', () => {
        const retiredLane = laneWithTakes('t1', [createTake('c1', 'Retired', 0, 4)]);
        mocks.takeLaneStoreValue.value = { lanes: [retiredLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: retiredLane }]);

        expect(mocks.takeLaneStoreValue.value?.lanes).toHaveLength(1);
    });

    it('keeps a take that arrived after the removal was captured', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const survivorTake = createTake('c2', 'Survivor', 4, 8);
        const capturedLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake, survivorTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: retiredTake.id }],
        };
        // A collaborator's projection added a take for the surviving clip while the
        // capture was absent; no local undo entry exists for it.
        const projectedTake = createTake('c2', 'Projected', 8, 12);
        const liveLane: TakeLane = {
            ...capturedLane,
            takes: [survivorTake, projectedTake],
            activeCompRegions: [],
        };
        mocks.takeLaneStoreValue.value = { lanes: [liveLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        const restored = mocks.takeLaneStoreValue.value?.lanes[0];
        expect(restored?.takes.map((take) => take.id)).toEqual([retiredTake.id, survivorTake.id, projectedTake.id]);
        expect(restored?.activeCompRegions).toEqual([{ startBeat: 0, endBeat: 4, takeId: retiredTake.id }]);
    });

    it.each(['selected', 'unselected', 'absent'] as const)(
        'restores a selected take with the live lane %s and preserves placed source fields',
        (resident) => {
            const retiredTake = {
                ...createTake('c1', 'Retired selected pass', 0, 4, 8),
                selected: true,
                passAnchorSeconds: 4,
                passDepthSeconds: 2,
            };
            const survivor = { ...createTake('c2', 'Later choice', 4, 8), selected: resident === 'selected' };
            const captured = laneWithTakes('t1', [retiredTake]);
            mocks.takeLaneStoreValue.value = {
                lanes: resident === 'absent' ? [] : [{ ...captured, takes: [survivor] }],
            };

            restoreTakesForClip([{ laneIndex: 0, lane: captured, retiredTakeIds: [retiredTake.id] }]);

            const expectedRetired = { ...retiredTake, selected: resident !== 'selected' };
            const expectedTakes = resident === 'absent' ? [expectedRetired] : [expectedRetired, survivor];
            expect(mocks.takeLaneStoreValue.value?.lanes[0]?.takes).toEqual(expectedTakes);
            expect(mocks.takeLaneStoreValue.value?.lanes[0]?.takes.filter((take) => take.selected)).toHaveLength(1);
        }
    );

    it.each(['surviving sibling', 'absent lane'] as const)(
        'restores every selected split fragment and its programme after undoing a half deletion (%s)',
        (liveShape) => {
            const left = {
                ...createTake('c1', 'Promoted', 0, 4),
                id: 'promoted-take',
                selected: true,
                sourceOffsetBeats: 4,
            };
            const right = {
                ...createTake('c2', 'Promoted', 4, 8),
                id: 'promoted-take:time-delete-right:4:4',
                selected: true,
                sourceOffsetBeats: 4,
            };
            const capturedLane = laneWithTakes('t1', [left, right]);
            const clips = [
                ClipDummy.create({
                    id: 'c1',
                    trackId: 't1',
                    type: 'audio',
                    startBeat: 0,
                    endBeat: 4,
                    audioBufferId: 'b1',
                }),
                ClipDummy.create({
                    id: 'c2',
                    trackId: 't1',
                    type: 'audio',
                    startBeat: 4,
                    endBeat: 8,
                    audioBufferId: 'b2',
                }),
            ];
            mocks.takeLaneStoreValue.value = { lanes: [capturedLane] };
            const programmeBeforeRemoval = resolveClipsWithComping('t1', clips);

            const capture =
                liveShape === 'surviving sibling' ? removeTakesForClips(['c2']) : removeTakesForClips(['c1', 'c2']);
            const remainingTakeIds = mocks.takeLaneStoreValue.value?.lanes.flatMap((lane) =>
                lane.takes.map((take) => take.id)
            );
            expect(remainingTakeIds).toEqual(liveShape === 'absent lane' ? [] : [left.id]);

            restoreTakesForClip(capture);

            const restored = mocks.takeLaneStoreValue.value?.lanes[0];
            expect(restored?.takes.filter((take) => take.selected).map((take) => take.id)).toEqual([left.id, right.id]);
            expect(resolveClipsWithComping('t1', clips)).toEqual(programmeBeforeRemoval);
        }
    );

    it.each([
        {
            scenario: 'selects a captured-unselected fragment beside a selected live sibling',
            liveLeftSelected: true,
            capturedRightSelected: false,
            retireBoth: false,
            expectedSelectedIds: ['promoted-take', 'promoted-take:time-delete-right:4:4'],
        },
        {
            scenario: 'keeps a captured-selected fragment unselected beside an unselected live sibling',
            liveLeftSelected: false,
            capturedRightSelected: true,
            retireBoth: false,
            expectedSelectedIds: [],
        },
        {
            scenario: 'restores a captured-selected fragment when no live selection remains',
            liveLeftSelected: false,
            capturedRightSelected: true,
            retireBoth: true,
            expectedSelectedIds: ['promoted-take:time-delete-right:4:4'],
        },
    ])(
        'uses the live split sibling selection: $scenario',
        ({ liveLeftSelected, capturedRightSelected, retireBoth, expectedSelectedIds }) => {
            const left = {
                ...createTake('c1', 'Promoted', 0, 4),
                id: 'promoted-take',
                selected: liveLeftSelected,
            };
            const right = {
                ...createTake('c2', 'Promoted', 4, 8),
                id: 'promoted-take:time-delete-right:4:4',
                selected: capturedRightSelected,
            };
            const capturedLane = laneWithTakes('t1', [left, right]);
            mocks.takeLaneStoreValue.value = { lanes: [capturedLane] };

            const capture = removeTakesForClips(retireBoth ? ['c1', 'c2'] : ['c2']);
            restoreTakesForClip(capture);

            const restored = mocks.takeLaneStoreValue.value?.lanes[0];
            expect(restored?.takes.filter((take) => take.selected).map((take) => take.id)).toEqual(expectedSelectedIds);
        }
    );

    it('merges a retired lane into the track lane instead of leaving two lanes for one track', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const capturedLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake],
            activeCompRegions: [],
        };
        // A lane for the same track appeared while the captured lane was absent.
        const projectedTake = createTake('c3', 'Projected', 0, 4);
        const trackLane: TakeLane = { ...createTakeLane('t1'), takes: [projectedTake], activeCompRegions: [] };
        mocks.takeLaneStoreValue.value = { lanes: [trackLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        const lanes = mocks.takeLaneStoreValue.value?.lanes;
        expect(lanes).toHaveLength(1);
        expect(lanes?.[0]?.trackId).toBe('t1');
        expect(lanes?.[0]?.takes.map((take) => take.id)).toEqual([retiredTake.id, projectedTake.id]);
    });

    it('does not resurrect a captured take that left the lane for another reason', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const survivorTake = createTake('c2', 'Survivor', 4, 8);
        mocks.takeLaneStoreValue.value = {
            lanes: [{ ...createTakeLane('t1'), takes: [retiredTake, survivorTake], activeCompRegions: [] }],
        };

        const capture = removeTakesForClips(['c1']);
        // A later write with no local undo entry deletes the surviving take too.
        const afterRemoval = mocks.takeLaneStoreValue.value;
        if (!afterRemoval) {
            throw new Error('expected the post-removal take-lane state');
        }
        mocks.takeLaneStoreValue.value = {
            lanes: afterRemoval.lanes.map((lane) => ({ ...lane, takes: [] })),
        };

        restoreTakesForClip(capture);

        // Only the take the removal retired comes back; the survivor left for a
        // reason this removal never recorded, so it stays gone.
        expect(mocks.takeLaneStoreValue.value?.lanes[0]?.takes.map((take) => take.id)).toEqual([retiredTake.id]);
    });

    it('keeps the live copy of a captured take that was edited after the capture', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const capturedSurvivor = createTake('c2', 'Survivor', 4, 8);
        const capturedLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake, capturedSurvivor],
            activeCompRegions: [],
        };
        // The live lane holds the same take id edited after the capture — a distinct
        // object, so a restore that used the captured object would lose the edit.
        const liveLane: TakeLane = { ...capturedLane, takes: [{ ...capturedSurvivor, endBeat: 12 }] };
        mocks.takeLaneStoreValue.value = { lanes: [liveLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        const restored = mocks.takeLaneStoreValue.value?.lanes[0];
        expect(restored?.takes.map((take) => take.id)).toEqual([retiredTake.id, capturedSurvivor.id]);
        expect(restored?.takes.find((take) => take.id === capturedSurvivor.id)?.endBeat).toBe(12);
    });

    it('puts back a retired region when a projection already re-added its take', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const survivorTake = createTake('c2', 'Survivor', 4, 8);
        const capturedLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake, survivorTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: retiredTake.id }],
        };
        // A projection put the retired take back while the capture was absent — no local
        // undo entry records it — and left the region this removal deleted deleted.
        const liveLane: TakeLane = { ...capturedLane, takes: [retiredTake, survivorTake], activeCompRegions: [] };
        mocks.takeLaneStoreValue.value = { lanes: [liveLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        const restored = mocks.takeLaneStoreValue.value?.lanes[0];
        expect(restored?.takes.map((take) => take.id)).toEqual([retiredTake.id, survivorTake.id]);
        // The removal is what deleted this region, so the undo has to put it back even
        // though the take itself no longer needs re-adding.
        expect(restored?.activeCompRegions).toEqual([{ startBeat: 0, endBeat: 4, takeId: retiredTake.id }]);
    });

    it('does not re-add a captured region for a take this removal did not retire', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const survivorTake = createTake('c2', 'Survivor', 4, 8);
        const capturedLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake, survivorTake],
            activeCompRegions: [{ startBeat: 4, endBeat: 8, takeId: survivorTake.id }],
        };
        // The survivor's region was removed later; the removal dropped only the
        // retired take, so its region must not come back.
        const liveLane: TakeLane = { ...capturedLane, takes: [survivorTake], activeCompRegions: [] };
        mocks.takeLaneStoreValue.value = { lanes: [liveLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        const restored = mocks.takeLaneStoreValue.value?.lanes[0];
        expect(restored?.takes.map((take) => take.id)).toEqual([retiredTake.id, survivorTake.id]);
        expect(restored?.activeCompRegions).toEqual([]);
    });

    it('does not duplicate a captured region the live lane already holds', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const region = { startBeat: 0, endBeat: 4, takeId: retiredTake.id };
        const capturedLane: TakeLane = { ...createTakeLane('t1'), takes: [retiredTake], activeCompRegions: [region] };
        // The retired take left live, but its region was already put back by a later
        // write; the restore must not append a second copy.
        const liveLane: TakeLane = { ...capturedLane, takes: [], activeCompRegions: [region] };
        mocks.takeLaneStoreValue.value = { lanes: [liveLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        const restored = mocks.takeLaneStoreValue.value?.lanes[0];
        expect(restored?.takes.map((take) => take.id)).toEqual([retiredTake.id]);
        expect(restored?.activeCompRegions).toEqual([region]);
    });

    it('keeps a restored region that only touches a live one', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const survivorTake = createTake('c2', 'Survivor', 4, 8);
        const capturedLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake, survivorTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: retiredTake.id }],
        };
        // The live lane comps the survivor up to beat 4, where the restored region
        // ends. Touching is not overlapping — the same boundary the lane store's
        // own retention keeps — so both regions survive.
        const liveLane: TakeLane = {
            ...capturedLane,
            takes: [survivorTake],
            activeCompRegions: [{ startBeat: 4, endBeat: 8, takeId: survivorTake.id }],
        };
        mocks.takeLaneStoreValue.value = { lanes: [liveLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        const restored = mocks.takeLaneStoreValue.value?.lanes[0];
        expect(restored?.takes.map((take) => take.id)).toEqual([retiredTake.id, survivorTake.id]);
        expect(restored?.activeCompRegions).toEqual([
            { startBeat: 0, endBeat: 4, takeId: retiredTake.id },
            { startBeat: 4, endBeat: 8, takeId: survivorTake.id },
        ]);
    });

    it('drops the whole captured region on live overlap while preserving the later selection', () => {
        const retiredTake = { ...createTake('c1', 'Retired', 0, 4), selected: true };
        const survivor = { ...createTake('c2', 'Later choice', 0, 4), selected: true };
        const captured: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: retiredTake.id }],
        };
        const liveRegion = { startBeat: 1, endBeat: 2, takeId: survivor.id };
        mocks.takeLaneStoreValue.value = {
            lanes: [{ ...captured, takes: [survivor], activeCompRegions: [liveRegion] }],
        };

        restoreTakesForClip([{ laneIndex: 0, lane: captured, retiredTakeIds: [retiredTake.id] }]);

        expect(mocks.takeLaneStoreValue.value?.lanes[0]).toEqual({
            ...captured,
            takes: [{ ...retiredTake, selected: false }, survivor],
            activeCompRegions: [liveRegion],
        });
    });

    it('orders the restored regions by beat with the ones already live', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const survivorTake = createTake('c2', 'Survivor', 8, 12);
        const capturedLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake, survivorTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: retiredTake.id }],
        };
        // The live lane keeps a later region; the restored earlier one sorts before it.
        const liveLane: TakeLane = {
            ...capturedLane,
            takes: [survivorTake],
            activeCompRegions: [{ startBeat: 8, endBeat: 12, takeId: survivorTake.id }],
        };
        mocks.takeLaneStoreValue.value = { lanes: [liveLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        expect(mocks.takeLaneStoreValue.value?.lanes[0]?.activeCompRegions.map((region) => region.startBeat)).toEqual([
            0, 8,
        ]);
    });

    it('writes nothing when the live lane already holds everything the capture would re-add', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const region = { startBeat: 0, endBeat: 4, takeId: retiredTake.id };
        const capturedLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake],
            activeCompRegions: [region],
        };
        // A projection already put the retired take and its region back.
        const liveLane: TakeLane = {
            ...capturedLane,
            takes: [retiredTake],
            activeCompRegions: [region],
        };
        mocks.takeLaneStoreValue.value = { lanes: [liveLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        expect(takeLaneStore.set).not.toHaveBeenCalled();
    });

    it('does not resurrect a non-retired take when the captured lane is absent from live', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const survivorTake = createTake('c2', 'Survivor', 4, 8);
        mocks.takeLaneStoreValue.value = {
            lanes: [{ ...createTakeLane('t1'), takes: [retiredTake, survivorTake], activeCompRegions: [] }],
        };

        const capture = removeTakesForClips(['c1']);
        // A later projection write removes the whole lane, so the insertion path runs.
        mocks.takeLaneStoreValue.value = { lanes: [] };

        restoreTakesForClip(capture);

        const lanes = mocks.takeLaneStoreValue.value?.lanes;
        expect(lanes).toHaveLength(1);
        expect(lanes?.[0]?.takes.map((take) => take.id)).toEqual([retiredTake.id]);
    });

    it('re-adds nothing when the capture carries no retired take ids', () => {
        const capturedTake = createTake('c1', 'Captured', 0, 4);
        const capturedLane = laneWithTakes('t1', [capturedTake]);
        // The live lane is the track's, but the captured take is not in it, and the
        // capture records no retired ids (an entry persisted before the field existed).
        const liveLane = laneWithTakes('t1', []);
        mocks.takeLaneStoreValue.value = { lanes: [liveLane] };

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane }]);

        expect(takeLaneStore.set).not.toHaveBeenCalled();
        expect(mocks.takeLaneStoreValue.value?.lanes[0]?.takes).toEqual([]);
    });

    it('does not insert a lane whose track is gone, even when its take clip is live', () => {
        // The lane's own track left the project while its take's clip moved to a track
        // that is still there, so only the lane's missing host can refuse this capture.
        const retiredTake = createTake('c9', 'Retired elsewhere', 0, 4);
        const capturedLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: retiredTake.id }],
        };
        mocks.takeLaneStoreValue.value = { lanes: [] };
        trackStore.set({
            tracks: [TrackDummy.create({ id: 't2', clips: [ClipDummy.create({ id: 'c9', trackId: 't2' })] })],
            selectedTrackId: 't2',
            ghostClips: [],
        });

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        expect(takeLaneStore.set).not.toHaveBeenCalled();
        expect(mocks.takeLaneStoreValue.value?.lanes).toEqual([]);
    });

    it('does not re-add a retired take whose clip is gone', () => {
        const retiredTake = createTake('c1', 'Retired', 0, 4);
        const survivingTake = createTake('c2', 'Survivor', 4, 8);
        const capturedLane: TakeLane = {
            ...createTakeLane('t1'),
            takes: [retiredTake, survivingTake],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: retiredTake.id }],
        };
        const liveLane: TakeLane = { ...createTakeLane('t1'), takes: [survivingTake], activeCompRegions: [] };
        mocks.takeLaneStoreValue.value = { lanes: [liveLane] };
        // The retired take's clip left the project; the track itself is still there.
        trackStore.set({
            tracks: [TrackDummy.create({ id: 't1', clips: [ClipDummy.create({ id: 'c2', trackId: 't1' })] })],
            selectedTrackId: 't1',
            ghostClips: [],
        });

        restoreTakesForClip([{ laneIndex: 0, lane: capturedLane, retiredTakeIds: [retiredTake.id] }]);

        expect(takeLaneStore.set).not.toHaveBeenCalled();
        expect(mocks.takeLaneStoreValue.value?.lanes[0]?.takes.map((take) => take.id)).toEqual([survivingTake.id]);
    });
});
