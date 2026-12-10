import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    isAppActionConflictError,
    redo,
    undo,
} from '#/modules/Command/useCases';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { defaultTransportState } from '../../../models/TransportState';
import { transportStore } from '../../../stores/transportStore';
import { getTransportHandlers } from '../../../useCases/getTransportHandlers';
import { handleSetCountInBars } from '../handleSetCountInBars';
import { handleSetPreRollBars } from '../handleSetPreRollBars';
import { handleToggleCountIn } from '../handleToggleCountIn';
import { handleTogglePreRoll } from '../handleTogglePreRoll';

type FlagSuite<Action extends AppAction> = {
    type: Action['type'];
    handler: SuiteHandler<Action>;
    make: (payload: { enabled: boolean; expectedEnabled?: boolean }) => Action;
    key: 'countInEnabled' | 'preRollEnabled';
};

type SuiteHandler<Action extends AppAction> = {
    execute: (action: Action) => unknown;
    isNoop?: (action: Action) => boolean;
    describe: (action: Action, context?: HandlerValidationContext) => unknown;
    validate?: (action: Action, context: HandlerValidationContext) => boolean;
    validationRefusalReason?: (action: Action, context: HandlerValidationContext) => string | null;
    canReapplyAfterDivergence?: (action: Action, context?: HandlerValidationContext) => boolean;
};

type BarsSuite<Action extends AppAction> = {
    type: Action['type'];
    handler: SuiteHandler<Action>;
    make: (bars: number, expectedBars?: number) => Action;
    key: 'countInBars' | 'preRollBars';
    initial: number;
};

function batchOf(actions: readonly AppAction[], actionIndex: number) {
    return { actions, actionIndex };
}

beforeEach(() => {
    transportStore.set(defaultTransportState);
});

function flagSuite<Action extends AppAction>({ type, handler, make: action, key }: FlagSuite<Action>) {
    describe(type, () => {
        it('sets the stated state and leaves a state that already holds alone', async () => {
            await handler.execute(action({ enabled: true }));
            expect(transportStore.value?.[key]).toBe(true);

            expect(handler.isNoop?.(action({ enabled: true }))).toBe(true);
            expect(handler.isNoop?.(action({ enabled: false }))).toBe(false);
            expect(await handler.execute(action({ enabled: true }))).toEqual({ status: 'no-write' });
            expect(transportStore.value?.[key]).toBe(true);
        });

        it('describes a guarded inverse and redo for an explicit state', () => {
            const forward = action({ enabled: true });

            expect(handler.describe(forward, batchOf([forward], 0))).toMatchObject({
                inverseAction: { type, payload: { enabled: false, expectedEnabled: true } },
                redoAction: { type, payload: { enabled: true, expectedEnabled: false } },
            });
        });

        it('describes the inverse from the live state the stated state replaces', () => {
            transportStore.set({ ...defaultTransportState, [key]: true });
            const forward = action({ enabled: false });

            expect(handler.describe(forward, batchOf([forward], 0))).toMatchObject({
                inverseAction: { type, payload: { enabled: true, expectedEnabled: false } },
                redoAction: { type, payload: { enabled: false, expectedEnabled: true } },
            });
        });

        it('describes a later action of a batch from what the earlier one leaves, not the live state', () => {
            const first = action({ enabled: true });
            const second = action({ enabled: false });
            const batch = [first, second];

            expect(handler.describe(second, batchOf(batch, 1))).toMatchObject({
                inverseAction: { type, payload: { enabled: true, expectedEnabled: false } },
            });
        });

        it('refuses a restore whose expected state changed since, writing nothing', async () => {
            const restore = action({ enabled: false, expectedEnabled: true });

            expect(handler.isNoop?.(restore)).toBe(false);
            expect(await handler.execute(restore)).toEqual({ status: 'conflict' });
            expect(transportStore.value?.[key]).toBe(false);
            expect(handler.canReapplyAfterDivergence?.(restore)).toBe(true);
            expect(handler.canReapplyAfterDivergence?.(action({ enabled: true }))).toBe(false);
        });

        it('reports an unguarded or matching target state as no-write and noop', async () => {
            const unguarded = action({ enabled: false });
            const matching = action({ enabled: false, expectedEnabled: false });

            expect(handler.isNoop?.(unguarded)).toBe(true);
            expect(await handler.execute(unguarded)).toEqual({ status: 'no-write' });
            expect(handler.isNoop?.(matching)).toBe(true);
            expect(await handler.execute(matching)).toEqual({ status: 'no-write' });
            expect(transportStore.value?.[key]).toBe(false);
        });

        it('applies a restore whose expected state still holds', async () => {
            transportStore.set({ ...defaultTransportState, [key]: true });

            expect(await handler.execute(action({ enabled: false, expectedEnabled: true }))).toEqual({
                status: 'written',
            });
            expect(transportStore.value?.[key]).toBe(false);
        });

        it('refuses a restore whose expected state no longer holds, leaving the live value', async () => {
            transportStore.set({ ...defaultTransportState, [key]: false });

            expect(await handler.execute(action({ enabled: true, expectedEnabled: true }))).toEqual({
                status: 'conflict',
            });
            expect(transportStore.value?.[key]).toBe(false);
        });

        it('refuses without transport state', () => {
            transportStore.set(null);
            const forward = action({ enabled: true });

            expect(handler.validate?.(forward, batchOf([forward], 0))).toBe(false);
            expect(handler.validationRefusalReason?.(forward, batchOf([forward], 0))).toBe(
                'Transport state is not available'
            );
        });
    });
}

