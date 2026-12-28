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
    type HandlerNoopContext,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { fillCommandRegisteredPorts } from '../../__tests__/fillRegisteredPorts';
import { clearActionReplayCapabilities } from '../../stores/actionReplayCapabilities';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { executeAppAction } from '../executeAppAction';
import { executeAppActionBatch } from '../executeAppActionBatch';
import { productionBriefAdmissionPort } from '../productionBriefAdmissionPort';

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

type DescribeCall = { action: SetEditingToolAction; context: HandlerValidationContext | undefined };

/** A handler recording what its `describe` and `isNoop` are told, to see how Command labels each dispatch. */
function createObservingHandler(kind: 'project' | 'runtime' = 'project'): {
    handler: ActionHandler<SetEditingToolAction>;
    describeCalls: DescribeCall[];
    isNoopContexts: (HandlerNoopContext | undefined)[];
} {
    const describeCalls: DescribeCall[] = [];
    const isNoopContexts: (HandlerNoopContext | undefined)[] = [];
    const handler: ActionHandler<SetEditingToolAction> = {
        execute: () => undefined,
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
    return { handler, describeCalls, isNoopContexts };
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

    it('describes a fresh single dispatch without a context, and judges its no-op without the replay flag', async () => {
        const { handler, describeCalls, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });

        await executeAppAction(action);

        expect(describeCalls.map((call) => call.context)).toEqual([undefined]);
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

    it('tells isNoop a single replay replays recorded history but describes it without a context', async () => {
        const { handler, describeCalls, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });

        await executeAppAction(action, { undoEntryId: ENTRY_ID, replaysRecordedAction: true });

        // Handlers read a present context as "inside a batch", so an unbound single replay must not carry one.
        expect(describeCalls).toHaveLength(1);
        expect(describeCalls[0]?.context).toBeUndefined();
        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBe(true);
        }
    });

    it('describes a fresh batch without the replay flag', async () => {
        const { handler, describeCalls, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });

        await executeAppActionBatch([action]);

        expect(describeCalls).toHaveLength(1);
        expect(describeCalls[0]?.context?.replaysRecordedHistory).toBeUndefined();
        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBeUndefined();
        }
    });

    it('tells every isNoop read a batch replaying recorded entries replays recorded history, but not describe', async () => {
        const { handler, describeCalls, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });

        await executeAppActionBatch([action], { undoEntryIds: [ENTRY_ID], skipUndo: true });

        // Describes outside Yeast read the flag to change what they describe, so Command never sets it for them.
        expect(describeCalls).toHaveLength(1);
        expect(describeCalls[0]?.context?.replaysRecordedHistory).toBeUndefined();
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

    it('tells isNoop, but not describe, that each member of a multi-action replay batch replays recorded history', async () => {
        const { handler, describeCalls, isNoopContexts } = createObservingHandler();
        registerHandlerMap({ setEditingTool: handler });
        const other: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };

        await executeAppActionBatch([action, other], { undoEntryIds: [ENTRY_ID, 'other-entry'], skipUndo: true });

        expect(describeCalls).toHaveLength(2);
        for (const call of describeCalls) {
            expect(call.context?.replaysRecordedHistory).toBeUndefined();
        }
        expect(isNoopContexts.length).toBeGreaterThan(0);
        for (const context of isNoopContexts) {
            expect(context?.replaysRecordedHistory).toBe(true);
        }
    });
});
