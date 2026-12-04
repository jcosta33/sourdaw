import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppActionBatch,
    getMacroHandlers,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Take } from '../../../models/TakeLane';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const compensationRefusal = (type: string) => `Action compensation is not guarded inside an atomic batch: ${type}`;

function take(id: string, selected: boolean): Take {
    return { id, clipId: `clip-${id}`, name: id, startBeat: 0, endBeat: 4, selected };
}

function seedLanes(): void {
    takeLaneStore.set({
        lanes: [
            {
                id: 'lane',
                trackId: 'track',
                activeCompRegions: [],
                takes: [take('a', true), take('b', false), take('c', false)],
            },
            {
                id: 'lane-two',
                trackId: 'track-two',
                activeCompRegions: [],
                takes: [take('x', true), take('y', false)],
            },
        ],
    });
    flushAutomergeStorageWrites();
}

function selectedTakeId(trackId = 'track'): string | undefined {
    return takeLaneStore.value?.lanes.find((lane) => lane.trackId === trackId)?.takes.find((item) => item.selected)?.id;
}

const select = (takeId: string, trackId = 'track'): AppAction => ({ type: 'selectTake', payload: { trackId, takeId } });

const ATOMIC_OPTIONS = {
    source: 'prompt',
    requireCompensation: true,
    groupId: 'select-take-batch',
    groupLabel: 'Select take batch',
} as const;
const PLAIN_OPTIONS = { source: 'prompt' } as const;
const MODES = [
    { mode: 'atomic', options: ATOMIC_OPTIONS, undoUnits: () => 1 },
    { mode: 'plain', options: PLAIN_OPTIONS, undoUnits: (batch: readonly AppAction[]) => batch.length },
] as const;

/*
 * The outcome table of a take selection (selectTake), one describe block per column:
 *
 * - a single action: admitted, undo and redo exact;
 * - an undo or redo after a peer selected another take of the lane: refused as a conflict, the peer's take kept;
 * - a batch of selections of one lane: admitted, exact;
 * - a batch of selections on different lanes: admitted, exact;
 * - each batch cell runs atomic (compensation required, one undo group) and plain (one undo entry per action).
 * A batch pairing a selection with another rewrite of its lane is refused in validate, see admitsBatchSelectTake.spec.ts.
 */
function registerHandlers(stripInverseExpectation: boolean): void {
    clearHandlerRegistry();
    const handlers = getArrangementHandlers();
    if (!stripInverseExpectation) {
        registerHandlerMap(handlers);
    } else {
        const original = handlers.selectTake;
        registerHandlerMap({
            ...handlers,
            selectTake: {
                ...original,
                describe: (action, context) => {
                    const description = original.describe(action, context);
                    const inverse = description.inverseAction;
                    if (inverse?.type !== 'selectTake') {
                        return description;
                    }
                    const { expectedSelectedTakeId: _removed, ...payload } = inverse.payload;
                    return { ...description, inverseAction: { ...inverse, payload } };
                },
            },
        });
    }
    registerHandlerMap(getMacroHandlers());
}