flagSuite({
    type: 'toggleCountIn',
    handler: handleToggleCountIn,
    make: (payload) => ({ type: 'toggleCountIn', payload }),
    key: 'countInEnabled',
});
flagSuite({
    type: 'togglePreRoll',
    handler: handleTogglePreRoll,
    make: (payload) => ({ type: 'togglePreRoll', payload }),
    key: 'preRollEnabled',
});

function barsSuite<Action extends AppAction>({ type, handler, make: action, key, initial }: BarsSuite<Action>) {
    describe(type, () => {
        it('describes a guarded inverse and redo that restore the exact previous bars', () => {
            const forward = action(4);

            expect(handler.describe(forward, batchOf([forward], 0))).toMatchObject({
                inverseAction: { type, payload: { bars: initial, expectedBars: 4 } },
                redoAction: { type, payload: { bars: 4, expectedBars: initial } },
            });
        });

        it.each([2.5, 0, 9, 20, -1, Number.NaN, Number.POSITIVE_INFINITY])(
            'refuses %s bars, naming the range, on every route',
            (bars) => {
                const forward = action(bars);

                expect(handler.validate?.(forward, batchOf([forward], 0))).toBe(false);
                expect(handler.validationRefusalReason?.(forward, batchOf([forward], 0))).toBe(
                    'Bars must be a whole number from 1 to 8'
                );
            }
        );

        it.each([1, 4, 8])('admits %s bars, the edges and middle of the range', (bars) => {
            const forward = action(bars);

            expect(handler.validate?.(forward, batchOf([forward], 0))).toBe(true);
            expect(handler.validationRefusalReason?.(forward, batchOf([forward], 0))).toBeNull();
        });

        it('describes a later action of a batch from what the earlier one leaves', () => {
            const first = action(5);
            const second = action(3);

            expect(handler.describe(second, batchOf([first, second], 1))).toMatchObject({
                inverseAction: { type, payload: { bars: 5, expectedBars: 3 } },
            });
        });

        it('refuses a restore whose expected bars changed since, writing nothing', async () => {
            const restore = action(initial, 4);

            expect(handler.isNoop?.(restore)).toBe(false);
            expect(await handler.execute(restore)).toEqual({ status: 'conflict' });
            expect(transportStore.value?.[key]).toBe(initial);
            expect(handler.canReapplyAfterDivergence?.(restore)).toBe(true);
            expect(handler.canReapplyAfterDivergence?.(action(4))).toBe(false);
        });

        it('reports matching unguarded or expected bars as noop', () => {
            expect(handler.isNoop?.(action(initial))).toBe(true);
            expect(handler.isNoop?.(action(initial, initial))).toBe(true);
        });

        it.each([20, 2.5, 0])('omits inverse and redo actions when describing %s bars', (bars) => {
            const invalid = action(bars);
            const described = handler.describe(invalid, batchOf([invalid], 0)) as {
                label: string;
                inverseAction: unknown;
                redoAction?: unknown;
            };

            expect(described.inverseAction).toBeNull();
            expect(described.redoAction).toBeUndefined();
        });

        it('applies a restore whose expected bars still hold', async () => {
            transportStore.set({ ...defaultTransportState, [key]: 4 });

            expect(await handler.execute(action(initial, 4))).toBeUndefined();
            expect(transportStore.value?.[key]).toBe(initial);
        });

        it('refuses without transport state', () => {
            transportStore.set(null);
            const forward = action(3);
            expect(handler.validate?.(forward, batchOf([forward], 0))).toBe(false);
            expect(handler.validationRefusalReason?.(forward, batchOf([forward], 0))).toBe(
                'Transport state is not available'
            );
        });
    });
}

