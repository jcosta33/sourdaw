import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { createStore } from '#/infra/store/createStore';
import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';
import * as notifyUserModule from '#/utils/Notification/notifyUser';

import { AppActionCommittedError, AppActionConflictError } from '../../errors/AppActionExecutionError';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { legacyInverseReplayAdmission } from '../legacyInverseReplayAdmission';
import { undo } from '../undo';
import { undoRecordingSettlementPort } from '../undoRecordingSettlementPort';
import { UNDO_CONFLICT } from '../undoResult';

import type { ActionUndoEntry, CallbackUndoEntry, UndoEntry } from '../../models/UndoEntry';

const mocks = vi.hoisted(() => ({
    undoStoreValue: {
        value: {
            past: [] as UndoEntry[],
            future: [] as UndoEntry[],
        },
    },
    undoStoreSet: vi.fn<(state: import('../../stores/undoStore').UndoStoreState) => void>(),
    executeAppAction: vi.fn<typeof import('../executeAppAction').executeAppAction>(),
    executeAppActionBatch: vi.fn<typeof import('../executeAppActionBatch').executeAppActionBatch>(),
    undoTreeMoveTo: vi.fn<(currentEntryId: string | null) => void>(),
}));

vi.mock('../../stores/undoStore', () => ({
    undoStore: {
        get value() {
            return mocks.undoStoreValue.value;
        },
        set: mocks.undoStoreSet,
    },
}));

vi.mock('../executeAppAction', () => ({
    executeAppAction: mocks.executeAppAction,
}));

vi.mock('../executeAppActionBatch', () => ({
    executeAppActionBatch: mocks.executeAppActionBatch,
}));

vi.mock('../undoTree/undoTreeMoveTo', () => ({
    undoTreeMoveTo: mocks.undoTreeMoveTo,
}));

function actionEntry(overrides: Partial<ActionUndoEntry> = {}): ActionUndoEntry {
    return {
        kind: 'action',
        id: 'e1',
        label: 'Test',
        timestamp: 0,
        source: 'manual',
        action: { type: 'togglePlayback' },
        inverseAction: { type: 'toggleRecording' },
        ...overrides,
    };
}

function callbackEntry(overrides: Partial<CallbackUndoEntry> = {}): CallbackUndoEntry {
    return {
        kind: 'callback',
        id: 'callback-1',
        label: 'Callback',
        timestamp: 0,
        source: 'manual',
        undo: vi.fn(),
        redo: vi.fn(),
        ...overrides,
    };
}