describe('selectTake admission and replay', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('select take compensation guard');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        takeLaneStore.set({ lanes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    async function undoAll(units: number): Promise<void> {
        for (let step = 0; step < units; step += 1) {
            await undo();
        }
    }

    async function redoAll(units: number): Promise<void> {
        for (let step = 0; step < units; step += 1) {
            await redo();
        }
    }

    function peerSelects(takeId: string): void {
        const current = takeLaneStore.value;
        if (!current) {
            throw new Error('Expected take lane state');
        }
        takeLaneStore.set({
            lanes: current.lanes.map((lane) => {
                if (lane.trackId !== 'track') {
                    return lane;
                }
                return { ...lane, takes: lane.takes.map((item) => ({ ...item, selected: item.id === takeId })) };
            }),
        });
    }

    describe('a single action', () => {
        it.each(MODES)('commits as a $mode batch and undoes and redoes exactly', async (mode) => {
            registerHandlers(false);
            seedLanes();
            const before = structuredClone(takeLaneStore.value);
            const batch = [select('b')];

            const result = await executeAppActionBatch(batch, mode.options);
            const after = structuredClone(takeLaneStore.value);
            await undoAll(mode.undoUnits(batch));
            const afterUndo = structuredClone(takeLaneStore.value);
            await redoAll(mode.undoUnits(batch));

            expect({ status: result.status, afterUndo, afterRedo: takeLaneStore.value }).toEqual({
                status: 'committed',
                afterUndo: before,
                afterRedo: after,
            });
            expect(selectedTakeId()).toBe('b');
        });
    });

    describe('an undo or redo after a peer changed the selection', () => {
        it('refuses the undo and keeps the peer take', async () => {
            registerHandlers(false);
            seedLanes();
            await executeAppActionBatch([select('b')], ATOMIC_OPTIONS);
            peerSelects('c');
            const notificationsBefore = notifications.length;

            await undo();

            expect(selectedTakeId()).toBe('c');
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(notifications.slice(notificationsBefore)).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });

        it('refuses the redo and keeps the peer take', async () => {
            registerHandlers(false);
            seedLanes();
            await executeAppActionBatch([select('b')], ATOMIC_OPTIONS);
            await undo();
            peerSelects('c');

            await redo();

            expect(selectedTakeId()).toBe('c');
            expect(undoStore.value?.future).toHaveLength(1);
        });

        it('refuses the whole grouped undo and restores nothing when a peer changed one of two lanes', async () => {
            registerHandlers(false);
            seedLanes();
            await executeAppActionBatch([select('b'), select('y', 'track-two')], ATOMIC_OPTIONS);
            peerSelects('c');

            await undo();

            expect({ one: selectedTakeId(), two: selectedTakeId('track-two') }).toEqual({ one: 'c', two: 'y' });
            expect(undoStore.value?.past).toHaveLength(2);
        });

        it('stays refused in an atomic batch when the recorded inverse carries no expected selection', async () => {
            registerHandlers(true);
            seedLanes();
            const prior = structuredClone(takeLaneStore.value);

            const result = await executeAppActionBatch([select('b')], ATOMIC_OPTIONS);

            expect(result).toMatchObject({ status: 'rejected', reason: compensationRefusal('selectTake') });
            expect(takeLaneStore.value).toEqual(prior);
        });
    });

    describe('a batch pairing a selection with a rewrite of the same comped lane', () => {
        const rewrite = (): AppAction => ({ type: 'removeCompRegion', payload: { trackId: 'audio', startBeat: 0 } });
        const compedLane = () => takeLaneStore.value?.lanes.find((lane) => lane.trackId === 'audio');

        beforeEach(() => {
            registerProjectSlotProjections();
            registerHandlers(false);
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            tempoMapStore.set({ changes: [] });
            const source = ClipDummy.create({
                id: 'source',
                trackId: 'audio',
                type: 'audio',
                startBeat: 0,
                endBeat: 8,
                audioBufferId: 'buffer',
            });
            trackStore.set({
                tracks: [TrackDummy.create({ id: 'audio', kind: 'audio', clips: [source] })],
                selectedTrackId: 'audio',
                ghostClips: [],
            });
            takeLaneStore.set({
                lanes: [
                    {
                        id: 'lane-audio',
                        trackId: 'audio',
                        takes: ['a', 'b'].map((id) => ({
                            id,
                            clipId: source.id,
                            name: id,
                            startBeat: 0,
                            endBeat: 8,
                            selected: id === 'a',
                        })),
                        activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'a' }],
                    },
                    {
                        id: 'lane-other',
                        trackId: 'other',
                        activeCompRegions: [],
                        takes: [take('x', true), take('y', false)],
                    },
                ],
            });
            flushAutomergeStorageWrites();
        });

        afterEach(() => {
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
            tempoMapStore.set({ changes: [] });
            transportStore.set(structuredClone(defaultTransportState));
        });

        it.each(MODES)('commits the $mode batch when the selection is of another lane', async (mode) => {
            const result = await executeAppActionBatch([select('y', 'other'), rewrite()], mode.options);

            expect({
                status: result.status,
                regions: compedLane()?.activeCompRegions,
                otherSelected: selectedTakeId('other'),
            }).toEqual({ status: 'committed', regions: [], otherSelected: 'y' });
        });

        it.each(MODES)('refuses the $mode batch with the lane unchanged and no undo entry', async (mode) => {
            const before = structuredClone(takeLaneStore.value);

            const result = await executeAppActionBatch([select('b', 'audio'), rewrite()], mode.options);

            expect({
                refused: result.status === 'rejected' || result.status === 'conflicted',
                lanes: takeLaneStore.value,
                selected: selectedTakeId('audio'),
                entries: undoStore.value?.past.length ?? 0,
            }).toEqual({ refused: true, lanes: before, selected: 'a', entries: 0 });
        });
    });

    describe.each([
        { name: 'two selections of one lane', batch: () => [select('b'), select('c')], final: ['c', 'x'] },
        { name: 'a selection and its reversal', batch: () => [select('b'), select('a')], final: ['a', 'x'] },
        {
            name: 'selections of two lanes',
            batch: () => [select('b'), select('y', 'track-two')],
            final: ['b', 'y'],
        },
        {
            name: 'two selections of one lane around one of another',
            batch: () => [select('b'), select('y', 'track-two'), select('c')],
            final: ['c', 'y'],
        },
    ])('a batch of $name', ({ batch, final }) => {
        it.each(MODES)('commits the $mode batch and undoes and redoes it exactly', async (mode) => {
            registerHandlers(false);
            seedLanes();
            const before = structuredClone(takeLaneStore.value);
            const actions = batch();

            const result = await executeAppActionBatch(actions, mode.options);
            const after = structuredClone(takeLaneStore.value);
            expect([selectedTakeId(), selectedTakeId('track-two')]).toEqual(final);
            await undoAll(mode.undoUnits(actions));
            const afterUndo = structuredClone(takeLaneStore.value);
            await redoAll(mode.undoUnits(actions));

            expect({ status: result.status, afterUndo, afterRedo: takeLaneStore.value }).toEqual({
                status: 'committed',
                afterUndo: before,
                afterRedo: after,
            });
        });
    });
});
