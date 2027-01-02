import { describe, it, expect, vi, beforeEach } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTakeLane } from '../../../models/TakeLane';
import { type TakeLaneStoreState } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { addTake } from '../addTake';
import { addTakeLane } from '../addTakeLane';
import { flattenComp } from '../flattenComp';
import { removeCompRegion } from '../removeCompRegion';
import { selectTake } from '../selectTake';
import { setCompRegion } from '../setCompRegion';

const { executeUserAppActionMock, pushUndoEntryMock, takeLaneStoreMock } = vi.hoisted(() => ({
    executeUserAppActionMock: vi.fn(),
    pushUndoEntryMock: vi.fn(),
    takeLaneStoreMock: {
        value: null as TakeLaneStoreState | null,
        set: vi.fn<(value: TakeLaneStoreState | null) => void>((value) => {
            takeLaneStoreMock.value = value;
        }),
    },
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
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
    executeUserAppAction: executeUserAppActionMock,
    pushUndoEntry: pushUndoEntryMock,
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
}));

vi.mock('../../../stores/takeLaneStore', () => ({
    takeLaneStore: takeLaneStoreMock,
}));

describe('comping undo entries', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('addTake pushes undo with the take name', () => {
        const lane = createTakeLane('t1');
        takeLaneStoreMock.value = { lanes: [lane] };
        addTake('t1', 'clip-1', 'Take A', 0, 4);
        expect(pushUndoEntryMock).toHaveBeenCalledTimes(1);
        expect(pushUndoEntryMock.mock.calls[0]![0]).toBe('Add take: Take A');
    });

    it('addTakeLane skips undo when the lane already exists', () => {
        const lane = createTakeLane('t1');
        takeLaneStoreMock.value = { lanes: [lane] };
        addTakeLane('t1');
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('addTakeLane pushes undo on creation', () => {
        takeLaneStoreMock.value = { lanes: [] };
        addTakeLane('t1');
        expect(pushUndoEntryMock).toHaveBeenCalledTimes(1);
        expect(pushUndoEntryMock.mock.calls[0]![0]).toBe('Add take lane');
    });

    it('selectTake dispatches the guarded selection action instead of pushing a callback undo entry (#4072)', async () => {
        const lane = createTakeLane('t1');
        const take = { id: 'tk', clipId: 'c', name: 'n', startBeat: 0, endBeat: 1, selected: true };
        takeLaneStoreMock.value = { lanes: [{ ...lane, takes: [take] }] };

        await selectTake('t1', 'tk');

        expect(executeUserAppActionMock).toHaveBeenCalledWith({
            type: 'selectTake',
            payload: { trackId: 't1', takeId: 'tk' },
        });
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('setCompRegion skips action dispatch when no lane matches the track', () => {
        takeLaneStoreMock.value = { lanes: [] };
        setCompRegion('missing', { startBeat: 0, endBeat: 4, takeId: 'x' });
        expect(executeUserAppActionMock).not.toHaveBeenCalled();
    });

    it('setCompRegion delegates valid undo ownership to Command', () => {
        const lane = createTakeLane('t1');
        lane.takes = [{ id: 'x', clipId: 'clip-x', name: 'X', startBeat: 0, endBeat: 4, selected: true }];
        takeLaneStoreMock.value = { lanes: [lane] };
        setCompRegion('t1', { startBeat: 0, endBeat: 4, takeId: 'x' });
        expect(executeUserAppActionMock).toHaveBeenCalledWith({
            type: 'setCompRegion',
            payload: { trackId: 't1', startBeat: 0, endBeat: 4, takeId: 'x' },
        });
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('removeCompRegion skips undo when no matching region exists', () => {
        const lane = createTakeLane('t1');
        takeLaneStoreMock.value = { lanes: [lane] };
        removeCompRegion('t1', 0);
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('removeCompRegion delegates serializable Undo ownership to Command', () => {
        const lane = createTakeLane('t1');
        const region = { startBeat: 0, endBeat: 4, takeId: 'x' };
        const take = { id: 'x', clipId: 'clip-x', name: 'X', startBeat: 0, endBeat: 4, selected: true };
        takeLaneStoreMock.value = { lanes: [{ ...lane, takes: [take], activeCompRegions: [region] }] };
        trackStore.set({
            tracks: [TrackDummy.create({ id: 't1', clips: [ClipDummy.create({ id: 'clip-x', trackId: 't1' })] })],
            selectedTrackId: 't1',
            ghostClips: [],
        });
        removeCompRegion('t1', 0);
        expect(executeUserAppActionMock).toHaveBeenCalledWith({
            type: 'removeCompRegion',
            payload: { trackId: 't1', startBeat: 0 },
        });
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('flattenComp pushes a single undo entry covering the whole lane removal', () => {
        const laneA = createTakeLane('t1');
        const laneB = createTakeLane('t2');
        takeLaneStoreMock.value = { lanes: [laneA, laneB] };
        // Flatten reads the track to materialise the comp programme onto it;
        // a lane selecting nothing takes the lane-only route either way.
        trackStore.set({
            tracks: [TrackDummy.create({ id: 't1', clips: [] })],
            selectedTrackId: 't1',
            ghostClips: [],
        });
        flattenComp('t1');
        expect(pushUndoEntryMock).toHaveBeenCalledTimes(1);
        expect(pushUndoEntryMock.mock.calls[0]![0]).toBe('Flatten comp');

        const [, undoFn] = pushUndoEntryMock.mock.calls[0]!;
        (undoFn as () => void)();
        const restoredArgs = takeLaneStoreMock.set.mock.lastCall?.[0];
        expect(restoredArgs?.lanes).toHaveLength(2);
    });
});