describe('undo', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        mocks.undoStoreSet.mockReset();
        mocks.undoStoreSet.mockImplementation((state) => {
            mocks.undoStoreValue.value = state;
        });
        mocks.executeAppAction.mockReset();
        mocks.executeAppAction.mockImplementation(async (_action, options) => {
            options?.onCommitted?.();
        });
        mocks.executeAppActionBatch.mockReset();
        mocks.executeAppActionBatch.mockResolvedValue({ status: 'executed', actions: [] });
        mocks.undoTreeMoveTo.mockReset();
        mocks.undoStoreValue.value = { past: [], future: [] };
        clearHandlerRegistry();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
    });

    it('notifies once after a successful callback undo settles the history', async () => {
        const entry = callbackEntry();
        mocks.undoStoreValue.value = { past: [entry], future: [] };
        const onCommitted = vi.fn(() => expect(mocks.undoStoreValue.value).toEqual({ past: [], future: [entry] }));
        await expect(undo({ onCommitted })).resolves.toEqual({ headConsumed: true });
        expect(onCommitted).toHaveBeenCalledOnce();
    });

    it.each([{ past: [] }, { past: [actionEntry({ inverseAction: null })] }])(
        'does not notify when only empty or inert history is consumed',
        async ({ past }) => {
            mocks.undoStoreValue.value = { past, future: [] };
            const onCommitted = vi.fn();
            await undo({ onCommitted });
            expect(onCommitted).not.toHaveBeenCalled();
            expect(mocks.undoStoreValue.value.past).toEqual([]);
        }
    );

    it('should execute inverseAction with skipUndo and move the entry to future', async () => {
        const entry = actionEntry();
        mocks.undoStoreValue.value = { past: [entry], future: [] };

        await undo();

        expect(mocks.executeAppAction).toHaveBeenCalledWith(
            { type: 'toggleRecording' },
            {
                skipUndo: true,
                skipMacroRecording: true,
                replaysRecordedAction: true,
                undoEntryId: entry.id,
                onCommitted: expect.any(Function),
            }
        );
        expect(mocks.undoStoreSet).toHaveBeenCalledWith({
            past: [],
            future: [entry],
        });
        expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith(null);
    });

    it('should run callback undo entries without action replay', async () => {
        const undoFn = vi.fn();
        const entry = callbackEntry({ undo: undoFn });
        mocks.undoStoreValue.value = { past: [entry], future: [] };

        await undo();

        expect(undoFn).toHaveBeenCalledTimes(1);
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        expect(mocks.undoStoreSet).toHaveBeenCalledWith({
            past: [],
            future: [entry],
        });
    });

    it('keeps a callback entry on past and notifies once when its undo returns UNDO_CONFLICT', async () => {
        const emit = vi.fn(() => Promise.resolve());
        setNotificationEventBus({ emit, on: () => () => undefined });
        const undoFn = vi.fn(() => UNDO_CONFLICT);
        const entry = callbackEntry({ label: 'Bounce Selection', undo: undoFn });
        mocks.undoStoreValue.value = { past: [entry], future: [] };

        await expect(undo()).resolves.toEqual({ headConsumed: false });

        expect(undoFn).toHaveBeenCalledOnce();
        expect(mocks.undoStoreValue.value).toEqual({ past: [entry], future: [] });
        expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
        expect(emit).toHaveBeenCalledTimes(1);
        expect(emit).toHaveBeenCalledWith('ui.notify', {
            message: 'Cannot undo "Bounce Selection": project state has changed',
            level: 'warning',
            action: undefined,
        });
    });

    it('waits for undoRecordingSettlementPort before reading undoStore and executing undo (#5589)', async () => {
        const e1 = actionEntry({ id: 'e1', label: 'E1' });
        const e2 = actionEntry({ id: 'e2', label: 'E2' });
        const entered = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();

        undoRecordingSettlementPort.setProvider(async () => {
            entered.resolve();
            await gate.promise;
        });

        mocks.undoStoreValue.value = { past: [e1], future: [] };

        let settled = false;
        const undoPromise = undo().then((result) => {
            settled = true;
            return result;
        });
        await entered.promise;

        expect(settled).toBe(false);
        expect(mocks.executeAppAction).not.toHaveBeenCalled();

        mocks.undoStoreValue.value = { past: [e1, e2], future: [] };
        gate.resolve();

        await expect(undoPromise).resolves.toEqual({ headConsumed: true });
        expect(mocks.undoStoreValue.value.past).toEqual([e1]);
        expect(mocks.undoStoreValue.value.future).toEqual([e2]);
        expect(mocks.executeAppAction).toHaveBeenCalledExactlyOnceWith(
            e2.inverseAction,
            expect.objectContaining({ undoEntryId: e2.id })
        );
    });

    it('waits for in-flight take commit settlement before undoing when past starts empty (#5589)', async () => {
        const e1 = actionEntry({ id: 'e1', label: 'E1' });
        const entered = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();

        undoRecordingSettlementPort.setProvider(async () => {
            entered.resolve();
            await gate.promise;
        });

        mocks.undoStoreValue.value = { past: [], future: [] };

        let settled = false;
        const undoPromise = undo().then((result) => {
            settled = true;
            return result;
        });
        await entered.promise;

        expect(settled).toBe(false);
        expect(mocks.executeAppAction).not.toHaveBeenCalled();

        mocks.undoStoreValue.value = { past: [e1], future: [] };
        gate.resolve();

        const result = await undoPromise;
        expect(result).toEqual({ headConsumed: true });
        expect(mocks.undoStoreValue.value.past).toEqual([]);
        expect(mocks.undoStoreValue.value.future).toEqual([e1]);
        expect(mocks.executeAppAction).toHaveBeenCalledExactlyOnceWith(
            e1.inverseAction,
            expect.objectContaining({ undoEntryId: e1.id })
        );
    });

    it('preserves a normal commit made while callback undo yields', async () => {
        const concurrent = actionEntry({ id: 'concurrent' });
        const entry = callbackEntry({
            undo: () => {
                mocks.undoStoreValue.value = { past: [entry, concurrent], future: [] };
            },
        });
        mocks.undoStoreValue.value = { past: [entry], future: [] };

        await undo();

        expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [concurrent], future: [entry] });
    });

    it('should undo a whole group newest-first and move it to future in original order', async () => {
        const previous = actionEntry({ id: 'previous' });
        const first = actionEntry({
            id: 'group-1',
            label: 'First',
            action: { type: 'togglePlayback' },
            inverseAction: { type: 'toggleRecording' },
            groupId: 'group',
        });
        const second = actionEntry({
            id: 'group-2',
            label: 'Second',
            action: { type: 'toggleLoop' },
            inverseAction: { type: 'stopPlayback' },
            groupId: 'group',
        });
        const future = actionEntry({ id: 'future' });
        mocks.undoStoreValue.value = { past: [previous, first, second], future: [future] };

        await undo();

        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        expect(mocks.executeAppActionBatch).toHaveBeenCalledWith(
            [{ type: 'stopPlayback' }, { type: 'toggleRecording' }],
            {
                skipUndo: true,
                skipMacroRecording: true,
                source: 'manual',
                undoEntryIds: [second.id, first.id],
                onCommitted: expect.any(Function),
            }
        );
        expect(mocks.undoStoreSet).toHaveBeenCalledWith({
            past: [previous],
            future: [first, second, future],
        });
        expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith('previous');
    });

    it.each([false, true])(
        'notifies once for a group only when its batch reports applied actions: %s',
        async (written) => {
            const first = actionEntry({ id: 'group-1', groupId: 'group' });
            const second = actionEntry({ id: 'group-2', groupId: 'group' });
            mocks.undoStoreValue.value = { past: [first, second], future: [] };
            mocks.executeAppActionBatch.mockImplementation(async (actions, options) => {
                options?.onCommitted?.(written ? actions : []);
                return { status: written ? 'committed' : 'no-op', actions: [] };
            });
            const onCommitted = vi.fn();
            await undo({ onCommitted });
            expect(onCommitted).toHaveBeenCalledTimes(written ? 1 : 0);
            expect(mocks.undoStoreValue.value).toEqual({ past: [], future: [first, second] });
        }
    );

    it('keeps an atomic group whose replay conflicts on past, retryable, with nothing moved to future', async () => {
        const first = actionEntry({ id: 'group-1', groupId: 'group' });
        const second = actionEntry({ id: 'group-2', inverseAction: { type: 'stopPlayback' }, groupId: 'group' });
        mocks.undoStoreValue.value = { past: [first, second], future: [] };
        setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
        mocks.executeAppActionBatch.mockResolvedValue({
            status: 'conflicted',
            reason: 'The project changed since the group was applied',
            actions: [],
        });

        await expect(undo()).resolves.toEqual({ headConsumed: false });

        expect(mocks.undoStoreValue.value).toEqual({ past: [first, second], future: [] });
        expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
    });

    it('advances the stacks past a group whose batch committed with a warning, then rethrows it as committed', async () => {
        const previous = actionEntry({ id: 'previous' });
        const first = actionEntry({ id: 'group-1', groupId: 'group' });
        const second = actionEntry({ id: 'group-2', inverseAction: { type: 'stopPlayback' }, groupId: 'group' });
        mocks.undoStoreValue.value = { past: [previous, first, second], future: [] };
        mocks.executeAppActionBatch.mockResolvedValue({
            status: 'committed-with-warning',
            warning: 'Effects are still settling',
            actions: [],
        });

        const onCommitted = vi.fn();
        const undone = undo({ onCommitted });

        await expect(undone).rejects.toBeInstanceOf(AppActionCommittedError);
        await expect(undone).rejects.toMatchObject({ cause: new Error('Effects are still settling') });
        expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [previous], future: [first, second] });
        expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith('previous');
        expect(onCommitted).toHaveBeenCalledOnce();
    });

    it('de-groups legacy mixed singleton history before undoing only the newest entry', async () => {
        registerHandlerMap({
            setEditingTool: {
                batchExecution: 'singleton',
                execute: () => ({ status: 'written' }),
                describe: () => ({ label: 'Set editing tool', inverseAction: null }),
                undoable: true,
            },
        });
        const singleton = actionEntry({
            id: 'singleton',
            action: { type: 'setEditingTool', payload: { tool: 'marquee' } },
            inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
            groupId: 'legacy-group',
            groupLabel: 'Legacy group',
        });
        const companion = actionEntry({
            id: 'companion',
            action: { type: 'toggleLoop' },
            inverseAction: { type: 'toggleLoop' },
            groupId: 'legacy-group',
            groupLabel: 'Legacy group',
        });
        mocks.undoStoreValue.value = { past: [singleton, companion], future: [] };

        await undo();

        expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
        expect(mocks.executeAppAction).toHaveBeenCalledWith(companion.inverseAction, {
            undoEntryId: companion.id,
            onCommitted: expect.any(Function),
            skipUndo: true,
            skipMacroRecording: true,
            replaysRecordedAction: true,
        });
        expect(mocks.undoStoreSet).toHaveBeenLastCalledWith({
            past: [expect.not.objectContaining({ groupId: 'legacy-group' })],
            future: [expect.not.objectContaining({ groupId: 'legacy-group' })],
        });
    });

    it('should drop an inert action entry instead of leaving it to wedge the stack', async () => {
        const entry = actionEntry({ inverseAction: null });
        mocks.undoStoreValue.value = { past: [entry], future: [] };

        await undo();

        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [], future: [] });
        expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith(null);
    });

    it('should skip an inert top entry and undo the undoable entry beneath it', async () => {
        const undoable = actionEntry({ id: 'undoable' });
        const inert = actionEntry({ id: 'inert', inverseAction: null });
        mocks.undoStoreValue.value = { past: [undoable, inert], future: [] };

        await undo();

        expect(mocks.executeAppAction).toHaveBeenCalledWith(
            { type: 'toggleRecording' },
            {
                skipUndo: true,
                skipMacroRecording: true,
                replaysRecordedAction: true,
                undoEntryId: undoable.id,
                onCommitted: expect.any(Function),
            }
        );
        // The inert entry is dropped without reaching future: nothing was undone for
        // it, so redo must never re-apply its action.
        expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [], future: [undoable] });
        expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith(null);
    });

    it('should drop a fully inert group and undo the entry beneath it', async () => {
        const undoable = actionEntry({ id: 'undoable' });
        const inert_one = actionEntry({ id: 'inert-1', inverseAction: null, groupId: 'group' });
        const inert_two = actionEntry({ id: 'inert-2', inverseAction: null, groupId: 'group' });
        mocks.undoStoreValue.value = { past: [undoable, inert_one, inert_two], future: [] };

        await undo();

        expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
        expect(mocks.executeAppAction).toHaveBeenCalledWith(
            { type: 'toggleRecording' },
            {
                skipUndo: true,
                skipMacroRecording: true,
                replaysRecordedAction: true,
                undoEntryId: undoable.id,
                onCommitted: expect.any(Function),
            }
        );
        expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [], future: [undoable] });
    });

    it('should move only the undoable entries of a mixed group to future', async () => {
        const previous = actionEntry({ id: 'previous' });
        const inert = actionEntry({ id: 'inert', inverseAction: null, groupId: 'group' });
        const real = actionEntry({
            id: 'real',
            action: { type: 'toggleLoop' },
            inverseAction: { type: 'stopPlayback' },
            groupId: 'group',
        });
        mocks.undoStoreValue.value = { past: [previous, inert, real], future: [] };

        await undo();

        expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
        expect(mocks.executeAppAction).toHaveBeenCalledWith(
            { type: 'stopPlayback' },
            {
                skipUndo: true,
                skipMacroRecording: true,
                replaysRecordedAction: true,
                undoEntryId: real.id,
                onCommitted: expect.any(Function),
            }
        );
        expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [previous], future: [real] });
        expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith('previous');
    });

    it('should empty a stack of only inert entries without touching future', async () => {
        const inert_one = actionEntry({ id: 'inert-1', inverseAction: null });
        const inert_two = actionEntry({ id: 'inert-2', inverseAction: null });
        const future = actionEntry({ id: 'future' });
        mocks.undoStoreValue.value = { past: [inert_one, inert_two], future: [future] };

        await undo();

        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [], future: [future] });
        expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith(null);
    });

    it('should serialize overlapping undo calls so one entry is not popped twice', async () => {
        const entry = actionEntry();
        mocks.undoStoreSet.mockImplementation((next) => {
            mocks.undoStoreValue.value = next;
        });
        mocks.executeAppAction.mockImplementation(async () => {
            await Promise.resolve();
        });
        mocks.undoStoreValue.value = { past: [entry], future: [] };

        await Promise.all([undo(), undo()]);

        expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
        expect(mocks.undoStoreSet).toHaveBeenCalledTimes(1);
        expect(mocks.undoStoreValue.value).toEqual({ past: [], future: [entry] });
    });

    it('replays a keyless legacy trim inverse as the explicit anchorless restoration (#5198)', async () => {
        // New trim entries always carry `loopOriginBeat` at capture time, so a
        // payload without the field is a legacy entry whose pre-action clip
        // was anchorless by construction. Dispatching it as-is would run the
        // fresh-action mint law and mint an anchor the pre-action state never
        // carried; the seam normalizes it to the explicit `null` form.
        const entry = actionEntry({
            action: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 4 } },
            inverseAction: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 2 } },
        });
        mocks.undoStoreValue.value = { past: [entry], future: [] };

        await undo();

        expect(mocks.executeAppAction).toHaveBeenCalledWith(
            { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 2, loopOriginBeat: null } },
            {
                skipUndo: true,
                skipMacroRecording: true,
                replaysRecordedAction: true,
                undoEntryId: entry.id,
                authorizeFirstHandler: expect.any(Function),
                onCommitted: expect.any(Function),
            }
        );
    });

    it('replays a keyless legacy loop inverse with an anchorless replacement (#5198)', async () => {
        const entry = actionEntry({
            action: { type: 'setClipLoop', payload: { clipId: 'c1', enabled: false } },
            inverseAction: {
                type: 'restoreClipLoop',
                payload: {
                    clipId: 'c1',
                    expected: { present: true, enabled: false },
                    replacement: { present: true, enabled: true },
                },
            },
        });
        mocks.undoStoreValue.value = { past: [entry], future: [] };

        await undo();

        // The replacement — the state put back — normalizes to the explicit
        // anchorless form; the expected snapshot is untouched, because the
        // compare-and-swap guard reads only presence and enabled.
        expect(mocks.executeAppAction).toHaveBeenCalledWith(
            {
                type: 'restoreClipLoop',
                payload: {
                    clipId: 'c1',
                    expected: { present: true, enabled: false },
                    replacement: { present: true, enabled: true, loopOriginBeat: null },
                },
            },
            {
                skipUndo: true,
                skipMacroRecording: true,
                replaysRecordedAction: true,
                undoEntryId: entry.id,
                onCommitted: expect.any(Function),
            }
        );
    });

    it('dispatches inverses that already carry the anchor field untouched (#5198)', async () => {
        // Entries recorded after the field existed always carry it — a value
        // or `null` — and both replay exactly what was captured. (The `null`
        // pass-through is also asserted by the grouped batch pin above.)
        const valued = actionEntry({
            action: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 4 } },
            inverseAction: {
                type: 'trimClipStart',
                payload: { clipId: 'c1', newStartBeat: 2, loopOriginBeat: 0 },
            },
        });
        mocks.undoStoreValue.value = { past: [valued], future: [] };

        await undo();

        expect(mocks.executeAppAction).toHaveBeenCalledWith(
            { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 2, loopOriginBeat: 0 } },
            {
                skipUndo: true,
                skipMacroRecording: true,
                replaysRecordedAction: true,
                undoEntryId: valued.id,
                authorizeFirstHandler: expect.any(Function),
                onCommitted: expect.any(Function),
            }
        );
    });

    it('normalizes grouped legacy inverses in the atomic batch too (#5198)', async () => {
        const first = actionEntry({
            id: 'group-1',
            action: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 4 } },
            inverseAction: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 2 } },
            groupId: 'group',
        });
        const second = actionEntry({
            id: 'group-2',
            action: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 6 } },
            inverseAction: {
                type: 'trimClipStart',
                payload: { clipId: 'c1', newStartBeat: 4, loopOriginBeat: null },
            },
            groupId: 'group',
        });
        mocks.undoStoreValue.value = { past: [first, second], future: [] };

        await undo();

        expect(mocks.executeAppActionBatch).toHaveBeenCalledWith(
            [
                { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 4, loopOriginBeat: null } },
                { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 2, loopOriginBeat: null } },
            ],
            {
                skipUndo: true,
                skipMacroRecording: true,
                source: 'manual',
                undoEntryIds: [second.id, first.id],
                preExecutionValidation: expect.any(Function),
                onCommitted: expect.any(Function),
            }
        );
    });

    it('keeps callback CRDT writes deferred when no sibling entry carries prepareSiblingReplay', async () => {
        const doc: Record<string, unknown> = { editingTool: { tool: 'select' } };
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
            },
        });
        const storage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
        storage.hydrate?.();
        const store = createStore<{ tool: string }>({
            storage,
            initialData: { tool: 'select' },
        });

        const entry = callbackEntry({
            id: 'cb-deferred',
            undo: () => {
                store.set({ tool: 'marquee' });
            },
        });
        mocks.undoStoreValue.value = { past: [entry], future: [] };

        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(doc.editingTool).toEqual({ tool: 'select' });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        flushAutomergeStorageWrites();
        expect(doc.editingTool).toEqual({ tool: 'marquee' });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('commits callback CRDT writes synchronously before afterReplay when a sibling carries prepareSiblingReplay', async () => {
        const doc: Record<string, unknown> = { editingTool: { tool: 'select' } };
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
            },
        });
        const storage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
        storage.hydrate?.();
        const store = createStore<{ tool: string }>({
            storage,
            initialData: { tool: 'select' },
        });

        let observedInAfterReplay: unknown;
        const sibling = callbackEntry({
            id: 'sibling-observer',
            prepareSiblingReplay: () => () => {
                observedInAfterReplay = structuredClone(doc.editingTool);
            },
        });
        const entry = callbackEntry({
            id: 'cb-sync',
            undo: () => {
                store.set({ tool: 'marquee' });
            },
        });
        mocks.undoStoreValue.value = { past: [sibling, entry], future: [] };

        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(doc.editingTool).toEqual({ tool: 'marquee' });
        expect(observedInAfterReplay).toEqual({ tool: 'marquee' });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    describe('legacy trim inverse checked against whole mixed undo group (#6087)', () => {
        const legacyTrimInverse = {
            type: 'trimClipStart' as const,
            payload: { clipId: 'c1', newStartBeat: 2 },
        };
        const normalizedLegacyTrimInverse = {
            type: 'trimClipStart' as const,
            payload: { clipId: 'c1', newStartBeat: 2, loopOriginBeat: null },
        };
        const moveClipInverse = {
            type: 'moveClip' as const,
            payload: { clipId: 'c1', trackId: 't1', startBeat: 0 },
        };
        const renameClipInverse = {
            type: 'renameClip' as const,
            payload: { clipId: 'c1', name: 'Original' },
        };

        let admitSpy: ReturnType<
            typeof vi.fn<(actions: readonly import('#/utils/handlerContract').AppAction[]) => string | null>
        >;
        let readSpy: ReturnType<typeof vi.spyOn>;
        let notifySpy: ReturnType<typeof vi.spyOn>;

        beforeEach(() => {
            admitSpy = vi.fn();
            readSpy = vi
                .spyOn(legacyInverseReplayAdmission, 'read')
                .mockReturnValue({ getLegacyTrimInverseReplayFailure: admitSpy });
            notifySpy = vi.spyOn(notifyUserModule, 'notifyUser').mockImplementation(() => undefined);
        });

        afterEach(() => {
            readSpy.mockRestore();
            notifySpy.mockRestore();
        });

        it('refuses [legacyTrim, moveClip, callback] up front without executing any member', async () => {
            const cbUndo = vi.fn();
            const trim = actionEntry({
                id: 'trim',
                label: 'Trim clip start',
                action: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 4 } },
                inverseAction: legacyTrimInverse,
                groupId: 'mixed',
            });
            const move = actionEntry({
                id: 'move',
                label: 'Move clip',
                action: { type: 'moveClip', payload: { clipId: 'c1', trackId: 't1', startBeat: 4 } },
                inverseAction: moveClipInverse,
                groupId: 'mixed',
            });
            const callback = callbackEntry({ id: 'cb', label: 'Callback', undo: cbUndo, groupId: 'mixed' });
            mocks.undoStoreValue.value = { past: [trim, move, callback], future: [] };

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            expect(cbUndo).not.toHaveBeenCalled();
            expect(mocks.executeAppAction).not.toHaveBeenCalled();
            expect(mocks.undoStoreValue.value).toEqual({ past: [trim, move, callback], future: [] });
            expect(notifySpy).toHaveBeenCalledExactlyOnceWith(
                'Cannot undo "Callback": project state has changed',
                'warning'
            );
        });

        it('refuses [legacyTrim, callback, renameClip] up front before renameClip or callback runs', async () => {
            const cbUndo = vi.fn();
            const trim = actionEntry({
                id: 'trim',
                label: 'Trim clip start',
                action: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 4 } },
                inverseAction: legacyTrimInverse,
                groupId: 'mixed',
            });
            const callback = callbackEntry({ id: 'cb', label: 'Callback', undo: cbUndo, groupId: 'mixed' });
            const rename = actionEntry({
                id: 'rename',
                label: 'Rename clip',
                action: { type: 'renameClip', payload: { clipId: 'c1', name: 'New' } },
                inverseAction: renameClipInverse,
                groupId: 'mixed',
            });
            mocks.undoStoreValue.value = { past: [trim, callback, rename], future: [] };

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            expect(mocks.executeAppAction).not.toHaveBeenCalled();
            expect(cbUndo).not.toHaveBeenCalled();
            expect(mocks.undoStoreValue.value).toEqual({ past: [trim, callback, rename], future: [] });
            expect(notifySpy).toHaveBeenCalledTimes(1);
        });

        it('passes the full remaining inverse list on moveClip in [legacyTrim, inert, moveClip] and refuses without partial undo', async () => {
            admitSpy.mockReturnValue('An earlier inverse cannot prove the legacy trim coordinates');
            mocks.executeAppAction.mockImplementation(async (action, options) => {
                const refusal = options?.authorizeFirstHandler?.();
                if (refusal !== null && refusal !== undefined) {
                    throw new AppActionConflictError(action.type, refusal);
                }
                options?.onCommitted?.();
            });
            const trim = actionEntry({
                id: 'trim',
                label: 'Trim clip start',
                action: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 4 } },
                inverseAction: legacyTrimInverse,
                groupId: 'mixed',
            });
            const inert = actionEntry({ id: 'inert', inverseAction: null, groupId: 'mixed' });
            const move = actionEntry({
                id: 'move',
                label: 'Move clip',
                action: { type: 'moveClip', payload: { clipId: 'c1', trackId: 't1', startBeat: 4 } },
                inverseAction: moveClipInverse,
                groupId: 'mixed',
            });
            mocks.undoStoreValue.value = { past: [trim, inert, move], future: [] };

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            expect(admitSpy).toHaveBeenCalledExactlyOnceWith([moveClipInverse, normalizedLegacyTrimInverse]);
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
            expect(mocks.executeAppAction).toHaveBeenCalledWith(
                moveClipInverse,
                expect.objectContaining({
                    undoEntryId: 'move',
                    authorizeFirstHandler: expect.any(Function),
                })
            );
            expect(mocks.undoStoreValue.value).toEqual({ past: [trim, inert, move], future: [] });
            expect(notifySpy).toHaveBeenCalledTimes(1);
        });

        it('passes shrinking remaining inverse lists for allowed metadata-only mixed group [legacyTrim, inert, renameClip]', async () => {
            admitSpy.mockReturnValue(null);
            const observedRefusals: (string | null | undefined)[] = [];
            mocks.executeAppAction.mockImplementation(async (_action, options) => {
                observedRefusals.push(options?.authorizeFirstHandler?.());
                options?.onCommitted?.();
            });
            const trim = actionEntry({
                id: 'trim',
                label: 'Trim clip start',
                action: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 4 } },
                inverseAction: legacyTrimInverse,
                groupId: 'mixed',
            });
            const inert = actionEntry({ id: 'inert', inverseAction: null, groupId: 'mixed' });
            const rename = actionEntry({
                id: 'rename',
                label: 'Rename clip',
                action: { type: 'renameClip', payload: { clipId: 'c1', name: 'New' } },
                inverseAction: renameClipInverse,
                groupId: 'mixed',
            });
            mocks.undoStoreValue.value = { past: [trim, inert, rename], future: [] };

            await expect(undo()).resolves.toEqual({ headConsumed: true });

            expect(observedRefusals).toEqual([null, null]);
            expect(admitSpy.mock.calls).toEqual([
                [[renameClipInverse, normalizedLegacyTrimInverse]],
                [[normalizedLegacyTrimInverse]],
            ]);
            expect(mocks.undoStoreValue.value).toEqual({ past: [], future: [trim, rename] });
        });

        it('allows [callback, legacyTrim, renameClip] when the callback is older than the legacy trim', async () => {
            admitSpy.mockReturnValue(null);
            const cbUndo = vi.fn();
            const callOrder: string[] = [];
            mocks.executeAppAction.mockImplementation(async (action, options) => {
                callOrder.push(action.type);
                expect(options?.authorizeFirstHandler?.()).toBeNull();
                options?.onCommitted?.();
            });
            cbUndo.mockImplementation(() => {
                callOrder.push('callback');
            });
            const callback = callbackEntry({ id: 'cb', label: 'Callback', undo: cbUndo, groupId: 'mixed' });
            const trim = actionEntry({
                id: 'trim',
                label: 'Trim clip start',
                action: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 4 } },
                inverseAction: legacyTrimInverse,
                groupId: 'mixed',
            });
            const rename = actionEntry({
                id: 'rename',
                label: 'Rename clip',
                action: { type: 'renameClip', payload: { clipId: 'c1', name: 'New' } },
                inverseAction: renameClipInverse,
                groupId: 'mixed',
            });
            mocks.undoStoreValue.value = { past: [callback, trim, rename], future: [] };

            await expect(undo()).resolves.toEqual({ headConsumed: true });

            expect(callOrder).toEqual(['renameClip', 'trimClipStart', 'callback']);
            expect(admitSpy.mock.calls).toEqual([
                [[renameClipInverse, normalizedLegacyTrimInverse]],
                [[normalizedLegacyTrimInverse]],
            ]);
            expect(cbUndo).toHaveBeenCalledOnce();
            expect(mocks.undoStoreValue.value).toEqual({ past: [], future: [callback, trim, rename] });
        });

        it('passes [moveClip, legacyTrim] through preExecutionValidation for an atomic group', async () => {
            admitSpy.mockReturnValue('An earlier inverse cannot prove the legacy trim coordinates');
            const trim = actionEntry({
                id: 'trim',
                label: 'Trim clip start',
                action: { type: 'trimClipStart', payload: { clipId: 'c1', newStartBeat: 4 } },
                inverseAction: legacyTrimInverse,
                groupId: 'atomic',
            });
            const move = actionEntry({
                id: 'move',
                label: 'Move clip',
                action: { type: 'moveClip', payload: { clipId: 'c1', trackId: 't1', startBeat: 4 } },
                inverseAction: moveClipInverse,
                groupId: 'atomic',
            });
            mocks.undoStoreValue.value = { past: [trim, move], future: [] };

            await undo();

            const batchOptions = mocks.executeAppActionBatch.mock.calls[0]?.[1];
            expect(batchOptions?.preExecutionValidation).toBeTypeOf('function');
            expect(batchOptions?.preExecutionValidation?.()).toBe(
                'An earlier inverse cannot prove the legacy trim coordinates'
            );
            expect(admitSpy).toHaveBeenCalledExactlyOnceWith([moveClipInverse, normalizedLegacyTrimInverse]);
        });
    });
});
