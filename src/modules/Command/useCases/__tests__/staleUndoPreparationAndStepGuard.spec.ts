import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { type ActionUndoEntry, type CallbackUndoEntry, type UndoEntry } from '../../models/UndoEntry';
import { createEmptyTree } from '../../models/UndoTree';
import { clearUndoHistory } from '../../stores/clearUndoHistory';
import { getUndoHistoryEpoch } from '../../stores/undoHistoryEpoch';
import { discardRedoFuture, undoStore } from '../../stores/undoStore';
import { undoTreeStore } from '../../stores/undoTree';
import { commitUndoEntry } from '../commitUndoEntry';
import { captureMacroUndoSnapshot } from '../macro/captureMacroUndoSnapshot';
import { rollbackMacroAppliedSteps } from '../macro/rollbackMacroAppliedSteps';
import { moveHistoryToStep } from '../moveHistoryToStep';
import { redo } from '../redo';
import { revertActionGroupsAtomically } from '../revertActionGroupsAtomically';
import { undo } from '../undo';
import { runPreparedUndoReplay, undoReplayPreparationPort } from '../undoReplayPreparationPort';
import { recordToTree } from '../undoTree/recordToTree';

type Deferred<T = void> = {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
};

function createDeferred<T = void>(): Deferred<T> {
    let resolveDeferred!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
        resolveDeferred = resolve;
    });
    return { promise, resolve: resolveDeferred };
}

