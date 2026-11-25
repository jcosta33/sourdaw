import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { type Take } from '../../../models/TakeLane';
import { takeLaneStore } from '../../../stores/takeLaneStore';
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

function seedLane(): void {
    takeLaneStore.set({
        lanes: [
            {
                id: 'lane',
                trackId: 'track',
                activeCompRegions: [],
                takes: [take('a', true), take('b', false), take('c', false)],
            },
        ],
    });
    flushAutomergeStorageWrites();
}

function selectedTakeId(): string | undefined {
    return takeLaneStore.value?.lanes[0]?.takes.find((candidate) => candidate.selected)?.id;
}

const selectB: AppAction = { type: 'selectTake', payload: { trackId: 'track', takeId: 'b' } };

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

describe('selectTake compensation guard', () => {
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

    it('commits in an atomic compensated batch and undo restores the exact prior lane', async () => {
        registerHandlers(false);
        seedLane();
        const prior = structuredClone(takeLaneStore.value);

        const result = await executeAppActionBatch([selectB], { source: 'prompt', requireCompensation: true });

        expect(result.status).toBe('committed');
        expect(selectedTakeId()).toBe('b');

        await undo();
        expect(takeLaneStore.value).toEqual(prior);
    });

    it('refuses the undo and keeps a foreign selection', async () => {
        registerHandlers(false);
        seedLane();
        await executeAppActionBatch([selectB], { source: 'prompt', requireCompensation: true });
        const foreign = takeLaneStore.value;
        if (!foreign) {
            throw new Error('Expected take lane state');
        }
        takeLaneStore.set({
            lanes: foreign.lanes.map((lane) => ({
                ...lane,
                takes: lane.takes.map((candidate) => ({ ...candidate, selected: candidate.id === 'c' })),
            })),
        });
        const notificationsBefore = notifications.length;

        await undo();

        expect(selectedTakeId()).toBe('c');
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
        expect(notifications.slice(notificationsBefore)).toEqual([
            expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
        ]);
    });

    it('redoes the new selection after an undo', async () => {
        registerHandlers(false);
        seedLane();
        await executeAppActionBatch([selectB], { source: 'prompt', requireCompensation: true });
        await undo();

        await redo();

        expect(selectedTakeId()).toBe('b');
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
    });

    it('undoes two selections of one lane back to the exact pre-batch lane', async () => {
        registerHandlers(false);
        seedLane();
        const prior = structuredClone(takeLaneStore.value);
        const selectC: AppAction = { type: 'selectTake', payload: { trackId: 'track', takeId: 'c' } };

        const result = await executeAppActionBatch([selectB, selectC], {
            source: 'prompt',
            requireCompensation: true,
            groupId: 'guard-batch',
            groupLabel: 'Guard batch',
        });

        expect(result.status).toBe('committed');
        expect(selectedTakeId()).toBe('c');

        await undo();
        expect(takeLaneStore.value).toEqual(prior);
    });

    it('stays refused when the recorded inverse carries no expected selection', async () => {
        registerHandlers(true);
        seedLane();
        const prior = structuredClone(takeLaneStore.value);

        const result = await executeAppActionBatch([selectB], { source: 'prompt', requireCompensation: true });

        expect(result).toMatchObject({ status: 'rejected', reason: compensationRefusal('selectTake') });
        expect(takeLaneStore.value).toEqual(prior);
    });
});
