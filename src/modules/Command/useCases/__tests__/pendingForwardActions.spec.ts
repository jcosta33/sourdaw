import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    captureAutomergeStorageTransactionScope,
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';
import { createCrdtDoc, getCrdtDoc, registerCrdtStorageRuntime, removeCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { type ActionHandler, type AppAction } from '#/utils/handlerContract';

import { fillCommandRegisteredPorts } from '../../__tests__/fillRegisteredPorts';
import { AppActionCommittedError, AppActionNotDispatchedError } from '../../errors/AppActionExecutionError';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { trackForwardAction, waitForPendingForwardActions } from '../../stores/pendingForwardActions';
import { undoStore } from '../../stores/undoStore';
import { clearUndoHistory } from '../clearUndoHistory';
import { executeAppAction } from '../executeAppAction';
import { moveHistoryToStep } from '../moveHistoryToStep';
import { redo } from '../redo';
import { resetActionReplayAuthority } from '../resetActionReplayAuthority';
import { undo } from '../undo';

type SetTempoAction = Extract<AppAction, { type: 'setTempo' }>;
type ElasticSetSensitivityAction = Extract<AppAction, { type: 'elasticSetSensitivity' }>;

const tempoStorage = createAutomergeStorage<{ bpm: number }>('root', 'tempo');

function readDocTempo(): number | undefined {
    return getCrdtDoc<{ tempo?: { bpm: number } }>('root')?.tempo?.bpm;
}

type TempoHandlerHooks = {
    beforeCommit?: (action: SetTempoAction) => Promise<void> | void;
    afterCommit?: (action: SetTempoAction) => Promise<void> | void;
    historyNavigationWait?: 'commit' | 'none';
};

function registerSetTempoHandler(hooks: TempoHandlerHooks = {}): void {
    const handler: ActionHandler<SetTempoAction> = {
        undoable: true,
        requiresAbortCompensation: false,
        historyNavigationWait: hooks.historyNavigationWait,
        describe: (action) => ({
            label: `Set tempo ${action.payload.bpm}`,
            inverseAction: {
                type: 'setTempo',
                payload: { bpm: tempoStorage.get()?.bpm ?? 120 },
            },
        }),
        execute: async (action) => {
            const scope = captureAutomergeStorageTransactionScope();
            if (hooks.beforeCommit) {
                await hooks.beforeCommit(action);
            }
            scope(() => {
                tempoStorage.set({ bpm: action.payload.bpm });
            });
            const afterCommitHook = hooks.afterCommit;
            if (!afterCommitHook) {
                return { status: 'written' };
            }
            const afterCommit = () => afterCommitHook(action);
            return { status: 'written', afterCommit, afterAmbiguousCommit: afterCommit };
        },
    };
    registerHandlerMap({ setTempo: handler });
}

type HeldAfterCommitFixture = {
    priorEntryId: string;
    forwardPromise: Promise<void>;
    releaseAfterCommit: () => void;
    isForwardSettled: () => boolean;
};

async function startHeldAfterCommitForward(onCommitted?: () => void): Promise<HeldAfterCommitFixture> {
    const afterCommitStarted = Promise.withResolvers<void>();
    const afterCommitRelease = Promise.withResolvers<void>();
    let holdAfterCommit = true;

    registerSetTempoHandler({
        afterCommit: async (action) => {
            if (action.payload.bpm === 140 && holdAfterCommit) {
                holdAfterCommit = false;
                afterCommitStarted.resolve();
                await afterCommitRelease.promise;
            }
        },
    });

    await executeAppAction({ type: 'setTempo', payload: { bpm: 130 } });
    const priorEntryId = undoStore.value?.past[0]?.id;
    if (!priorEntryId) {
        throw new Error('Expected prior undo entry id');
    }

    let forwardSettled = false;
    const forwardPromise = executeAppAction(
        { type: 'setTempo', payload: { bpm: 140 } },
        onCommitted ? { onCommitted } : undefined
    );
    void forwardPromise.then(
        () => {
            forwardSettled = true;
            return undefined;
        },
        () => {
            forwardSettled = true;
            return undefined;
        }
    );

    await afterCommitStarted.promise;

    return {
        priorEntryId,
        forwardPromise,
        releaseAfterCommit: () => afterCommitRelease.resolve(),
        isForwardSettled: () => forwardSettled,
    };
}

describe('pendingForwardActions', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        resetAutomergeStorageProjections('root');
        tempoStorage.set({ bpm: 120 });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('waits while a forward action is suspended in execute, then undoes that newly committed action', async () => {
        const executeStarted = Promise.withResolvers<void>();
        const releaseExecute = Promise.withResolvers<void>();
        let holdExecute = true;

        registerSetTempoHandler({
            beforeCommit: async (action) => {
                if (action.payload.bpm === 140 && holdExecute) {
                    holdExecute = false;
                    executeStarted.resolve();
                    await releaseExecute.promise;
                }
            },
        });

        await executeAppAction({ type: 'setTempo', payload: { bpm: 130 } });
        expect(tempoStorage.get()).toEqual({ bpm: 130 });
        expect(readDocTempo()).toBe(130);
        expect(undoStore.value?.past).toHaveLength(1);

        const forwardPromise = executeAppAction({ type: 'setTempo', payload: { bpm: 140 } });
        let undoPromise: ReturnType<typeof undo> | undefined;
        try {
            await executeStarted.promise;

            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past).toHaveLength(1);

            undoPromise = undo();

            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past).toHaveLength(1);

            releaseExecute.resolve();
            const [, undoResult] = await Promise.all([forwardPromise, undoPromise]);

            expect(undoResult).toEqual({ headConsumed: true });
            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Set tempo 130']);
            expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Set tempo 140']);
        } finally {
            releaseExecute.resolve();
            await Promise.allSettled([forwardPromise, undoPromise]);
        }
    });

    it('resolves undo and restores prior state before a committed forward action finishes afterCommit', async () => {
        const held = await startHeldAfterCommitForward();
        try {
            expect(held.isForwardSettled()).toBe(false);
            expect(tempoStorage.get()).toEqual({ bpm: 140 });
            expect(readDocTempo()).toBe(140);
            expect(undoStore.value?.past).toHaveLength(2);

            const undoResult = await undo();

            expect(undoResult).toEqual({ headConsumed: true });
            expect(held.isForwardSettled()).toBe(false);
            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Set tempo 130']);
            expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Set tempo 140']);
        } finally {
            held.releaseAfterCommit();
            await held.forwardPromise;
        }

        expect(held.isForwardSettled()).toBe(true);
    });

    it('resolves redo and reapplies forward state while afterCommit is still unresolved', async () => {
        const held = await startHeldAfterCommitForward();
        try {
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(held.isForwardSettled()).toBe(false);
            expect(tempoStorage.get()).toEqual({ bpm: 130 });

            await redo();

            expect(held.isForwardSettled()).toBe(false);
            expect(tempoStorage.get()).toEqual({ bpm: 140 });
            expect(readDocTempo()).toBe(140);
            expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Set tempo 130', 'Set tempo 140']);
            expect(undoStore.value?.future).toHaveLength(0);
        } finally {
            held.releaseAfterCommit();
            await held.forwardPromise;
        }
    });

    it('resolves moveHistoryToStep and restores prior state while afterCommit is still unresolved', async () => {
        const held = await startHeldAfterCommitForward();
        try {
            expect(held.isForwardSettled()).toBe(false);
            expect(tempoStorage.get()).toEqual({ bpm: 140 });

            await moveHistoryToStep(held.priorEntryId);

            expect(held.isForwardSettled()).toBe(false);
            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past.map((entry) => entry.id)).toEqual([held.priorEntryId]);
            expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Set tempo 140']);
        } finally {
            held.releaseAfterCommit();
            await held.forwardPromise;
        }
    });

    it('releases forward commit when onCommitted throws while afterCommit is unresolved', async () => {
        const observerError = new Error('onCommitted failed');
        const held = await startHeldAfterCommitForward(() => {
            throw observerError;
        });
        const forwardOutcome = held.forwardPromise.then(
            () => ({ status: 'resolved' as const }),
            (error: unknown) => ({ status: 'rejected' as const, error })
        );

        try {
            expect(held.isForwardSettled()).toBe(false);
            expect(tempoStorage.get()).toEqual({ bpm: 140 });
            expect(readDocTempo()).toBe(140);

            const undoResult = await undo();

            expect(undoResult).toEqual({ headConsumed: true });
            expect(held.isForwardSettled()).toBe(false);
            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Set tempo 130']);
        } finally {
            held.releaseAfterCommit();
        }

        const settled = await forwardOutcome;
        if (settled.status !== 'rejected') {
            throw new Error('Expected forward action to reject after onCommitted threw');
        }
        expect(settled.error).toBeInstanceOf(AppActionCommittedError);
        if (!(settled.error instanceof AppActionCommittedError)) {
            throw new TypeError('Expected AppActionCommittedError');
        }
        expect(settled.error.cause).toBe(observerError);
    });

    it('does not hang undo when a forward action rejects before committing', async () => {
        registerSetTempoHandler({
            beforeCommit: (action) => {
                if (action.payload.bpm === 140) {
                    throw new Error('execute failed before commit');
                }
            },
        });

        await executeAppAction({ type: 'setTempo', payload: { bpm: 130 } });
        await expect(executeAppAction({ type: 'setTempo', payload: { bpm: 140 } })).rejects.toThrow(
            'execute failed before commit'
        );

        expect(waitForPendingForwardActions()).toBeUndefined();
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(tempoStorage.get()).toEqual({ bpm: 120 });
        expect(readDocTempo()).toBe(120);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Set tempo 130']);
    });

    it('waits for a second forward action synchronously dispatched in onCommitted before undoing it', async () => {
        const firstStarted = Promise.withResolvers<void>();
        const releaseFirst = Promise.withResolvers<void>();
        const secondStarted = Promise.withResolvers<void>();
        const releaseSecond = Promise.withResolvers<void>();
        let holdFirst = true;
        let holdSecond = true;

        registerSetTempoHandler({
            beforeCommit: async (action) => {
                if (action.payload.bpm === 130 && holdFirst) {
                    holdFirst = false;
                    firstStarted.resolve();
                    await releaseFirst.promise;
                    return;
                }
                if (action.payload.bpm === 140 && holdSecond) {
                    holdSecond = false;
                    secondStarted.resolve();
                    await releaseSecond.promise;
                }
            },
        });

        let secondPromise: Promise<void> | undefined;
        let undoPromise: ReturnType<typeof undo> | undefined;
        const firstPromise = executeAppAction(
            { type: 'setTempo', payload: { bpm: 130 } },
            {
                onCommitted: () => {
                    secondPromise = executeAppAction({ type: 'setTempo', payload: { bpm: 140 } });
                },
            }
        );

        try {
            await firstStarted.promise;

            let undoResolved = false;
            undoPromise = undo();
            void undoPromise.then(() => {
                undoResolved = true;
                return undefined;
            });

            releaseFirst.resolve();
            await secondStarted.promise;

            expect(undoResolved).toBe(false);
            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Set tempo 130']);

            releaseSecond.resolve();
            const [, , undoResult] = await Promise.all([firstPromise, secondPromise, undoPromise]);

            expect(undoResolved).toBe(true);
            expect(undoResult).toEqual({ headConsumed: true });
            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Set tempo 130']);
            expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Set tempo 140']);
        } finally {
            releaseFirst.resolve();
            releaseSecond.resolve();
            await Promise.allSettled([firstPromise, secondPromise, undoPromise]);
        }
    });

    it('holds waitForPendingForwardActions until trackForwardAction settles on resolve and reject', async () => {
        expect(waitForPendingForwardActions()).toBeUndefined();

        const resolvedGate = Promise.withResolvers<string>();
        const trackedResolved = trackForwardAction(resolvedGate.promise);
        let resolveWaiter: Promise<void> | undefined;
        try {
            expect(trackedResolved).toBe(resolvedGate.promise);

            resolveWaiter = waitForPendingForwardActions();
            expect(resolveWaiter).toBeInstanceOf(Promise);

            resolvedGate.resolve('done');
            await expect(trackedResolved).resolves.toBe('done');
            await resolveWaiter;
            expect(waitForPendingForwardActions()).toBeUndefined();
        } finally {
            resolvedGate.resolve('cleanup');
            await Promise.allSettled([trackedResolved, resolveWaiter]);
        }

        const rejectedGate = Promise.withResolvers<void>();
        const trackedRejected = trackForwardAction(rejectedGate.promise);
        const failureOutcome = trackedRejected.then(
            () => 'resolved',
            (error: unknown) => error
        );
        let rejectWaiter: Promise<void> | undefined;
        try {
            rejectWaiter = waitForPendingForwardActions();
            expect(rejectWaiter).toBeInstanceOf(Promise);

            const boom = new Error('tracked forward failure');
            rejectedGate.reject(boom);
            await expect(failureOutcome).resolves.toBe(boom);
            await rejectWaiter;
            expect(waitForPendingForwardActions()).toBeUndefined();
        } finally {
            rejectedGate.resolve();
            await Promise.allSettled([failureOutcome, rejectWaiter]);
        }
    });

    it('does not block undo, redo, or moveHistoryToStep when a handler with historyNavigationWait none is suspended in execute', async () => {
        const executeStarted = Promise.withResolvers<void>();
        const releaseExecute = Promise.withResolvers<void>();
        let holdExecute = true;

        registerSetTempoHandler({
            historyNavigationWait: 'none',
            beforeCommit: async (action) => {
                if (action.payload.bpm === 150 && holdExecute) {
                    holdExecute = false;
                    executeStarted.resolve();
                    await releaseExecute.promise;
                }
            },
        });

        await executeAppAction({ type: 'setTempo', payload: { bpm: 130 } });
        const priorEntryId = undoStore.value?.past[0]?.id;
        if (!priorEntryId) {
            throw new Error('Expected prior undo entry id');
        }
        await executeAppAction({ type: 'setTempo', payload: { bpm: 140 } });

        const forwardPromise = executeAppAction({ type: 'setTempo', payload: { bpm: 150 } });
        try {
            await executeStarted.promise;

            expect(waitForPendingForwardActions()).toBeUndefined();

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Set tempo 130']);
            expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Set tempo 140']);

            await expect(redo()).resolves.toBeUndefined();
            expect(tempoStorage.get()).toEqual({ bpm: 140 });
            expect(readDocTempo()).toBe(140);
            expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Set tempo 130', 'Set tempo 140']);
            expect(undoStore.value?.future).toHaveLength(0);

            await moveHistoryToStep(priorEntryId);
            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past.map((entry) => entry.id)).toEqual([priorEntryId]);
            expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Set tempo 140']);
        } finally {
            releaseExecute.resolve();
            await Promise.allSettled([forwardPromise]);
        }
    });

    it('does not block undo, redo, or moveHistoryToStep when a runtime handler is suspended in execute', async () => {
        const executeStarted = Promise.withResolvers<void>();
        const releaseExecute = Promise.withResolvers<void>();

        registerSetTempoHandler();
        await executeAppAction({ type: 'setTempo', payload: { bpm: 130 } });
        const priorEntryId = undoStore.value?.past[0]?.id;
        if (!priorEntryId) {
            throw new Error('Expected prior undo entry id');
        }
        await executeAppAction({ type: 'setTempo', payload: { bpm: 140 } });

        const runtimeHandler: ActionHandler<ElasticSetSensitivityAction> = {
            executionKind: 'runtime',
            undoable: false,
            requiresAbortCompensation: false,
            describe: () => ({ label: 'Set Elastic Sensitivity' }),
            execute: async () => {
                executeStarted.resolve();
                await releaseExecute.promise;
            },
        };
        registerHandlerMap({ elasticSetSensitivity: runtimeHandler });

        const forwardPromise = executeAppAction({ type: 'elasticSetSensitivity', payload: { sensitivity: 0.5 } });
        try {
            await executeStarted.promise;

            expect(waitForPendingForwardActions()).toBeUndefined();

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Set tempo 130']);
            expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Set tempo 140']);

            await expect(redo()).resolves.toBeUndefined();
            expect(tempoStorage.get()).toEqual({ bpm: 140 });
            expect(readDocTempo()).toBe(140);
            expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Set tempo 130', 'Set tempo 140']);
            expect(undoStore.value?.future).toHaveLength(0);

            await moveHistoryToStep(priorEntryId);
            expect(tempoStorage.get()).toEqual({ bpm: 130 });
            expect(readDocTempo()).toBe(130);
            expect(undoStore.value?.past.map((entry) => entry.id)).toEqual([priorEntryId]);
            expect(undoStore.value?.future.map((entry) => entry.label)).toEqual(['Set tempo 140']);
        } finally {
            releaseExecute.resolve();
            await Promise.allSettled([forwardPromise]);
        }
    });

    it('rejects with AppActionNotDispatchedError and leaves waitForPendingForwardActions undefined for an unregistered action', async () => {
        clearHandlerRegistry();

        await expect(executeAppAction({ type: 'toggleSidebar' })).rejects.toBeInstanceOf(
            AppActionNotDispatchedError
        );
        expect(waitForPendingForwardActions()).toBeUndefined();
    });

    it('rejects asynchronously for an unregistered executable action and leaves waitForPendingForwardActions undefined', async () => {
        clearHandlerRegistry();

        await expect(executeAppAction({ type: 'setTempo', payload: { bpm: 130 } })).rejects.toThrow(
            'Executable command is not completely registered: setTempo'
        );
        expect(waitForPendingForwardActions()).toBeUndefined();
    });
});
