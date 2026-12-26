import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';

import { AppActionCommittedError, AppActionConflictError } from '../../errors/AppActionExecutionError';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { redo } from '../redo';
import { undo } from '../undo';

import type { ActionUndoEntry, CallbackUndoEntry, UndoEntry } from '../../models/UndoEntry';

// Audit CC-6 — the undo/redo stack replays `inverseAction` through
// `executeAppAction` but treated every rejection identically, unlike
// `revertAction` which distinguishes them. The two rejections mean opposite
// things:
//
//   * `AppActionConflictError` — the transaction aborted, nothing was written.
//     The entry must stay on the stack so it can be retried.
//   * `AppActionCommittedError` — the CRDT write LANDED; only the bookkeeping
//     after it failed. The stack must advance, or the next undo replays an
//     inverse that has already been applied.
//
// The second case was the damaging one: `undoStore.set` sat after the awaited
// call, so any rejection skipped it and left the entry in `past`.
//
// #2881 extends the conflict arm: a conflicted head no longer wedges the whole
// history behind it. Undo steps over it onto the unit beneath — but only when
// that unit's inverse resolves to a handler flagged `canReportConflict`, so the
// production handler maps are registered here exactly as bootstrap registers
// them and the gate reads real capability flags.
//
// #2878 mirrors the step-over for redo, where the replay is a recorded forward
// action (`redoAction ?? action`) rather than undo's guarded inverse; the gate
// resolves the handler of that replay action instead.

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
    notifyUser: vi.fn<(message: string, level?: string) => void>(),
    admissionFailure: null as string | null,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('../../stores/undoStore', () => ({
    undoStore: {
        get value() {
            return mocks.undoStoreValue.value;
        },
        // Records the call like any mock and also applies the state, so
        // successive undo()/redo() calls in one test read the stacks the
        // previous call committed — the way the real store behaves.
        set: (state: import('../../stores/undoStore').UndoStoreState) => {
            mocks.undoStoreSet(state);
            mocks.undoStoreValue.value = state;
        },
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

vi.mock('../getProjectMutationAdmissionFailure', () => ({
    getProjectMutationAdmissionFailure: () => mocks.admissionFailure,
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
        label: 'Inline Note Move',
        timestamp: 0,
        source: 'manual',
        undo: vi.fn(),
        redo: vi.fn(),
        ...overrides,
    };
}

/** Rejects the inverses named here as guarded conflicts; applies every other. */
function conflictOn(...actionTypes: readonly string[]): void {
    mocks.executeAppAction.mockImplementation(async (action, options) => {
        if (actionTypes.includes(action.type)) {
            throw new AppActionConflictError(action.type);
        }
        options?.onCommitted?.();
    });
}

/** An inverse whose handler is flagged `canReportConflict` — steppable (#2881). */
const conflictCapableFadeInverse = {
    type: 'setClipFade',
    payload: { clipId: 'clip-1', fadeInBeats: 0, fadeOutBeats: 0, expectedFadeInBeats: 0, expectedFadeOutBeats: 0 },
} as const;

/** A conflicting head's inverse, also conflict-capable. */
const conflictCapableGainInverse = {
    type: 'setTrackGain',
    payload: { trackId: 'track-1', gain: 0.5, expectedGain: 0.8 },
} as const;

/** Replays resolving to handlers flagged `canReportConflict` — steppable redo targets (#2878). */
const conflictCapableGainReplay = {
    type: 'setTrackGain',
    payload: { trackId: 'track-1', gain: 0.9, expectedGain: 0.5 },
} as const;
const conflictCapableFadeReplay = {
    type: 'setClipFade',
    payload: {
        clipId: 'clip-1',
        fadeInBeats: 0.5,
        fadeOutBeats: 0.25,
        expectedFadeInBeats: 0,
        expectedFadeOutBeats: 0,
    },
} as const;
const conflictCapableColorReplay = {
    type: 'setClipColor',
    payload: { clipId: 'clip-1', color: '#123456' },
} as const;

describe('undo/redo replay conflict handling (audit CC-6)', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        vi.clearAllMocks();
        mocks.undoStoreValue.value = { past: [], future: [] };
        mocks.executeAppAction.mockResolvedValue(undefined);
        mocks.executeAppActionBatch.mockResolvedValue({ status: 'executed', actions: [] });
        mocks.admissionFailure = null;
        // The step-over gate resolves inverse handlers through the live
        // registry, so the capability flags it reads must be the production
        // ones. Only the Arrangement map is registered — it owns the whole
        // flagged first set — which leaves the Transport toggle inverses used
        // by the fixtures below unregistered: they resolve to no handler, so
        // the gate treats them as unsteppable, which is exactly what those
        // fixtures assert.
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    describe('undo', () => {
        it('advances the stack when the inverse committed but its bookkeeping failed', async () => {
            const entry = actionEntry({ id: 'committed-1' });
            mocks.undoStoreValue.value = { past: [entry], future: [] };
            mocks.executeAppAction.mockRejectedValue(
                new AppActionCommittedError('toggleRecording', new Error('metadata write failed'))
            );

            const onCommitted = vi.fn();
            await expect(undo({ onCommitted })).rejects.toBeInstanceOf(AppActionCommittedError);
            expect(onCommitted).toHaveBeenCalledOnce();

            // The inverse landed in the document, so the entry must move to
            // `future`. Leaving it in `past` makes the next undo apply the
            // same inverse a second time.
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [], future: [entry] });
        });

        it('reverts nothing when the head conflicts, and never reaches the entry beneath it', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                inverseAction: { type: 'togglePlayback' },
            });
            const conflicting = actionEntry({ id: 'conflict-1', label: 'Cut Clip' });
            mocks.undoStoreValue.value = { past: [older, conflicting], future: [] };
            conflictOn('toggleRecording');

            const onCommitted = vi.fn();
            await expect(undo({ onCommitted })).resolves.toEqual({ headConsumed: false });
            expect(onCommitted).not.toHaveBeenCalled();

            // Only the head's inverse is attempted. The step-over gate (#2881)
            // admits the unit beneath only when its inverse handler is flagged
            // `canReportConflict`. `togglePlayback` resolves to no handler at
            // all in this registry (Transport is not registered here), so the
            // gate has nothing to read a flag from — the missing-handler case,
            // complementary to the resolvable-but-unflagged case below. The
            // conflicted entry keeps its place in `past` and never reaches
            // `future`, where redo would re-apply an action that was never
            // undone.
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
            expect(mocks.executeAppAction).toHaveBeenCalledWith({ type: 'toggleRecording' }, expect.anything());
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot undo "Cut Clip": project state has changed',
                'warning'
            );
        });

        it('notifies the user and preserves a conflicting action group for retry', async () => {
            const first = actionEntry({ id: 'g-first', groupId: 'group-1', groupLabel: 'Grouped Edit' });
            const second = actionEntry({ id: 'g-second', groupId: 'group-1', groupLabel: 'Grouped Edit' });
            mocks.undoStoreValue.value = { past: [first, second], future: [] };
            mocks.executeAppActionBatch.mockResolvedValue({
                status: 'conflicted',
                reason: 'Action conflicts with current project state: toggleRecording',
                actions: [],
            });

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            expect(mocks.executeAppAction).not.toHaveBeenCalled();
            expect(mocks.executeAppActionBatch).toHaveBeenCalledWith([second.inverseAction, first.inverseAction], {
                undoEntryIds: ['g-second', 'g-first'],
                onCommitted: expect.any(Function),
                skipUndo: true,
                skipMacroRecording: true,
                source: 'manual',
            });
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot undo "Grouped Edit": project state has changed',
                'warning'
            );
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
        });

        it('leaves the entry beneath a conflicting action group untouched', async () => {
            const older = actionEntry({ id: 'older-1', label: 'First Action' });
            const first = actionEntry({ id: 'g-first', groupId: 'group-1', groupLabel: 'Grouped Edit' });
            const second = actionEntry({ id: 'g-second', groupId: 'group-1', groupLabel: 'Grouped Edit' });
            mocks.undoStoreValue.value = { past: [older, first, second], future: [] };
            mocks.executeAppActionBatch.mockResolvedValue({
                status: 'conflicted',
                reason: 'Action conflicts with current project state: toggleRecording',
                actions: [],
            });

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // A group that cannot be undone blocks the history beneath it exactly as a
            // single entry does: the whole group stays on `past` and `older-1` is never
            // replayed.
            expect(mocks.executeAppAction).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot undo "Grouped Edit": project state has changed',
                'warning'
            );
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
        });

        it('retains a mixed group from its conflicting member down and reports the partial undo', async () => {
            // The callback member makes this group non-atomic, so its members replay
            // one at a time rather than as one batch.
            const older = actionEntry({ id: 'older', label: 'Older', inverseAction: { type: 'togglePlayback' } });
            const first = actionEntry({
                id: 'g-first',
                groupId: 'group-1',
                groupLabel: 'Mixed Edit',
                inverseAction: { type: 'toggleLoop' },
            });
            const middle = actionEntry({ id: 'g-middle', groupId: 'group-1', groupLabel: 'Mixed Edit' });
            const newest = callbackEntry({ id: 'g-newest', groupId: 'group-1', groupLabel: 'Mixed Edit' });
            mocks.undoStoreValue.value = { past: [older, first, middle, newest], future: [] };
            conflictOn('toggleRecording');

            await expect(undo()).resolves.toEqual({ headConsumed: true });

            // The conflicting member wrote nothing, so it and the untried member below
            // it stay on `past`. Only the callback that actually ran reaches `future`.
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [older, first, middle], future: [newest] });
            expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith('g-middle');
            // Neither the untried group member nor the entry beneath the group is
            // replayed: a conflict ends the call.
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual(['toggleRecording']);
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Only part of "Mixed Edit" could be undone: project state has changed',
                'warning'
            );
        });

        it('steps over a conflicted head onto a conflict-capable unit beneath it and undoes that one (#2881)', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                inverseAction: conflictCapableFadeInverse,
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = { past: [older, conflicting], future: [] };
            conflictOn('setTrackGain');

            const onCommitted = vi.fn();
            await expect(undo({ onCommitted })).resolves.toEqual({ headConsumed: false });
            expect(onCommitted).toHaveBeenCalledOnce();

            // The conflicted head is attempted, then exactly one step onto the
            // conflict-capable unit beneath it — whose inverse handler can
            // genuinely refuse, so replaying it can never clobber the edit that
            // caused the conflict.
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(2);
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setTrackGain',
                'setClipFade',
            ]);
            // The step target moved to `future`; the conflicted head stays on
            // `past`, still heading the stack and retryable, so a history sweep
            // still stops on it (`headConsumed: false`).
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [conflicting], future: [older] });
            expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith('conflict-1');
            expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                'Cannot undo "Cut Clip": project state has changed',
                'Skipped "Cut Clip": project state has changed; undid "First Action"',
            ]);
        });

        it('steps over a conflicted fade onto a track rename beneath it, undoing the rename (#2881)', async () => {
            const rename = actionEntry({
                id: 'rename-1',
                label: 'Rename Track',
                inverseAction: {
                    type: 'renameTrack',
                    payload: { trackId: 'track-1', name: 'Live', expectedName: 'Collaborator' },
                },
            });
            const conflictingFade = actionEntry({
                id: 'fade-1',
                label: 'Fade Clip',
                inverseAction: conflictCapableFadeInverse,
            });
            mocks.undoStoreValue.value = { past: [rename, conflictingFade], future: [] };
            conflictOn('setClipFade');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // The step gate reads the entry beneath the head, so the rename's
            // renameTrack inverse must be flagged for the step to be admitted.
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setClipFade',
                'renameTrack',
            ]);
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [conflictingFade], future: [rename] });
            expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                'Cannot undo "Fade Clip": project state has changed',
                'Skipped "Fade Clip": project state has changed; undid "Rename Track"',
            ]);
        });

        it('steps over a conflicted fade onto a track notes edit beneath it, undoing the notes edit (#2881, #7620)', async () => {
            const notesEdit = actionEntry({
                id: 'notes-1',
                label: 'Set track notes',
                inverseAction: {
                    type: 'setTrackNotes',
                    payload: { trackId: 'track-1', notes: 'a', expectedNotes: 'b' },
                },
            });
            const conflictingFade = actionEntry({
                id: 'fade-1',
                label: 'Fade Clip',
                inverseAction: conflictCapableFadeInverse,
            });
            mocks.undoStoreValue.value = { past: [notesEdit, conflictingFade], future: [] };
            conflictOn('setClipFade');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // The step gate reads the entry beneath the head, so the notes edit's
            // setTrackNotes inverse must be flagged for the step to be admitted.
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setClipFade',
                'setTrackNotes',
            ]);
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [conflictingFade], future: [notesEdit] });
            expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                'Cannot undo "Fade Clip": project state has changed',
                'Skipped "Fade Clip": project state has changed; undid "Set track notes"',
            ]);
        });

        it('never steps onto a unit whose inverse handler is not flagged conflict-capable', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                // `soloTrack` is registered through the Arrangement handler map —
                // the gate RESOLVES this handler — but carries no
                // `canReportConflict` flag: it writes unconditionally and cannot
                // refuse. Resolvable-yet-unflagged is the distinction the gate
                // exists to draw; a gate that only checked resolvability would
                // step here.
                inverseAction: { type: 'soloTrack', payload: { trackId: 'track-1', soloed: true } },
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = { past: [older, conflicting], future: [] };
            conflictOn('setTrackGain');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // The handler resolved, read its flag, and the flag said no: the
            // unit cannot refuse, so replaying it over the diverged document
            // would silently overwrite the conflicting edit. Only the head is
            // attempted and nothing moves.
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
            expect(mocks.executeAppAction).toHaveBeenCalledWith(conflictCapableGainInverse, expect.anything());
            expect(mocks.executeAppAction).not.toHaveBeenCalledWith(
                { type: 'soloTrack', payload: { trackId: 'track-1', soloed: true } },
                expect.anything()
            );
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot undo "Cut Clip": project state has changed',
                'warning'
            );
        });

        it('never steps onto a callback entry beneath a conflicted action entry', async () => {
            const callback = callbackEntry({ id: 'cb-1', label: 'Inline Note Move' });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = { past: [callback, conflicting], future: [] };
            conflictOn('setTrackGain');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // A callback undo reports success unconditionally — it has no
            // handler that could refuse — so the gate must leave it untouched
            // rather than run it over the diverged document.
            expect(callback.undo).not.toHaveBeenCalled();
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        });

        it('never steps onto a group whose oldest member cannot refuse, even when its newest member can', async () => {
            const oldest = actionEntry({
                id: 'g-oldest',
                groupId: 'mixed-1',
                groupLabel: 'Mixed Group',
                // Resolvable but unflagged: `soloTrack` cannot refuse.
                inverseAction: { type: 'soloTrack', payload: { trackId: 'track-1', soloed: true } },
            });
            const newest = actionEntry({
                id: 'g-newest',
                groupId: 'mixed-1',
                groupLabel: 'Mixed Group',
                inverseAction: conflictCapableFadeInverse,
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = { past: [oldest, newest, conflicting], future: [] };
            conflictOn('setTrackGain');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // The gate requires EVERY member's inverse to be flagged. The
            // newest member alone being conflict-capable is not enough: undoing
            // the group as a unit would also replay its unrefusable oldest
            // member over the diverged document. No member of the group runs —
            // not even the flagged one — and the group is not batched.
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
            expect(mocks.executeAppAction).toHaveBeenCalledWith(conflictCapableGainInverse, expect.anything());
            expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        });

        it('never steps onto a group containing a callback member, even when its action members are flagged', async () => {
            const callbackMember = callbackEntry({
                id: 'g-callback',
                groupId: 'mixed-2',
                groupLabel: 'Callback Group',
            });
            const actionMember = actionEntry({
                id: 'g-action',
                groupId: 'mixed-2',
                groupLabel: 'Callback Group',
                inverseAction: conflictCapableFadeInverse,
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = { past: [callbackMember, actionMember, conflicting], future: [] };
            conflictOn('setTrackGain');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // A callback member reports success unconditionally, so a group
            // containing one can never be a safe step target no matter what its
            // action members' handlers declare. Neither member runs.
            expect(callbackMember.undo).not.toHaveBeenCalled();
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
            expect(mocks.executeAppAction).toHaveBeenCalledWith(conflictCapableGainInverse, expect.anything());
            expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        });

        it('steps over inert units beneath a conflicted head onto the conflict-capable unit below them', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                inverseAction: conflictCapableFadeInverse,
            });
            const inert = actionEntry({ id: 'inert-1', label: 'Dead Row', inverseAction: null });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = { past: [older, inert, conflicting], future: [] };
            conflictOn('setTrackGain');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // The inert row writes nothing when undone, so it is no step target:
            // undo passes it and steps onto the real unit beneath. The inert row
            // is dropped as the head purge drops one — gone from `past` and never
            // on `future` — and the skip summary names the unit actually undone.
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setTrackGain',
                'setClipFade',
            ]);
            expect(mocks.undoStoreSet).toHaveBeenCalledTimes(1);
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [conflicting], future: [older] });
            expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith('conflict-1');
            expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                'Cannot undo "Cut Clip": project state has changed',
                'Skipped "Cut Clip": project state has changed; undid "First Action"',
            ]);
        });

        it('steps over a run of inert units, a grouped one included, beneath a conflicted head', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                inverseAction: conflictCapableFadeInverse,
            });
            const inertSingle = actionEntry({ id: 'inert-1', label: 'Dead Row', inverseAction: null });
            const inertGroupOldest = actionEntry({
                id: 'inert-g1',
                groupId: 'inert-group',
                groupLabel: 'Dead Group',
                inverseAction: null,
            });
            const inertGroupNewest = actionEntry({
                id: 'inert-g2',
                groupId: 'inert-group',
                groupLabel: 'Dead Group',
                inverseAction: null,
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = {
                past: [older, inertSingle, inertGroupOldest, inertGroupNewest, conflicting],
                future: [],
            };
            conflictOn('setTrackGain');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // Every fully inert unit between the conflicted head and the real
            // target is passed and dropped; only the target is undone, so the
            // press still touches two real units.
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setTrackGain',
                'setClipFade',
            ]);
            expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
            expect(mocks.undoStoreSet).toHaveBeenCalledTimes(1);
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [conflicting], future: [older] });
            expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                'Cannot undo "Cut Clip": project state has changed',
                'Skipped "Cut Clip": project state has changed; undid "First Action"',
            ]);
        });

        it.each([
            [
                'an unflagged handler',
                () =>
                    actionEntry({
                        id: 'older-1',
                        label: 'First Action',
                        inverseAction: { type: 'soloTrack', payload: { trackId: 'track-1', soloed: true } },
                    }),
            ],
            ['a callback', () => callbackEntry({ id: 'older-1', label: 'First Action' })],
        ])(
            'drops inert units beneath a conflicted head but never steps onto %s below them',
            async (_name, makeOlder) => {
                const older = makeOlder();
                const inert = actionEntry({ id: 'inert-1', label: 'Dead Row', inverseAction: null });
                const conflicting = actionEntry({
                    id: 'conflict-1',
                    label: 'Cut Clip',
                    inverseAction: conflictCapableGainInverse,
                });
                mocks.undoStoreValue.value = { past: [older, inert, conflicting], future: [] };
                conflictOn('setTrackGain');

                await expect(undo()).resolves.toEqual({ headConsumed: false });

                // The real unit beneath cannot refuse, so the gate keeps it
                // untouched. The inert row passed on the way is still dropped,
                // as the head purge drops inert rows even when the undo that
                // follows refuses: undoing it was a no-op either way.
                expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
                expect(mocks.executeAppAction).toHaveBeenCalledWith(conflictCapableGainInverse, expect.anything());
                if (older.kind === 'callback') {
                    expect(older.undo).not.toHaveBeenCalled();
                }
                expect(mocks.undoStoreSet).toHaveBeenCalledTimes(1);
                expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [older, conflicting], future: [] });
                expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                    'Cannot undo "Cut Clip": project state has changed',
                ]);
            }
        );

        it('drops passed inert units when the step target beneath them refuses too', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                inverseAction: conflictCapableFadeInverse,
            });
            const inert = actionEntry({ id: 'inert-1', label: 'Dead Row', inverseAction: null });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = { past: [older, inert, conflicting], future: [] };
            conflictOn('setTrackGain', 'setClipFade');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setTrackGain',
                'setClipFade',
            ]);
            expect(mocks.undoStoreSet).toHaveBeenCalledTimes(1);
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [older, conflicting], future: [] });
            expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                'Cannot undo "Cut Clip": project state has changed',
            ]);
        });

        it('never steps onto a group mixing an inert member with a flagged one beneath a conflicted head', async () => {
            const inertMember = actionEntry({
                id: 'g-inert',
                groupId: 'mixed-3',
                groupLabel: 'Half Dead Group',
                inverseAction: null,
            });
            const flaggedMember = actionEntry({
                id: 'g-flagged',
                groupId: 'mixed-3',
                groupLabel: 'Half Dead Group',
                inverseAction: conflictCapableFadeInverse,
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = { past: [inertMember, flaggedMember, conflicting], future: [] };
            conflictOn('setTrackGain');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // A group with one real member is not fully inert, so it is not
            // passed over: the gate governs it, and its inert member fails the
            // gate. Nothing moves.
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
            expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        });

        it('attempts no inverse at all while project mutation admission fails', async () => {
            mocks.admissionFailure = 'Project repair is required before project actions can execute';
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                inverseAction: conflictCapableFadeInverse,
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = { past: [older, conflicting], future: [] };

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // Under a global admission gate every inverse would refuse on
            // admission alone, before any handler runs — attempting one, or
            // stepping past it, is pointless churn. The same blocked-undo
            // notification is reported once and nothing is written.
            expect(mocks.executeAppAction).not.toHaveBeenCalled();
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot undo "Cut Clip": project state has changed',
                'warning'
            );
        });

        it('reports the first real head, not an inert row above it, while admission fails', async () => {
            mocks.admissionFailure = 'Project repair is required before project actions can execute';
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                inverseAction: conflictCapableFadeInverse,
            });
            const inert = actionEntry({ id: 'inert-1', label: 'Dead Row', inverseAction: null });
            mocks.undoStoreValue.value = { past: [older, inert], future: [] };

            await expect(undo()).resolves.toEqual({ headConsumed: true });

            // Inert rows are purged before the blocked undo is reported — the
            // same purge the scan would do — so the notification names the
            // first entry that could actually be undone, and the dead row is
            // not left wedged above it. No inverse is attempted either way.
            expect(mocks.executeAppAction).not.toHaveBeenCalled();
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [older], future: [] });
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot undo "First Action": project state has changed',
                'warning'
            );
        });

        it('touches at most two units per call, stopping after one step even when that unit conflicts too', async () => {
            const deepest = actionEntry({
                id: 'deep-1',
                label: 'Deep Action',
                inverseAction: { type: 'setClipColor', payload: { clipId: 'clip-1', color: '#00ff00' } },
            });
            const middle = actionEntry({
                id: 'middle-1',
                label: 'First Action',
                inverseAction: conflictCapableFadeInverse,
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                inverseAction: conflictCapableGainInverse,
            });
            mocks.undoStoreValue.value = { past: [deepest, middle, conflicting], future: [] };
            conflictOn('setTrackGain', 'setClipFade');

            await expect(undo()).resolves.toEqual({ headConsumed: false });

            // One keystroke touches at most two units: the conflicted head and
            // the one step target. When the target refuses as well there is no
            // recursion and no third attempt — `Deep Action` is never replayed —
            // both conflicted units stay on `past` retryable, nothing moves, and
            // the head's conflict message is the only notification.
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(2);
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setTrackGain',
                'setClipFade',
            ]);
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot undo "Cut Clip": project state has changed',
                'warning'
            );
        });
    });

    describe('redo', () => {
        it('advances the stack when the redone action committed but its bookkeeping failed', async () => {
            const entry = actionEntry({ id: 'redo-committed-1' });
            mocks.undoStoreValue.value = { past: [], future: [entry] };
            mocks.executeAppAction.mockRejectedValue(
                new AppActionCommittedError('togglePlayback', new Error('metadata write failed'))
            );

            await expect(redo()).rejects.toBeInstanceOf(AppActionCommittedError);

            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [entry], future: [] });
        });

        it('leaves a conflicting entry in future and does not reject', async () => {
            const entry = actionEntry({ id: 'redo-conflict-1' });
            mocks.undoStoreValue.value = { past: [], future: [entry] };
            mocks.executeAppAction.mockRejectedValue(new AppActionConflictError('togglePlayback'));

            await expect(redo()).resolves.toBeUndefined();

            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
        });

        it('steps over a conflicted redo onto a conflict-capable entry behind it (#2878)', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                action: conflictCapableFadeReplay,
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                action: conflictCapableGainReplay,
            });
            mocks.undoStoreValue.value = { past: [], future: [conflicting, older] };
            conflictOn('setTrackGain');

            await redo();
            await redo();

            // The issue's shape, two presses. Under the step-over contract the
            // first press already does what undo's does: the newest entry is
            // attempted and refuses, reported by name, and the step lands on
            // the older entry behind it — whose replay handler can genuinely
            // refuse, so the replay either matches the document it meets or
            // refuses; it can never silently overwrite the divergence that
            // caused the conflict. The second press re-attempts the conflicted
            // entry first. On the unfixed code both presses re-attempt the
            // conflicted entry and the older one is never reached.
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(3);
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setTrackGain',
                'setClipFade',
                'setTrackGain',
            ]);
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [older], future: [conflicting] });
            expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith('older-1');
            expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                'Cannot redo "Cut Clip": project state has changed',
                'Skipped "Cut Clip": project state has changed; redid "First Action"',
                'Cannot redo "Cut Clip": project state has changed',
            ]);
        });

        it('keeps the conflicted entry at the head of future, retryable after stepping over it', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                action: conflictCapableFadeReplay,
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                action: conflictCapableGainReplay,
            });
            mocks.undoStoreValue.value = { past: [], future: [conflicting, older] };
            conflictOn('setTrackGain');

            await redo();
            vi.clearAllMocks();

            await redo();

            // The conflicted entry was retained, not dropped: the next press
            // re-attempts it first — it may have become redoable — and it is
            // still there to refuse, still heading `future`.
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
            expect(mocks.executeAppAction).toHaveBeenCalledWith(conflictCapableGainReplay, expect.anything());
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot redo "Cut Clip": project state has changed',
                'warning'
            );
        });

        it('makes progress on every press while a conflicted head sits above clean entries (#2878)', async () => {
            const oldest = actionEntry({ id: 'oldest-1', label: 'Oldest', action: conflictCapableColorReplay });
            const middle = actionEntry({ id: 'middle-1', label: 'Middle', action: conflictCapableFadeReplay });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                action: conflictCapableGainReplay,
            });
            mocks.undoStoreValue.value = { past: [], future: [conflicting, middle, oldest] };
            conflictOn('setTrackGain');

            await redo();
            await redo();
            await redo();

            // Each press retries the conflicted head, then applies exactly one
            // clean entry behind it. The third press has nothing clean left and
            // only reports the conflicted one — the history never wedges, and
            // one keystroke never touches more than two units.
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setTrackGain',
                'setClipFade',
                'setTrackGain',
                'setClipColor',
                'setTrackGain',
            ]);
            expect(mocks.undoStoreSet).toHaveBeenCalledTimes(2);
            expect(mocks.undoStoreSet).toHaveBeenLastCalledWith({ past: [middle, oldest], future: [conflicting] });
            expect(mocks.notifyUser.mock.calls.filter(([message]) => message.startsWith('Skipped'))).toHaveLength(2);
        });

        it('never steps onto an entry whose replay handler is not flagged conflict-capable', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                // `soloTrack` is registered through the Arrangement handler map —
                // the gate RESOLVES this handler — but carries no
                // `canReportConflict` flag: it writes unconditionally and cannot
                // refuse. Resolvable-yet-unflagged is the distinction the gate
                // exists to draw; a gate that only checked resolvability would
                // step here.
                action: { type: 'soloTrack', payload: { trackId: 'track-1', soloed: true } },
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                action: conflictCapableGainReplay,
            });
            mocks.undoStoreValue.value = { past: [], future: [conflicting, older] };
            conflictOn('setTrackGain');

            await redo();
            await redo();

            // The handler resolved, read its flag, and the flag said no: the
            // replay cannot refuse, so running it over a document that never
            // received the conflicted entry's changes could silently overwrite
            // the diverging edit. Only the head is attempted, once per press,
            // and nothing moves.
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setTrackGain',
                'setTrackGain',
            ]);
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(2);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Cannot redo "Cut Clip": project state has changed',
                'warning'
            );
        });

        it('never steps onto a callback entry beneath a conflicted redo', async () => {
            const callback = callbackEntry({ id: 'cb-1', label: 'Inline Note Move' });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                action: conflictCapableGainReplay,
            });
            mocks.undoStoreValue.value = { past: [], future: [conflicting, callback] };
            conflictOn('setTrackGain');

            await redo();
            await redo();

            // A callback redo reports success unconditionally unless it returns
            // REDO_NOT_APPLIED — it has no handler that could refuse — so the
            // gate must leave it untouched rather than run it over the diverged
            // document.
            expect(callback.redo).not.toHaveBeenCalled();
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual([
                'setTrackGain',
                'setTrackGain',
            ]);
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledTimes(2);
        });

        it('steps over a conflicted redo group onto a conflict-capable entry behind it', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                action: conflictCapableFadeReplay,
            });
            const first = actionEntry({
                id: 'g-first',
                groupId: 'group-1',
                groupLabel: 'Grouped Edit',
                action: conflictCapableGainReplay,
            });
            const second = actionEntry({
                id: 'g-second',
                groupId: 'group-1',
                groupLabel: 'Grouped Edit',
                // `muteTrack` declares `validate`, so the group survives
                // `normalizeSingletonUndoGroups` (a member without `validate`
                // would mark the group singleton and be ungrouped before the
                // scan) — and its handler is flagged `canReportConflict`.
                action: { type: 'muteTrack', payload: { trackId: 'track-1', muted: true, expectedMuted: false } },
            });
            mocks.undoStoreValue.value = { past: [], future: [first, second, older] };
            mocks.executeAppActionBatch.mockResolvedValue({
                status: 'conflicted',
                reason: 'Action conflicts with current project state: setTrackGain',
                actions: [],
            });

            await redo();

            // The group is batched as one unit, refuses as one unit, and is
            // reported and retained whole; the step lands on the flagged single
            // entry behind it.
            expect(mocks.executeAppActionBatch).toHaveBeenCalledWith([first.action, second.action], {
                undoEntryIds: ['g-first', 'g-second'],
                skipUndo: true,
                skipMacroRecording: true,
                source: 'manual',
                onCommitted: expect.any(Function),
            });
            expect(mocks.executeAppAction).toHaveBeenCalledTimes(1);
            expect(mocks.executeAppAction).toHaveBeenCalledWith(conflictCapableFadeReplay, expect.anything());
            expect(mocks.undoStoreSet).toHaveBeenCalledWith({ past: [older], future: [first, second] });
            expect(mocks.undoTreeMoveTo).toHaveBeenCalledWith('older-1');
            expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                'Cannot redo "Grouped Edit": project state has changed',
                'Skipped "Grouped Edit": project state has changed; redid "First Action"',
            ]);

            await redo();

            // The group stays whole at the head of `future`; the second press
            // retries it as one unit and reports it again — nothing clean is
            // left behind it.
            expect(mocks.executeAppActionBatch).toHaveBeenCalledTimes(2);
            expect(mocks.undoStoreSet).toHaveBeenCalledTimes(1);
            expect(mocks.notifyUser).toHaveBeenCalledTimes(3);
        });

        it('stops at a conflicted entry without stepping over it when step-over is off', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                action: conflictCapableFadeReplay,
            });
            const conflicting = actionEntry({
                id: 'conflict-1',
                label: 'Cut Clip',
                action: conflictCapableGainReplay,
            });
            mocks.undoStoreValue.value = { past: [], future: [conflicting, older] };
            conflictOn('setTrackGain');

            await redo({ stepOverConflicts: false });

            // The same stack the default redo steps over (#2878): with step-over
            // off only the conflicted head is attempted and reported, and the
            // conflict-capable entry behind it is never replayed.
            expect(mocks.executeAppAction.mock.calls.map(([action]) => action.type)).toEqual(['setTrackGain']);
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
            expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                'Cannot redo "Cut Clip": project state has changed',
            ]);
        });

        it('stops at a conflicted group without stepping over it when step-over is off', async () => {
            const older = actionEntry({
                id: 'older-1',
                label: 'First Action',
                action: conflictCapableFadeReplay,
            });
            const first = actionEntry({
                id: 'g-first',
                groupId: 'group-1',
                groupLabel: 'Grouped Edit',
                action: conflictCapableGainReplay,
            });
            const second = actionEntry({
                id: 'g-second',
                groupId: 'group-1',
                groupLabel: 'Grouped Edit',
                action: { type: 'muteTrack', payload: { trackId: 'track-1', muted: true, expectedMuted: false } },
            });
            mocks.undoStoreValue.value = { past: [], future: [first, second, older] };
            mocks.executeAppActionBatch.mockResolvedValue({
                status: 'conflicted',
                reason: 'Action conflicts with current project state: setTrackGain',
                actions: [],
            });

            await redo({ stepOverConflicts: false });

            // The default redo lands on the flagged entry behind this group; with
            // step-over off the group is attempted once, reported, and nothing
            // behind it is replayed.
            expect(mocks.executeAppActionBatch).toHaveBeenCalledTimes(1);
            expect(mocks.executeAppAction).not.toHaveBeenCalled();
            expect(mocks.undoStoreSet).not.toHaveBeenCalled();
            expect(mocks.undoTreeMoveTo).not.toHaveBeenCalled();
            expect(mocks.notifyUser.mock.calls.map(([message]) => message)).toEqual([
                'Cannot redo "Grouped Edit": project state has changed',
            ]);
        });
    });
});
