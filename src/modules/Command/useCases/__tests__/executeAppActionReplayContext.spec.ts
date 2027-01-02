import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Logger } from '#/infra/logger/types';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    type ActionHandler,
    type AppAction,
    type HandlerDescribeResult,
    type HandlerMaterializationContext,
    type HandlerNoopContext,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { fillCommandRegisteredPorts } from '../../__tests__/fillRegisteredPorts';
import { clearActionReplayCapabilities } from '../../stores/actionReplayCapabilities';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { undoNavigationStore } from '../../stores/undoNavigationStore';
import { undoStore } from '../../stores/undoStore';
import { createUndoEntry } from '../createUndoEntry';
import { executeAppAction } from '../executeAppAction';
import { executeAppActionBatch } from '../executeAppActionBatch';
import { productionBriefAdmissionPort } from '../productionBriefAdmissionPort';
import { recordedHistoryExecutionContext } from '../recordedHistoryExecutionContext';

type SetEditingToolAction = Extract<AppAction, { type: 'setEditingTool' }>;

const mocks = vi.hoisted(() => ({
    logger: {
        error: vi.fn<Logger['error']>(),
        info: vi.fn<Logger['info']>(),
        warn: vi.fn<Logger['warn']>(),
        debug: vi.fn<Logger['debug']>(),
        setWriters: vi.fn<Logger['setWriters']>(),
    } satisfies Logger,
    commitUndoEntry: vi.fn(),
    commitUndoEntries: vi.fn(),
    recordAction: vi.fn(),
    notifyUser: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: mocks.logger }));