const mocks = vi.hoisted(() => ({
    executeAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
    notifyUser: vi.fn(),
    getCommandHandler: vi.fn(),
    getProjectMutationAdmissionFailure: vi.fn(() => null),
    recordAction: vi.fn(),
    flushAutomergeStorageWrites: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('#/infra/store/storage/createAutomergeStorage', () => ({
    flushAutomergeStorageWrites: mocks.flushAutomergeStorageWrites,
}));

vi.mock('../executeAppAction', () => ({
    executeAppAction: mocks.executeAppAction,
}));

vi.mock('../executeAppActionBatch', () => ({
    executeAppActionBatch: mocks.executeAppActionBatch,
}));

vi.mock('../getCommandHandler', () => ({
    getCommandHandler: mocks.getCommandHandler,
}));

vi.mock('../getProjectMutationAdmissionFailure', () => ({
    getProjectMutationAdmissionFailure: mocks.getProjectMutationAdmissionFailure,
}));

vi.mock('../macro/recording/recordAction', () => ({
    recordAction: mocks.recordAction,
}));

vi.mock('../undoRecordingSettlementPort', () => ({
    runAfterPendingRecordingSettlement: <T>(work: () => Promise<T>) => work(),
}));

function makeActionEntry(id: string, groupId?: string): ActionUndoEntry {
    const action: AppAction = { type: 'togglePlayback' };
    const entry: ActionUndoEntry = {
        kind: 'action',
        id,
        label: id,
        timestamp: 0,
        source: 'manual',
        action,
        inverseAction: { type: 'toggleRecording' },
    };
    if (groupId) {
        entry.groupId = groupId;
    }
    return entry;
}

function makeObserverCallback(id: string, prepareSiblingReplay: () => () => void): CallbackUndoEntry {
    return {
        kind: 'callback',
        id,
        label: id,
        timestamp: 0,
        source: 'manual',
        undo: () => undefined,
        redo: () => undefined,
        prepareSiblingReplay,
    };
}

function seedTree(past: readonly UndoEntry[], future: readonly UndoEntry[] = []): void {
    undoTreeStore.set({ tree: createEmptyTree(), enabled: true });
    for (const entry of [...past, ...future]) {
        recordToTree(entry);
    }
    undoStore.set({ past: [...past], future: [...future] });
}

describe('stale undo preparation and step guards (#9153 review)', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.getProjectMutationAdmissionFailure.mockReturnValue(null);
        mocks.getCommandHandler.mockReturnValue(undefined);
        mocks.executeAppAction.mockImplementation(async (_action, options?: { onCommitted?: () => void }) => {
            options?.onCommitted?.();
        });
        mocks.executeAppActionBatch.mockImplementation(
            async (
                actions: readonly AppAction[],
                options?: { onCommitted?: (committed: readonly AppAction[]) => void }
            ) => {
                options?.onCommitted?.(actions);
                return { status: 'committed' };
            }
        );
        undoReplayPreparationPort.setProvider(() => null);
        clearUndoHistory();
        undoTreeStore.set({ tree: createEmptyTree(), enabled: true });
    });

    it('releases readied resources and skips sibling observers and replay when cleared during preparation', async () => {
        const release = vi.fn();
        const replay = vi.fn(async () => 'replayed');
        const onStale = vi.fn(() => 'stale');
        const siblingObserver = vi.fn(() => () => undefined);
        const preparedDeferred = createDeferred<{ readonly status: 'ready'; readonly release: () => void }>();
        const enteredProvider = createDeferred<void>();

        undoReplayPreparationPort.setProvider(() => {
            enteredProvider.resolve();
            return preparedDeferred.promise;
        });

        const startEpoch = getUndoHistoryEpoch();
        const pending = runPreparedUndoReplay({ entries: [makeActionEntry('old')] }, replay, { startEpoch, onStale });

        await enteredProvider.promise;
        clearUndoHistory();
        commitUndoEntry(makeObserverCallback('new-observer', siblingObserver));
        preparedDeferred.resolve({ status: 'ready', release });

        await expect(pending).resolves.toBe('stale');
        expect(release).toHaveBeenCalledTimes(1);
        expect(siblingObserver).not.toHaveBeenCalled();
        expect(replay).not.toHaveBeenCalled();
        expect(onStale).toHaveBeenCalledTimes(1);
    });

    it('returns onStale without notifying when preparation refuses after history is cleared', async () => {
        const replay = vi.fn(async () => 'replayed');
        const onStale = vi.fn(() => 'stale');
        const preparedDeferred = createDeferred<{ readonly status: 'refused'; readonly reason: string }>();
        const enteredProvider = createDeferred<void>();

        undoReplayPreparationPort.setProvider(() => {
            enteredProvider.resolve();
            return preparedDeferred.promise;
        });

        const startEpoch = getUndoHistoryEpoch();
        const pending = runPreparedUndoReplay({ entries: [makeActionEntry('old')] }, replay, { startEpoch, onStale });

        await enteredProvider.promise;
        clearUndoHistory();
        preparedDeferred.resolve({ status: 'refused', reason: 'buffer missing' });

        await expect(pending).resolves.toBe('stale');
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(replay).not.toHaveBeenCalled();
        expect(onStale).toHaveBeenCalledTimes(1);
    });

    it('skips grouped undo, redo, and revertActionGroupsAtomically replay when cleared during preparation', async () => {
        const afterRedoReplay = vi.fn();
        mocks.getCommandHandler.mockReturnValue({ afterRedoReplay });

        const setupPreparationGate = () => {
            const release = vi.fn();
            const entered = createDeferred<void>();
            const deferred = createDeferred<{ readonly status: 'ready'; readonly release: () => void }>();
            undoReplayPreparationPort.setProvider(() => {
                entered.resolve();
                return deferred.promise;
            });
            return { release, entered, deferred };
        };

        // Grouped undo
        seedTree([makeActionEntry('u1', 'g-u'), makeActionEntry('u2', 'g-u')]);
        const undoGate = setupPreparationGate();
        const pendingUndo = undo();
        await undoGate.entered.promise;
        clearUndoHistory();
        undoGate.deferred.resolve({ status: 'ready', release: undoGate.release });
        await pendingUndo;
        expect(undoGate.release).toHaveBeenCalledTimes(1);
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();

        // Grouped redo
        seedTree([], [makeActionEntry('r1', 'g-r'), makeActionEntry('r2', 'g-r')]);
        const redoGate = setupPreparationGate();
        const pendingRedo = redo();
        await redoGate.entered.promise;
        clearUndoHistory();
        redoGate.deferred.resolve({ status: 'ready', release: redoGate.release });
        await pendingRedo;
        expect(redoGate.release).toHaveBeenCalledTimes(1);
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(afterRedoReplay).not.toHaveBeenCalled();

        // Atomic group revert
        seedTree([makeActionEntry('a1', 'g-a'), makeActionEntry('a2', 'g-a')]);
        const revertGate = setupPreparationGate();
        const pendingRevert = revertActionGroupsAtomically(['g-a']);
        await revertGate.entered.promise;
        clearUndoHistory();
        revertGate.deferred.resolve({ status: 'ready', release: revertGate.release });
        const revertResult = await pendingRevert;
        expect(revertGate.release).toHaveBeenCalledTimes(1);
        expect(revertResult.status).toBe('refused');
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('stops moveHistoryToStep redo loop when history is replaced mid-redo with target in future', async () => {
        const entered = createDeferred<void>();
        const deferred = createDeferred<void>();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            entered.resolve();
            await deferred.promise;
            options?.onCommitted?.();
        });

        const oldR1 = makeActionEntry('old-r1');
        const oldTarget = makeActionEntry('target');
        seedTree([], [oldR1, oldTarget]);

        const pendingMove = moveHistoryToStep('target');
        await entered.promise;

        // Replace history with a different past.length that still carries 'target' in future.
        clearUndoHistory();
        seedTree([makeActionEntry('new-past-1')], [makeActionEntry('target')]);
        deferred.resolve();
        await pendingMove;

        expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
        expect(undoStore.value?.past.map((entry) => entry.id)).toEqual(['new-past-1']);
        expect(undoStore.value?.future.map((entry) => entry.id)).toEqual(['target']);
    });

    it('does not restore snapshot.priorFuture or priorUndoTree when discardRedoFuture runs mid-rollback', async () => {
        const priorFutureEntry = makeActionEntry('prior-future');
        seedTree([], [priorFutureEntry]);
        const snapshot = captureMacroUndoSnapshot();
        const priorTree = snapshot.priorUndoTree;
        commitUndoEntry(makeActionEntry('applied-1'));

        const entered = createDeferred<void>();
        const deferred = createDeferred<void>();
        mocks.executeAppAction.mockImplementationOnce(async () => {
            entered.resolve();
            await deferred.promise;
        });

        const pendingRollback = rollbackMacroAppliedSteps(snapshot);
        await entered.promise;
        discardRedoFuture();
        deferred.resolve();
        const failure = await pendingRollback;

        expect(failure).toBeNull();
        expect(undoStore.value).toEqual({ past: [], future: [] });
        expect(undoTreeStore.value).not.toEqual(priorTree);
    });

    it('reports reverted when clearUndoHistory runs after atomic revert finalizes history', async () => {
        const enteredPostCommit = createDeferred<void>();
        const releasePostCommit = createDeferred<void>();
        mocks.executeAppActionBatch.mockImplementationOnce(
            async (
                actions: readonly AppAction[],
                options?: { onCommitted?: (committed: readonly AppAction[]) => void }
            ) => {
                options?.onCommitted?.(actions);
                enteredPostCommit.resolve();
                await releasePostCommit.promise;
                return { status: 'committed' };
            }
        );

        seedTree([makeActionEntry('a1', 'g-post'), makeActionEntry('a2', 'g-post')]);
        const pendingRevert = revertActionGroupsAtomically(['g-post']);
        await enteredPostCommit.promise;

        clearUndoHistory();
        releasePostCommit.resolve();
        const result = await pendingRevert;

        expect(result).toEqual({ status: 'reverted', warning: null });
        expect(undoStore.value).toEqual({ past: [], future: [] });
    });

    it('stops moveHistoryToStep undo loop when history is replaced mid-undo with target still in past', async () => {
        const entered = createDeferred<void>();
        const deferred = createDeferred<void>();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            entered.resolve();
            await deferred.promise;
            options?.onCommitted?.();
        });

        seedTree([makeActionEntry('target'), makeActionEntry('old-u2'), makeActionEntry('old-u1')]);
        const pendingMove = moveHistoryToStep('target');
        await entered.promise;

        clearUndoHistory();
        seedTree([makeActionEntry('target'), makeActionEntry('new-u1')]);
        deferred.resolve();
        await pendingMove;

        expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
        expect(undoStore.value?.past.map((entry) => entry.id)).toEqual(['target', 'new-u1']);
    });

    it('skips flushAutomergeStorageWrites and suppresses refused-prep error after clear during macro rollback', async () => {
        seedTree([makeActionEntry('prior')]);
        const snapshot = captureMacroUndoSnapshot();
        commitUndoEntry(makeActionEntry('applied-1'));

        const entered = createDeferred<void>();
        const deferred = createDeferred<void>();
        mocks.executeAppAction.mockImplementationOnce(async () => {
            entered.resolve();
            await deferred.promise;
        });

        const pendingRollback = rollbackMacroAppliedSteps(snapshot);
        await entered.promise;
        mocks.flushAutomergeStorageWrites.mockClear();
        clearUndoHistory();
        deferred.resolve();
        const failure = await pendingRollback;

        expect(failure).toBeNull();
        expect(mocks.flushAutomergeStorageWrites).not.toHaveBeenCalled();

        const snapshot2 = captureMacroUndoSnapshot();
        commitUndoEntry(makeActionEntry('applied-2'));
        const enteredPrep = createDeferred<void>();
        const deferredPrep = createDeferred<{ readonly status: 'refused'; readonly reason: string }>();
        undoReplayPreparationPort.setProvider(() => {
            enteredPrep.resolve();
            return deferredPrep.promise;
        });

        const pendingRefused = rollbackMacroAppliedSteps(snapshot2);
        await enteredPrep.promise;
        clearUndoHistory();
        deferredPrep.resolve({ status: 'refused', reason: 'missing buffer' });
        const refusedFailure = await pendingRefused;

        expect(refusedFailure).toBeNull();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('skips afterRedoReplay when clearUndoHistory runs during redo executeAppAction', async () => {
        const afterRedoReplay = vi.fn();
        mocks.getCommandHandler.mockReturnValue({ afterRedoReplay });

        const entered = createDeferred<void>();
        const deferred = createDeferred<void>();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            entered.resolve();
            await deferred.promise;
            options?.onCommitted?.();
        });

        seedTree([], [makeActionEntry('r1')]);
        const pendingRedo = redo();
        await entered.promise;
        clearUndoHistory();
        deferred.resolve();
        await pendingRedo;

        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(afterRedoReplay).not.toHaveBeenCalled();
        expect(undoStore.value).toEqual({ past: [], future: [] });
    });
});
