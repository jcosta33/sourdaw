import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { AppActionConflictError } from '../../errors/AppActionExecutionError';
import { type ActionUndoEntry, type CallbackUndoEntry, type UndoEntry } from '../../models/UndoEntry';
import { createEmptyTree } from '../../models/UndoTree';
import { clearUndoHistory } from '../../stores/clearUndoHistory';
import { discardRedoFuture, reconcileUndoStoreForProject, undoStore } from '../../stores/undoStore';
import { undoTreeStore } from '../../stores/undoTree';
import { captureUndoHistory } from '../captureUndoHistory';
import { commitUndoEntry } from '../commitUndoEntry';
import { captureMacroUndoSnapshot } from '../macro/captureMacroUndoSnapshot';
import { rollbackMacroAppliedSteps } from '../macro/rollbackMacroAppliedSteps';
import { redo } from '../redo';
import { restoreUndoHistory } from '../restoreUndoHistory';
import { revertActionGroup } from '../revertActionGroup';
import { undo } from '../undo';
import { recordToTree } from '../undoTree/recordToTree';

type Deferred = {
    readonly promise: Promise<void>;
    readonly resolve: () => void;
};

function createDeferred(): Deferred {
    let resolveDeferred!: () => void;
    const promise = new Promise<void>((resolve) => {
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
    recordAction: vi.fn(),
}));

vi.mock('../undoRecordingSettlementPort', () => ({
    runAfterPendingRecordingSettlement: <T>(work: () => Promise<T>) => work(),
}));

vi.mock('../undoReplayPreparationPort', () => ({
    runPreparedUndoReplay: <T>(_input: unknown, work: () => Promise<T>) => work(),
}));

function makeActionEntry(
    id: string,
    overrides: Partial<Pick<ActionUndoEntry, 'groupId' | 'groupLabel' | 'label' | 'action' | 'inverseAction'>> = {}
): ActionUndoEntry {
    const action: AppAction = overrides.action ?? { type: 'togglePlayback' };
    const inverseAction: AppAction | null =
        'inverseAction' in overrides ? (overrides.inverseAction ?? null) : { type: 'toggleRecording' };
    const entry: ActionUndoEntry = {
        kind: 'action',
        id,
        label: overrides.label ?? id,
        timestamp: 0,
        source: 'manual',
        action,
        inverseAction,
    };
    if (overrides.groupId) {
        entry.groupId = overrides.groupId;
    }
    if (overrides.groupLabel) {
        entry.groupLabel = overrides.groupLabel;
    }
    return entry;
}

function makeCallbackEntry(id: string, groupId?: string): CallbackUndoEntry {
    const entry: CallbackUndoEntry = {
        kind: 'callback',
        id,
        label: id,
        timestamp: 0,
        source: 'manual',
        undo: () => undefined,
        redo: () => undefined,
    };
    if (groupId) {
        entry.groupId = groupId;
    }
    return entry;
}

function seedTree(past: readonly UndoEntry[], future: readonly UndoEntry[] = []): void {
    undoTreeStore.set({ tree: createEmptyTree(), enabled: true });
    for (const entry of [...past, ...future]) {
        recordToTree(entry);
    }
    undoStore.set({ past: [...past], future: [...future] });
}

function currentTreeEntryId(): string | null {
    const state = undoTreeStore.value;
    const nodeId = state?.tree.currentNodeId ?? null;
    if (!state || !nodeId) {
        return null;
    }
    return state.tree.nodes[nodeId]?.entry.id ?? null;
}