vi.mock('../commitUndoEntry', () => ({ commitUndoEntry: mocks.commitUndoEntry }));
vi.mock('../macro/recording/recordAction', () => ({ recordAction: mocks.recordAction }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
const ENTRY_ID = 'recorded-entry';

function currentNavigationRevision(): number {
    return undoNavigationStore.value?.revision ?? 0;
}

type DescribeCall = { action: SetEditingToolAction; context: HandlerValidationContext | undefined };

/** A handler recording what its `describe` and `isNoop` are told, to see how Command labels each dispatch. */
function createObservingHandler(kind: 'project' | 'runtime' = 'project'): {
    handler: ActionHandler<SetEditingToolAction>;
    describeCalls: DescribeCall[];
    executeContexts: (HandlerValidationContext | undefined)[];
    materializeContexts: (HandlerMaterializationContext | undefined)[];
    isNoopContexts: (HandlerNoopContext | undefined)[];
} {
    const describeCalls: DescribeCall[] = [];
    const executeContexts: (HandlerValidationContext | undefined)[] = [];
    const materializeContexts: (HandlerMaterializationContext | undefined)[] = [];
    const isNoopContexts: (HandlerNoopContext | undefined)[] = [];
    const handler: ActionHandler<SetEditingToolAction> = {
        materializeCommandArguments: (_candidate, context) => {
            materializeContexts.push(context);
        },
        execute: (_candidate, context) => {
            executeContexts.push(context);
            return undefined;
        },
        describe: (candidate, context): HandlerDescribeResult => {
            describeCalls.push({ action: candidate, context });
            return { label: 'Set tool', inverseAction: candidate };
        },
        isNoop: (_candidate, context) => {
            isNoopContexts.push(context);
            return false;
        },
        validate: () => true,
        undoable: kind === 'project',
    };
    if (kind === 'runtime') {
        handler.executionKind = 'runtime';
    }
    return { handler, describeCalls, executeContexts, materializeContexts, isNoopContexts };
}

describe('telling a handler a dispatch replays recorded history', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillCommandRegisteredPorts();
        clearHandlerRegistry();
        clearActionReplayCapabilities();
        configureAutomergeStoragePort(null);
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
    });

    it('derives replay and pending redo provenance independently', () => {
        const entry = createUndoEntry('Set tool', action, action);
        const recordedRedo = {
            inverseAction: action,
            isCurrent: () => true,
        };

        expect(recordedHistoryExecutionContext(undefined)).toEqual({});
        expect(recordedHistoryExecutionContext(undefined, recordedRedo)).toEqual({ recordedRedo });
        expect(recordedHistoryExecutionContext(entry.id, recordedRedo)).toEqual({
            replaysRecordedHistory: true,
            recordedRedo,
        });
    });

    it('describes a fresh single dispatch without a context, and judges its no-op without the replay flag', async () => {
        const { handler, describeCalls, materializeContexts, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });

        await executeAppAction(action);

        expect(describeCalls.map((call) => call.context)).toEqual([undefined]);
        expect(materializeContexts).toEqual([undefined]);
        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBeUndefined();
        }
    });

    it('tells the forward-dispatch admission check which dispatch it judges', async () => {
        const { handler, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: { ...handler, admitForwardDispatch: () => null } });

        await executeAppAction(action);
        const freshContexts = isNoopContexts.splice(0);
        // An undo entry without `replaysRecordedAction` still reaches the admission check.
        await executeAppAction(action, { undoEntryId: ENTRY_ID });

        // The admission check reads isNoop first on both routes, so the first read is its own.
        expect(freshContexts[0]).toEqual({});
        expect(isNoopContexts[0]).toEqual({ replaysRecordedHistory: true });
    });

    it('tells isNoop and describe a single replay replays recorded history', async () => {
        const { handler, describeCalls, materializeContexts, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });

        await executeAppAction(action, { undoEntryId: ENTRY_ID, replaysRecordedAction: true });

        expect(describeCalls).toHaveLength(1);
        expect(describeCalls[0]?.context).toEqual({
            actions: [action],
            actionIndex: 0,
            replaysRecordedHistory: true,
        });
        expect(materializeContexts[0]).toMatchObject({
            actions: [action],
            actionIndex: 0,
            undoEntryId: ENTRY_ID,
            replaysRecordedHistory: true,
        });
        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBe(true);
        }
    });

    it('does not advance replay revision when a project handler executes without staging truth', async () => {
        const { handler } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });
        const revision = currentNavigationRevision();

        await executeAppAction(action, { undoEntryId: ENTRY_ID, replaysRecordedAction: true });

        expect(currentNavigationRevision()).toBe(revision);
    });

    it('does not advance replay revision for a runtime-only replay', async () => {
        const { handler } = createObservingHandler('runtime');
        registerHandlerMap({ setEditingTool: handler });
        const revision = currentNavigationRevision();

        await executeAppAction(action, { undoEntryId: ENTRY_ID, replaysRecordedAction: true });

        expect(currentNavigationRevision()).toBe(revision);
    });

    it('does not advance replay revision when a project handler reports no write', async () => {
        const { handler } = createObservingHandler();
        registerHandlerMap({ setEditingTool: { ...handler, execute: () => ({ status: 'no-write' }) } });
        const revision = currentNavigationRevision();

        await executeAppAction(action, { undoEntryId: ENTRY_ID, replaysRecordedAction: true });

        expect(currentNavigationRevision()).toBe(revision);
    });

    it('describes a macro-style recorded replay without entry provenance', async () => {
        const { handler, describeCalls, materializeContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });

        await executeAppAction(action, { replaysRecordedAction: true });

        expect(describeCalls).toHaveLength(1);
        expect(describeCalls[0]?.context).toBeUndefined();
        expect(materializeContexts[0]?.replaysRecordedHistory).toBeUndefined();
    });

    it('describes a fresh batch without the replay flag', async () => {
        const { handler, describeCalls, materializeContexts, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });

        await executeAppActionBatch([action]);

        expect(describeCalls).toHaveLength(1);
        expect(describeCalls[0]?.context?.replaysRecordedHistory).toBeUndefined();
        expect(materializeContexts[0]?.replaysRecordedHistory).toBeUndefined();
        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBeUndefined();
        }
    });

    it('tells describe and every isNoop read a batch replaying recorded entries replays recorded history', async () => {
        const { handler, describeCalls, materializeContexts, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });

        await executeAppActionBatch([action], { undoEntryIds: [ENTRY_ID], skipUndo: true });

        expect(describeCalls).toHaveLength(1);
        expect(describeCalls[0]?.context?.replaysRecordedHistory).toBe(true);
        expect(materializeContexts[0]).toMatchObject({
            actions: [action],
            actionIndex: 0,
            undoEntryId: ENTRY_ID,
            replaysRecordedHistory: true,
        });
        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBe(true);
        }
    });

    it('tells isNoop a compensation check of a replayed step with no inverse replays recorded history', async () => {
        const { handler, isNoopContexts } = createObservingHandler();
        registerHandlerMap({
            setEditingTool: { ...handler, describe: () => ({ label: 'Set tool', inverseAction: null }) },
        });

        await executeAppActionBatch([action], {
            undoEntryIds: [ENTRY_ID],
            skipUndo: true,
            requireCompensation: true,
        });

        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBe(true);
        }
    });

    it('tells isNoop a runtime action replayed through a batch replays recorded history', async () => {
        const { handler, describeCalls, isNoopContexts } = createObservingHandler('runtime');
        registerHandlerMap({ setEditingTool: handler });

        await executeAppActionBatch([action], { undoEntryIds: [ENTRY_ID], skipUndo: true });

        expect(describeCalls.length).toBeGreaterThan(0);
        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBe(true);
        }
    });

    it("tells a runtime handler's isNoop whether a single dispatch replays recorded history", async () => {
        const { handler, isNoopContexts } = createObservingHandler('runtime');
        registerHandlerMap({ setEditingTool: handler });

        await executeAppAction(action);
        const freshContexts = isNoopContexts.splice(0);
        await executeAppAction(action, { undoEntryId: ENTRY_ID });

        expect(freshContexts.length).toBeGreaterThan(0);
        for (const context of freshContexts) {
            expect(context?.replaysRecordedHistory).toBeUndefined();
        }
        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBe(true);
        }
    });

    it('tells describe and isNoop that each member of a multi-action replay batch replays recorded history', async () => {
        const { handler, describeCalls, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });
        const other: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };

        await executeAppActionBatch([action, other], { undoEntryIds: [ENTRY_ID, 'other-entry'], skipUndo: true });

        expect(describeCalls).toHaveLength(2);
        for (const call of describeCalls) {
            expect(call.context?.replaysRecordedHistory).toBe(true);
        }
        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBe(true);
        }
    });

    it('tells batch validate about a pending redo, but not a fresh dispatch or undo', async () => {
        const validateContexts: (HandlerValidationContext | undefined)[] = [];
        const redoCurrentFlags: boolean[] = [];
        const redoAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };
        const undoAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const entry = createUndoEntry('Set tool', redoAction, undoAction);
        registerHandlerMap({
            setEditingTool: {
                execute: () => ({ status: 'written' }),
                describe: () => ({ label: 'Set tool', inverseAction: undoAction }),
                validate: (_candidate, context) => {
                    validateContexts.push(context);
                    if (context.recordedRedo) {
                        redoCurrentFlags.push(context.recordedRedo.isCurrent());
                    }
                    return true;
                },
                undoable: true,
            },
        });
        undoStore.set({ past: [], future: [] });
        try {
            await executeAppActionBatch([redoAction]);
            undoStore.set({ past: [entry], future: [] });
            await executeAppActionBatch([undoAction], {
                undoEntryIds: [entry.id],
                skipUndo: true,
                skipMacroRecording: true,
            });
            undoStore.set({ past: [], future: [entry] });
            await executeAppActionBatch([redoAction], {
                undoEntryIds: [entry.id],
                skipUndo: true,
                skipMacroRecording: true,
            });
        } finally {
            undoStore.set({ past: [], future: [] });
        }

        expect(validateContexts).toHaveLength(3);
        expect(validateContexts[0]?.replaysRecordedHistory).toBeUndefined();
        expect(validateContexts[0]?.recordedRedo).toBeUndefined();
        expect(validateContexts[1]?.replaysRecordedHistory).toBe(true);
        expect(validateContexts[1]?.recordedRedo).toBeUndefined();
        expect(validateContexts[2]?.replaysRecordedHistory).toBe(true);
        expect(validateContexts[2]?.recordedRedo?.inverseAction).toBe(undoAction);
        expect(redoCurrentFlags).toEqual([true]);
    });

    it('tells a real single replay abort that it replays recorded history', async () => {
        const abortContexts: (HandlerValidationContext | undefined)[] = [];
        const revision = currentNavigationRevision();
        registerHandlerMap({
            setEditingTool: {
                execute: () => {
                    throw new Error('abort after write');
                },
                describe: () => ({ label: 'Set tool', inverseAction: null }),
                prepareAbort: (_candidate, context) => {
                    abortContexts.push(context);
                    return () => undefined;
                },
                validate: () => true,
                undoable: true,
                requiresAbortCompensation: false,
            },
        });

        await expect(executeAppAction(action, { undoEntryId: ENTRY_ID, replaysRecordedAction: true })).rejects.toThrow(
            'abort after write'
        );

        expect(abortContexts).toHaveLength(1);
        expect(abortContexts[0]?.replaysRecordedHistory).toBe(true);
        expect(abortContexts[0]?.actions).toEqual([action]);
        expect(abortContexts[0]?.actionIndex).toBe(0);
        expect(currentNavigationRevision()).toBe(revision);
    });

    it('tells a real batch replay abort that it replays recorded history', async () => {
        const abortContexts: (HandlerValidationContext | undefined)[] = [];
        const revision = currentNavigationRevision();
        registerHandlerMap({
            setEditingTool: {
                execute: () => {
                    throw new Error('abort after write');
                },
                describe: () => ({ label: 'Set tool', inverseAction: null }),
                prepareAbort: (_candidate, context) => {
                    abortContexts.push(context);
                    return () => undefined;
                },
                validate: () => true,
                undoable: true,
                requiresAbortCompensation: false,
            },
        });

        const result = await executeAppActionBatch([action], { undoEntryIds: [ENTRY_ID], skipUndo: true });

        expect(result.status).toBe('failed');
        expect(currentNavigationRevision()).toBe(revision);
        expect(abortContexts).toHaveLength(1);
        expect(abortContexts[0]?.replaysRecordedHistory).toBe(true);
        expect(abortContexts[0]?.actions).toEqual([action]);
        expect(abortContexts[0]?.actionIndex).toBe(0);
    });

    it('tells a single redo describe the pending entry forward origin', async () => {
        const { handler, describeCalls, executeContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });
        const entry = createUndoEntry('Set tool', action, action);
        entry.forwardOrigin = 'revert';
        undoStore.set({ past: [], future: [entry] });
        try {
            await executeAppAction(action, {
                undoEntryId: entry.id,
                skipUndo: true,
                skipMacroRecording: true,
                replaysRecordedAction: true,
            });
        } finally {
            undoStore.set({ past: [], future: [] });
        }

        expect(describeCalls).toHaveLength(1);
        expect(describeCalls[0]?.context?.replaysRecordedHistory).toBe(true);
        expect(describeCalls[0]?.context?.recordedRedo?.inverseAction).toEqual(action);
        expect(describeCalls[0]?.context?.recordedRedo?.forwardOrigin).toBe('revert');
        expect(executeContexts[0]?.replaysRecordedHistory).toBe(true);
        expect(executeContexts[0]?.recordedRedo?.inverseAction).toEqual(action);
        expect(executeContexts[0]?.recordedRedo?.forwardOrigin).toBe('revert');
    });

    it('tells batch describe and execute the pending redo entry', async () => {
        const { handler, describeCalls, executeContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });
        const entry = createUndoEntry('Set tool', action, action);
        entry.forwardOrigin = 'revert';
        undoStore.set({ past: [], future: [entry] });
        try {
            await executeAppActionBatch([action], {
                undoEntryIds: [entry.id],
                skipUndo: true,
                skipMacroRecording: true,
            });
        } finally {
            undoStore.set({ past: [], future: [] });
        }

        expect(describeCalls).toHaveLength(1);
        expect(describeCalls[0]?.context?.replaysRecordedHistory).toBe(true);
        expect(describeCalls[0]?.context?.recordedRedo?.inverseAction).toEqual(action);
        expect(describeCalls[0]?.context?.recordedRedo?.forwardOrigin).toBe('revert');
        expect(executeContexts).toHaveLength(1);
        expect(executeContexts[0]?.replaysRecordedHistory).toBe(true);
        expect(executeContexts[0]?.recordedRedo?.inverseAction).toEqual(action);
        expect(executeContexts[0]?.recordedRedo?.forwardOrigin).toBe('revert');
    });
});
