import { describe, it, expect, beforeEach, vi } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTake, createTakeLane, type TakeLane } from '../../../models/TakeLane';
import { type TakeLaneStoreState, takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { addTake } from '../addTake';
import { addTakeLane } from '../addTakeLane';
import { flattenComp } from '../flattenComp';
import { removeCompRegion } from '../removeCompRegion';

type PushedUndoEntry = { label: string; undo: () => void; redo: () => void };

const mocks = vi.hoisted(() => ({
    takeLaneStoreValue: { value: null as TakeLaneStoreState | null },
    pushedUndoEntries: [] as PushedUndoEntry[],
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    resetActionReplayAuthority: () => {
        throw new Error('Unexpected replay-authority reset in this comping fixture');
    },
    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeAppAction: vi.fn(),
    executeUserAppAction: mocks.executeUserAppAction,
    pushUndoEntry: (label: string, undo: () => void, redo: () => void) => {
        mocks.pushedUndoEntries.push({ label, undo, redo });
    },
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
}));

vi.mock('../../../stores/takeLaneStore', () => ({
    takeLaneStore: {
        get value() {
            return mocks.takeLaneStoreValue.value;
        },
        // Assigning through the mock keeps the undo/redo closures reading the
        // same state the use cases wrote, like the real store.
        set: vi.fn((state: TakeLaneStoreState) => {
            mocks.takeLaneStoreValue.value = state;
        }),
    },
}));

function makeLane(trackId: string, withCompRegion = false): TakeLane {
    const lane = createTakeLane(trackId);
    const take = createTake(`clip-${trackId}`, `${trackId} take`, 0, 4);
    lane.takes = [{ ...take, selected: true }];
    if (withCompRegion) {
        lane.activeCompRegions = [{ startBeat: 0, endBeat: 4, takeId: take.id }];
    }
    return lane;
}

/** A lane with no comp selection: its removal takes the lane-only route. */
function makeUnselectedLane(trackId: string): TakeLane {
    const lane = makeLane(trackId);
    return { ...lane, takes: lane.takes.map((take) => ({ ...take, selected: false })) };
}

function seedLanes(lanes: readonly TakeLane[]): void {
    mocks.takeLaneStoreValue.value = { lanes: [...lanes] };
}

function getLane(trackId: string): TakeLane {
    const lane = mocks.takeLaneStoreValue.value?.lanes.find((candidate) => candidate.trackId === trackId);
    if (!lane) {
        throw new Error(`Expected a take lane for ${trackId}`);
    }
    return lane;
}

function laneOrder(): readonly string[] {
    const lanes = mocks.takeLaneStoreValue.value?.lanes;
    if (!lanes) {
        throw new Error('Expected the take-lane store to hold lanes');
    }
    return lanes.map((lane) => lane.trackId);
}

function lastEntry(): PushedUndoEntry {
    const entry = mocks.pushedUndoEntries.at(-1);
    if (!entry) {
        throw new Error('Expected a pushed undo entry');
    }
    return entry;
}

/** Applies a later edit to one lane, written straight to the store. Mirrors
 *  how lane mutations land without routing through the entry under test's own
 *  undo capture — exactly the interleaved state a whole-store snapshot replay
 *  erased (#4081, same shape as the #4072 spec). */
function editLaneLater(trackId: string, renamedTakeName: string): void {
    const state = mocks.takeLaneStoreValue.value;
    if (!state) {
        throw new Error('Expected store state before the later edit');
    }
    takeLaneStore.set({
        lanes: state.lanes.map((lane) => {
            if (lane.trackId !== trackId) {
                return lane;
            }
            return { ...lane, takes: lane.takes.map((take) => ({ ...take, name: renamedTakeName })) };
        }),
    });
}

describe('targeted take-lane undo entries (#4081)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneStoreValue.value = null;
        // The entries filter the takes they replay to those whose clips are still in
        // the project, so every case below needs the world its ids live in.
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 't1',
                    clips: ['clip-t1', 'clip-new'].map((id) => ClipDummy.create({ id, trackId: 't1' })),
                }),
                TrackDummy.create({ id: 't2', clips: [ClipDummy.create({ id: 'clip-t2', trackId: 't2' })] }),
                TrackDummy.create({ id: 't3', clips: [ClipDummy.create({ id: 'clip-t3', trackId: 't3' })] }),
            ],
            selectedTrackId: 't1',
            ghostClips: [],
        });
    });

    it('addTake undo removes only the added take and preserves later edits to another lane', () => {
        seedLanes([makeLane('t1'), makeLane('t2', true)]);

        addTake('t1', 'clip-new', 'New take', 4, 8);
        expect(getLane('t1').takes).toHaveLength(2);

        editLaneLater('t2', 'Renamed later');

        lastEntry().undo();
        expect(getLane('t1').takes).toHaveLength(1);
        expect(getLane('t1').takes[0]!.name).toBe('t1 take');
        expect(getLane('t2').takes[0]!.name).toBe('Renamed later');
        expect(getLane('t2').activeCompRegions).toHaveLength(1);

        lastEntry().redo();
        expect(getLane('t1').takes).toHaveLength(2);
        expect(getLane('t2').takes[0]!.name).toBe('Renamed later');
    });

    it('addTake undo preserves a later comp-region removal on the same lane', () => {
        seedLanes([makeLane('t1', true)]);

        addTake('t1', 'clip-new', 'New take', 4, 8);

        const state = mocks.takeLaneStoreValue.value;
        if (!state) {
            throw new Error('Expected store state after addTake');
        }
        takeLaneStore.set({
            lanes: state.lanes.map((lane) => (lane.trackId === 't1' ? { ...lane, activeCompRegions: [] } : lane)),
        });

        lastEntry().undo();
        expect(getLane('t1').takes).toHaveLength(1);
        expect(getLane('t1').activeCompRegions).toEqual([]);

        lastEntry().redo();
        expect(getLane('t1').takes).toHaveLength(2);
        expect(getLane('t1').activeCompRegions).toEqual([]);
    });

    it('addTakeLane undo removes only the added lane and preserves later edits to another lane', () => {
        seedLanes([makeLane('t1')]);

        addTakeLane('t2');
        expect(laneOrder()).toEqual(['t1', 't2']);

        editLaneLater('t1', 'Renamed later');

        lastEntry().undo();
        expect(laneOrder()).toEqual(['t1']);
        expect(getLane('t1').takes[0]!.name).toBe('Renamed later');

        lastEntry().redo();
        expect(laneOrder()).toEqual(['t1', 't2']);
        expect(getLane('t1').takes[0]!.name).toBe('Renamed later');
    });

    it('flattenComp undo restores the removed lane in its original position and preserves later edits elsewhere', () => {
        seedLanes([makeLane('t1'), makeLane('t2'), makeLane('t3')]);
        // Flatten reads the track to materialise the comp programme onto it;
        // a lane selecting nothing takes the lane-only route either way, which
        // is the route this test is about.
        trackStore.set({
            tracks: [TrackDummy.create({ id: 't2', clips: [] })],
            selectedTrackId: 't2',
            ghostClips: [],
        });

        flattenComp('t2');
        expect(laneOrder()).toEqual(['t1', 't3']);

        editLaneLater('t1', 'Renamed later');

        lastEntry().undo();
        expect(laneOrder()).toEqual(['t1', 't2', 't3']);
        expect(getLane('t1').takes[0]!.name).toBe('Renamed later');

        lastEntry().redo();
        expect(laneOrder()).toEqual(['t1', 't3']);
        expect(getLane('t1').takes[0]!.name).toBe('Renamed later');
    });

    it('flattenComp redo keeps a take authored after the undo on the lane it placed (#4556)', () => {
        // An unselected take leaves no comp programme, so flatten removes only the lane.
        seedLanes([makeUnselectedLane('t1')]);

        expect(flattenComp('t1')).toBe(true);
        expect(laneOrder()).toEqual([]);

        const flattenEntry = lastEntry();
        flattenEntry.undo();
        expect(getLane('t1').takes.map((take) => take.name)).toEqual(['t1 take']);

        // The projection shape the replay specs model: a take for another live clip,
        // written onto the lane the track owns — the one the undo just placed.
        addTake('t1', 'clip-new', 'New take', 4, 8);
        expect(getLane('t1').takes).toHaveLength(2);

        flattenEntry.redo();

        // The redo retires the captured take again, not the lane: the later take was
        // never anything this flatten retired, so the lane survives carrying it.
        expect(laneOrder()).toEqual(['t1']);
        expect(getLane('t1').takes.map((take) => take.name)).toEqual(['New take']);
    });

    it('removeCompRegion delegates its targeted Undo/Redo to the typed command', () => {
        const previousUndoCount = mocks.pushedUndoEntries.length;
        seedLanes([makeLane('t1', true), makeLane('t2', true)]);
        const before = structuredClone(mocks.takeLaneStoreValue.value);
        removeCompRegion('t1', 0);
        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'removeCompRegion',
            payload: { trackId: 't1', startBeat: 0 },
        });
        expect(mocks.pushedUndoEntries).toHaveLength(previousUndoCount);
        expect(mocks.takeLaneStoreValue.value).toEqual(before);
        // Real registered removal/Undo/Redo with later edits to another lane
        // is maintained in audioCompSourceInterval.integration.spec.ts.
    });

    it('does not replay a take back through the lane addition when its clip is gone', () => {
        seedLanes([]);
        addTakeLane('t1');
        const lane = getLane('t1');
        // A projection writes a take onto the very lane object the entry captured, with
        // no entry of its own, and the take's clip is not in the project.
        lane.takes.push(createTake('clip-gone', 'Projected take', 0, 4));
        mocks.takeLaneStoreValue.value = { lanes: [lane] };

        const entry = lastEntry();
        entry.undo();
        entry.redo();

        // The lane addition is the only entry that could replay the take, and it must
        // not: the lane comes back without it.
        expect(getLane('t1').takes).toEqual([]);
    });
});