describe('stale undo/redo history guards (#9153)', () => {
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
        clearUndoHistory();
        undoTreeStore.set({ tree: createEmptyTree(), enabled: true });
    });

    it('drops an in-flight single redo when clearUndoHistory runs before completion', async () => {
        const redone = makeActionEntry('old-r1');
        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            entered.resolve();
            await deferred.promise;
            options?.onCommitted?.();
        });
        seedTree([], [redone]);

        const pendingRedo = redo();
        await entered.promise;
        clearUndoHistory();
        const treeAfterClear = undoTreeStore.value;
        deferred.resolve();
        await pendingRedo;

        expect(undoStore.value).toEqual({ past: [], future: [] });
        expect(undoTreeStore.value).toEqual(treeAfterClear);
    });

    it('drops an in-flight grouped redo when clearUndoHistory runs and a new project already has an edit', async () => {
        const g1 = makeActionEntry('old-g1', { groupId: 'g-old' });
        const g2 = makeActionEntry('old-g2', { groupId: 'g-old' });
        const newEdit = makeActionEntry('new-e1');
        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppActionBatch.mockImplementationOnce(
            async (
                actions: readonly AppAction[],
                options?: { onCommitted?: (committed: readonly AppAction[]) => void }
            ) => {
                entered.resolve();
                await deferred.promise;
                options?.onCommitted?.(actions);
                return { status: 'committed' };
            }
        );
        seedTree([], [g1, g2]);

        const pendingRedo = redo();
        await entered.promise;
        clearUndoHistory();
        commitUndoEntry(newEdit);
        const treeAfterNewEdit = undoTreeStore.value;
        deferred.resolve();
        await pendingRedo;

        expect(undoStore.value).toEqual({ past: [newEdit], future: [] });
        expect(undoTreeStore.value).toEqual(treeAfterNewEdit);
    });

    it('drops an in-flight single undo and emits no conflict notification when cleared mid-replay', async () => {
        const entry = makeActionEntry('old-u1');
        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async () => {
            entered.resolve();
            await deferred.promise;
            throw new AppActionConflictError('toggleRecording', 'diverged');
        });
        seedTree([entry]);

        const pendingUndo = undo();
        await entered.promise;
        clearUndoHistory();
        const treeAfterClear = undoTreeStore.value;
        deferred.resolve();
        const result = await pendingUndo;

        expect(result).toEqual({ headConsumed: false });
        expect(undoStore.value).toEqual({ past: [], future: [] });
        expect(undoTreeStore.value).toEqual(treeAfterClear);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('stops replaying remaining members of a mixed unit when clearUndoHistory runs mid-undo', async () => {
        const older = makeActionEntry('m1', { groupId: 'g-mix' });
        const callback = makeCallbackEntry('m2', 'g-mix');
        const newer = makeActionEntry('m3', { groupId: 'g-mix' });
        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            entered.resolve();
            await deferred.promise;
            options?.onCommitted?.();
        });
        seedTree([older, callback, newer]);

        const pendingUndo = undo();
        await entered.promise;
        clearUndoHistory();
        deferred.resolve();
        const result = await pendingUndo;

        expect(result).toEqual({ headConsumed: false });
        expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
        expect(undoStore.value).toEqual({ past: [], future: [] });
    });

    it('drops an in-flight grouped undo when clearUndoHistory runs mid-replay', async () => {
        const g1 = makeActionEntry('gu1', { groupId: 'g-undo' });
        const g2 = makeActionEntry('gu2', { groupId: 'g-undo' });
        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppActionBatch.mockImplementationOnce(
            async (
                actions: readonly AppAction[],
                options?: { onCommitted?: (committed: readonly AppAction[]) => void }
            ) => {
                entered.resolve();
                await deferred.promise;
                options?.onCommitted?.(actions);
                return { status: 'committed' };
            }
        );
        seedTree([g1, g2]);

        const pendingUndo = undo();
        await entered.promise;
        clearUndoHistory();
        deferred.resolve();
        const result = await pendingUndo;

        expect(result).toEqual({ headConsumed: false });
        expect(undoStore.value).toEqual({ past: [], future: [] });
    });

    it('does not notify or commit a step-over undo when clearUndoHistory runs mid-step', async () => {
        const beneath = makeActionEntry('step-beneath');
        const conflictedHead = makeActionEntry('step-head');
        const deferred = createDeferred();
        const enteredStepOver = createDeferred();
        mocks.getCommandHandler.mockReturnValue({ canReportConflict: true });
        mocks.executeAppAction
            .mockImplementationOnce(async () => {
                throw new AppActionConflictError('toggleRecording', 'head conflict');
            })
            .mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
                enteredStepOver.resolve();
                await deferred.promise;
                options?.onCommitted?.();
            });
        seedTree([beneath, conflictedHead]);

        const pendingUndo = undo({ stepOverConflicts: true });
        await enteredStepOver.promise;
        clearUndoHistory();
        deferred.resolve();
        const result = await pendingUndo;

        expect(result).toEqual({ headConsumed: false });
        expect(undoStore.value).toEqual({ past: [], future: [] });
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
    });

    it('inserts an in-flight single redo before a newer edit E and keeps tree on E', async () => {
        const a = makeActionEntry('A');
        const r = makeActionEntry('R');
        const e = makeActionEntry('E');
        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            entered.resolve();
            await deferred.promise;
            options?.onCommitted?.();
        });
        seedTree([a], [r]);
        undoTreeStore.set({ tree: createEmptyTree(), enabled: true });
        recordToTree(a);

        const pendingRedo = redo();
        await entered.promise;
        commitUndoEntry(e);
        deferred.resolve();
        await pendingRedo;

        expect(undoStore.value?.past.map((entry) => entry.id)).toEqual(['A', 'R', 'E']);
        expect(undoStore.value?.future).toEqual([]);
        expect(currentTreeEntryId()).toBe('E');
    });

    it('inserts an in-flight grouped redo before newer edit E (including empty initialPast) so undo pops E first', async () => {
        const g1 = makeActionEntry('G1', { groupId: 'g-redo' });
        const g2 = makeActionEntry('G2', { groupId: 'g-redo' });
        const e = makeActionEntry('E');
        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppActionBatch.mockImplementationOnce(
            async (
                actions: readonly AppAction[],
                options?: { onCommitted?: (committed: readonly AppAction[]) => void }
            ) => {
                entered.resolve();
                await deferred.promise;
                options?.onCommitted?.(actions);
                return { status: 'committed' };
            }
        );
        undoStore.set({ past: [], future: [g1, g2] });
        undoTreeStore.set({ tree: createEmptyTree(), enabled: true });

        const pendingRedo = redo();
        await entered.promise;
        commitUndoEntry(e);
        deferred.resolve();
        await pendingRedo;

        expect(undoStore.value?.past.map((entry) => entry.id)).toEqual(['G1', 'G2', 'E']);
        expect(undoStore.value?.future).toEqual([]);
        expect(currentTreeEntryId()).toBe('E');

        await undo();
        expect(undoStore.value?.past.map((entry) => entry.id)).toEqual(['G1', 'G2']);
        expect(undoStore.value?.future.map((entry) => entry.id)).toEqual(['E']);

        await undo();
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future.map((entry) => entry.id)).toEqual(['G1', 'G2', 'E']);
    });

    it('removes an undone entry from past without pushing to future when a newer edit lands mid-undo', async () => {
        const u = makeActionEntry('U');
        const e = makeActionEntry('E');
        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            entered.resolve();
            await deferred.promise;
            options?.onCommitted?.();
        });
        seedTree([u]);

        const pendingUndo = undo();
        await entered.promise;
        commitUndoEntry(e);
        deferred.resolve();
        await pendingUndo;

        expect(undoStore.value?.past.map((entry) => entry.id)).toEqual(['E']);
        expect(undoStore.value?.future).toEqual([]);
        expect(currentTreeEntryId()).toBe('E');
    });

    it('does not push an undone entry to future when discardRedoFuture runs mid-undo', async () => {
        const u = makeActionEntry('U');
        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            entered.resolve();
            await deferred.promise;
            options?.onCommitted?.();
        });
        seedTree([u]);

        const pendingUndo = undo();
        await entered.promise;
        discardRedoFuture();
        deferred.resolve();
        await pendingUndo;

        expect(undoStore.value).toEqual({ past: [], future: [] });
    });

    it('drops in-flight redo/undo when reconcileUndoStoreForProject replaces history', async () => {
        reconcileUndoStoreForProject('project-1', () => 'w-1');
        const r = makeActionEntry('R');
        const enteredRedo = createDeferred();
        const deferredRedo = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            enteredRedo.resolve();
            await deferredRedo.promise;
            options?.onCommitted?.();
        });
        seedTree([], [r]);

        const pendingRedo = redo();
        await enteredRedo.promise;
        reconcileUndoStoreForProject('project-2', () => 'w-2');
        deferredRedo.resolve();
        await pendingRedo;

        expect(undoStore.value).toEqual({ past: [], future: [] });

        const u = makeActionEntry('U');
        const enteredUndo = createDeferred();
        const deferredUndo = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            enteredUndo.resolve();
            await deferredUndo.promise;
            options?.onCommitted?.();
        });
        seedTree([u]);

        const pendingUndo = undo();
        await enteredUndo.promise;
        reconcileUndoStoreForProject('project-3', () => 'w-3');
        deferredUndo.resolve();
        await pendingUndo;

        expect(undoStore.value).toEqual({ past: [], future: [] });
    });

    it('drops in-flight redo/undo when restoreUndoHistory replaces history', async () => {
        const restoredEntry = makeActionEntry('restored');
        seedTree([restoredEntry]);
        const snapshot = captureUndoHistory();

        const r = makeActionEntry('R');
        const enteredRedo = createDeferred();
        const deferredRedo = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            enteredRedo.resolve();
            await deferredRedo.promise;
            options?.onCommitted?.();
        });
        seedTree([], [r]);

        const pendingRedo = redo();
        await enteredRedo.promise;
        restoreUndoHistory(snapshot);
        deferredRedo.resolve();
        await pendingRedo;

        expect(undoStore.value?.past.map((entry) => entry.id)).toEqual(['restored']);
        expect(undoStore.value?.future).toEqual([]);

        const u = makeActionEntry('U');
        const enteredUndo = createDeferred();
        const deferredUndo = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async (_action, options?: { onCommitted?: () => void }) => {
            enteredUndo.resolve();
            await deferredUndo.promise;
            options?.onCommitted?.();
        });
        seedTree([u]);

        const pendingUndo = undo();
        await enteredUndo.promise;
        restoreUndoHistory(snapshot);
        deferredUndo.resolve();
        await pendingUndo;

        expect(undoStore.value?.past.map((entry) => entry.id)).toEqual(['restored']);
        expect(undoStore.value?.future).toEqual([]);
    });

    it('stops revertActionGroup from replaying remaining members or committing after clearUndoHistory', async () => {
        const g1 = makeActionEntry('rv1', { groupId: 'g-rev' });
        const g2 = makeActionEntry('rv2', { groupId: 'g-rev' });
        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async () => {
            entered.resolve();
            await deferred.promise;
        });
        seedTree([g1, g2]);

        const pendingRevert = revertActionGroup('g-rev');
        await entered.promise;
        clearUndoHistory();
        deferred.resolve();
        await pendingRevert;

        expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
        expect(undoStore.value).toEqual({ past: [], future: [] });
    });

    it('does not restore pre-clear priorFuture or priorUndoTree during empty-priorPast macro rollback', async () => {
        const priorFutureEntry = makeActionEntry('prior-future');
        seedTree([], [priorFutureEntry]);
        const snapshot = captureMacroUndoSnapshot();
        const priorTree = snapshot.priorUndoTree;
        const applied1 = makeActionEntry('applied-1');
        const applied2 = makeActionEntry('applied-2');
        commitUndoEntry(applied1);
        commitUndoEntry(applied2);

        const entered = createDeferred();
        const deferred = createDeferred();
        mocks.executeAppAction.mockImplementationOnce(async () => {
            entered.resolve();
            await deferred.promise;
        });

        const pendingRollback = rollbackMacroAppliedSteps(snapshot);
        await entered.promise;
        clearUndoHistory();
        const treeAfterClear = undoTreeStore.value;
        deferred.resolve();
        const failure = await pendingRollback;

        expect(failure).toBeNull();
        expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
        expect(undoStore.value).toEqual({ past: [], future: [] });
        expect(undoTreeStore.value).toEqual(treeAfterClear);
        expect(undoTreeStore.value).not.toEqual(priorTree);
    });
});