barsSuite({
    type: 'setCountInBars',
    handler: handleSetCountInBars,
    make: (bars, expectedBars) => ({ type: 'setCountInBars', payload: { bars, expectedBars } }),
    key: 'countInBars',
    initial: 1,
});
barsSuite({
    type: 'setPreRollBars',
    handler: handleSetPreRollBars,
    make: (bars, expectedBars) => ({ type: 'setPreRollBars', payload: { bars, expectedBars } }),
    key: 'preRollBars',
    initial: 2,
});

describe('count-in and pre-roll undo divergence through Command dispatch', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        setNotificationEventBus(
            createEventBus<{
                'ui.notify': NotifyPayload;
                'ui.confirm': ConfirmPayload;
                'ui.prompt': PromptPayload;
            }>()
        );
        clearUndoHistory();
        transportStore.set(defaultTransportState);
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        Container.clear();
        configureAutomergeStoragePort(null);
        transportStore.set(defaultTransportState);
    });

    it.each([
        {
            type: 'setCountInBars' as const,
            key: 'countInBars' as const,
            initial: 1,
            forward: { type: 'setCountInBars', payload: { bars: 4 } } satisfies AppAction,
            companionKey: 'preRollBars' as const,
            companion: { type: 'setPreRollBars', payload: { bars: 6 } } satisfies AppAction,
        },
        {
            type: 'setPreRollBars' as const,
            key: 'preRollBars' as const,
            initial: 2,
            forward: { type: 'setPreRollBars', payload: { bars: 4 } } satisfies AppAction,
            companionKey: 'countInBars' as const,
            companion: { type: 'setCountInBars', payload: { bars: 6 } } satisfies AppAction,
        },
    ])(
        '$type conflicts on single and grouped undo when a peer restored the initial bar count',
        async ({ key, initial, forward, companionKey, companion }) => {
            await executeAppAction(forward);
            expect(transportStore.value?.[key]).toBe(4);

            transportStore.set({ ...transportStore.value!, [key]: initial });
            expect(await undo()).toEqual({ headConsumed: false });
            expect(transportStore.value?.[key]).toBe(initial);
            expect(undoStore.value?.past).toHaveLength(1);

            clearUndoHistory();
            transportStore.set(defaultTransportState);

            expect(
                await executeAppActionBatch([companion, forward], { groupId: 'grouped-transport-bars' })
            ).toMatchObject({ status: 'committed' });
            expect(transportStore.value?.[key]).toBe(4);
            expect(transportStore.value?.[companionKey]).toBe(6);

            // Peer sets the bar count back to `initial` (which matches the inverse target,
            // while diverging from expectedBars: 4). Index 0 of grouped undo must conflict
            // rather than skipping as a no-op and undoing companion at index 1.
            transportStore.set({ ...transportStore.value!, [key]: initial });
            expect(await undo()).toEqual({ headConsumed: false });
            expect(transportStore.value?.[key]).toBe(initial);
            expect(transportStore.value?.[companionKey]).toBe(6);
            expect(undoStore.value?.past).toHaveLength(2);
        }
    );

    it.each([
        {
            type: 'toggleCountIn' as const,
            key: 'countInEnabled' as const,
            forward: { type: 'toggleCountIn', payload: { enabled: true } } satisfies AppAction,
            companionKey: 'preRollEnabled' as const,
            companion: { type: 'togglePreRoll', payload: { enabled: true } } satisfies AppAction,
        },
        {
            type: 'togglePreRoll' as const,
            key: 'preRollEnabled' as const,
            forward: { type: 'togglePreRoll', payload: { enabled: true } } satisfies AppAction,
            companionKey: 'countInEnabled' as const,
            companion: { type: 'toggleCountIn', payload: { enabled: true } } satisfies AppAction,
        },
    ])(
        '$type conflicts on single and grouped undo when a peer flipped the flag back',
        async ({ key, forward, companionKey, companion }) => {
            await executeAppAction(forward);
            expect(transportStore.value?.[key]).toBe(true);

            transportStore.set({ ...transportStore.value!, [key]: false });
            expect(await undo()).toEqual({ headConsumed: false });
            expect(transportStore.value?.[key]).toBe(false);
            expect(undoStore.value?.past).toHaveLength(1);

            clearUndoHistory();
            transportStore.set(defaultTransportState);

            expect(
                await executeAppActionBatch([companion, forward], { groupId: 'grouped-transport-toggles' })
            ).toMatchObject({ status: 'committed' });
            expect(transportStore.value?.[key]).toBe(true);
            expect(transportStore.value?.[companionKey]).toBe(true);

            transportStore.set({ ...transportStore.value!, [key]: false });
            expect(await undo()).toEqual({ headConsumed: false });
            expect(transportStore.value?.[key]).toBe(false);
            expect(transportStore.value?.[companionKey]).toBe(true);
            expect(undoStore.value?.past).toHaveLength(2);
        }
    );

    it.each([
        { bare: { type: 'toggleCountIn' } satisfies AppAction, key: 'countInEnabled' as const },
        { bare: { type: 'toggleCountIn', payload: {} } satisfies AppAction, key: 'countInEnabled' as const },
        { bare: { type: 'togglePreRoll' } satisfies AppAction, key: 'preRollEnabled' as const },
        { bare: { type: 'togglePreRoll', payload: {} } satisfies AppAction, key: 'preRollEnabled' as const },
    ])('replays saved payload-less $bare.type as a flip with an exact undo and redo', async ({ bare, key }) => {
        await executeAppAction(structuredClone(bare));
        expect(transportStore.value?.[key]).toBe(true);
        expect(undoStore.value?.past).toHaveLength(1);

        await executeAppAction(structuredClone(bare));
        expect(transportStore.value?.[key]).toBe(false);

        expect(await undo()).toEqual({ headConsumed: true });
        expect(transportStore.value?.[key]).toBe(true);
        await redo();
        expect(transportStore.value?.[key]).toBe(false);

        expect(await undo()).toEqual({ headConsumed: true });
        expect(await undo()).toEqual({ headConsumed: true });
        expect(transportStore.value?.[key]).toBe(false);
        await redo();
        expect(transportStore.value?.[key]).toBe(true);
    });

    it.each([
        { type: 'toggleCountIn' as const, key: 'countInEnabled' as const },
        { type: 'togglePreRoll' as const, key: 'preRollEnabled' as const },
    ])('flips $type twice in one batch from the state its earlier action leaves', async ({ type, key }) => {
        expect(await executeAppActionBatch([{ type }, { type }, { type }], { groupId: `bare-${type}` })).toMatchObject({
            status: 'committed',
        });
        expect(transportStore.value?.[key]).toBe(true);

        expect(await undo()).toEqual({ headConsumed: true });
        expect(transportStore.value?.[key]).toBe(false);
    });

    it.each([
        { type: 'setCountInBars' as const, key: 'countInBars' as const, bars: 20 },
        { type: 'setCountInBars' as const, key: 'countInBars' as const, bars: 2.5 },
        { type: 'setCountInBars' as const, key: 'countInBars' as const, bars: 0 },
        { type: 'setPreRollBars' as const, key: 'preRollBars' as const, bars: 20 },
        { type: 'setPreRollBars' as const, key: 'preRollBars' as const, bars: 2.5 },
        { type: 'setPreRollBars' as const, key: 'preRollBars' as const, bars: 0 },
    ])(
        '$type refuses non-requestable $bars bars in direct dispatch without writing or recording undo',
        async ({ type, key, bars }) => {
            transportStore.set({ ...defaultTransportState, countInBars: 3, preRollBars: 3 });

            await expect(executeAppAction({ type, payload: { bars } })).rejects.toSatisfy(isAppActionConflictError);
            expect(transportStore.value?.[key]).toBe(3);
            expect(undoStore.value?.past).toEqual([]);
        }
    );
});
