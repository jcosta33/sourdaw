import { notifyUser } from '#/utils/Notification/notifyUser';
import { flushActiveKeyboardGestures } from '#/utils/UI/activeKeyboardGesture';

import {
    AppActionBlockedError,
    AppActionCommittedError,
    AppActionConflictError,
} from '../errors/AppActionExecutionError';
import { type UndoEntry } from '../models/UndoEntry';
import { isActionEntry } from '../models/UndoEntry';
import { nextUndoUnit, undoEntryLabel } from '../models/UndoUnit';
import { waitForPendingForwardActions } from '../stores/pendingForwardActions';
import { getUndoHistoryEpoch } from '../stores/undoHistoryEpoch';
import { beginUndoNavigation } from '../stores/undoNavigationStore';
import { undoStore } from '../stores/undoStore';

import { commitRedoTransition } from './commitRedoTransition';
import { executeAppAction } from './executeAppAction';
import { executeAppActionBatch } from './executeAppActionBatch';
import { getCommandHandler } from './getCommandHandler';
import { recordAction } from './macro/recording/recordAction';
import { normalizeSingletonUndoGroups } from './normalizeSingletonUndoGroups';
import { REDO_NOT_APPLIED } from './redoResult';
import { runCallbackTransition } from './runCallbackTransition';
import { runAfterPendingRecordingSettlement } from './undoRecordingSettlementPort';
import { runUndoRedoExclusive } from './undoRedo';
import { runPreparedUndoReplay } from './undoReplayPreparationPort';

function notifySkippedRedoConflict(skippedLabel: string, redoneLabel: string): void {
    notifyUser(`Skipped "${skippedLabel}": project state has changed; redid "${redoneLabel}"`, 'warning');
}

function handleStaleRedoOutcome(outcome: RedoOutcome): RedoResult {
    if (outcome.status === 'committed') {
        throw outcome.error;
    }
    return { headConsumed: false };
}

/**
 * What happened when one entry's redo side-effect ran. Audit CC-6 — mirrors
 * `UndoOutcome`: a conflict wrote nothing and the entry stays redoable, while
 * a committed error already wrote and must never be re-applied.
 */
type RedoOutcome =
    | { readonly status: 'applied'; readonly committed: boolean }
    | { readonly status: 'not-applied' }
    | { readonly status: 'conflict'; readonly blocked?: true }
    | { readonly status: 'committed'; readonly committed: boolean; readonly error: AppActionCommittedError };

/**
 * Hands one replayed entry's inverse to its own handler, which reconciles the
 * state the replay re-created against what that inverse captured at undo time
 * (see `ActionHandlerCommon.afterRedoReplay`). The redo path is the only place
 * that knows a forward action is being replayed rather than performed, so the
 * timing has to come from here; the work stays with the handler that owns the
 * state. A callback entry has no inverse action and nothing to reconcile.
 *
 * The write has already landed when this runs, so a failure here is reported as
 * a committed error — the same outcome a post-write bookkeeping failure gets —
 * rather than as a refusal that would leave the entry redoable over a document
 * the replay already changed.
 */
function reconcileAfterRedo(entry: UndoEntry): AppActionCommittedError | null {
    if (!isActionEntry(entry) || entry.inverseAction === null) {
        return null;
    }
    try {
        getCommandHandler(entry.inverseAction)?.afterRedoReplay?.(entry.inverseAction);
        return null;
    } catch (error) {
        return new AppActionCommittedError(entry.action.type, error);
    }
}

function reconcileAfterRedoGroup(entries: readonly UndoEntry[]): AppActionCommittedError | null {
    for (const entry of entries) {
        const error = reconcileAfterRedo(entry);
        if (error) {
            return error;
        }
    }
    return null;
}

function recordCommittedGroupActions(entries: readonly UndoEntry[], committedActions: readonly object[]): void {
    let committedIndex = 0;
    for (const entry of entries) {
        if (!isActionEntry(entry)) {
            continue;
        }
        const replayAction = entry.redoAction ?? entry.action;
        if (committedActions[committedIndex] !== replayAction) {
            continue;
        }
        recordAction(entry.action);
        committedIndex += 1;
    }
    if (committedIndex !== committedActions.length) {
        throw new Error('Committed redo actions did not match their history entries');
    }
}

function conflictedRedo(blocked: true | undefined): RedoOutcome {
    if (blocked === true) {
        return { status: 'conflict', blocked: true };
    }
    return { status: 'conflict' };
}

/** A refused preparation is a blocked refusal; every other failure is the replay's own. */
async function runPreparedRedo(
    entries: readonly UndoEntry[],
    startEpoch: number,
    replay: () => Promise<RedoOutcome>
): Promise<RedoOutcome> {
    try {
        return await runPreparedUndoReplay({ entries }, replay, {
            startEpoch,
            onStale: () => ({ status: 'not-applied' }),
        });
    } catch (error) {
        if (error instanceof AppActionBlockedError) {
            return conflictedRedo(true);
        }
        throw error;
    }
}

function executeActionGroupRedo(entries: readonly UndoEntry[], startEpoch: number): Promise<RedoOutcome> {
    return runPreparedRedo(entries, startEpoch, () => replayActionGroupRedo(entries, startEpoch));
}

function settleGroupBatchResult(
    result: Awaited<ReturnType<typeof executeAppActionBatch>>,
    committed: boolean,
    reconciliationError: AppActionCommittedError | null
): RedoOutcome {
    if (result.status === 'ambiguous') {
        return {
            status: 'committed',
            committed: true,
            error: reconciliationError ?? new AppActionCommittedError('appActionBatch', new Error(result.reason)),
        };
    }
    if (result.status === 'committed-with-warning') {
        return {
            status: 'committed',
            committed: true,
            error: reconciliationError ?? new AppActionCommittedError('appActionBatch', new Error(result.warning)),
        };
    }
    if (reconciliationError) {
        return { status: 'committed', committed, error: reconciliationError };
    }
    return { status: 'applied', committed };
}

async function replayActionGroupRedo(entries: readonly UndoEntry[], startEpoch: number): Promise<RedoOutcome> {
    if (!entries.every(isActionEntry)) {
        return { status: 'not-applied' };
    }

    const actions = entries.map((entry) => entry.redoAction ?? entry.action);
    const options: NonNullable<Parameters<typeof executeAppActionBatch>[1]> = {
        undoEntryIds: entries.map((entry) => entry.id),
        skipUndo: true,
        skipMacroRecording: true,
        source: entries[0]?.source,
    };
    let committed = false;
    options.onCommitted = (committedActions) => {
        committed = committedActions.length > 0;
        if (entries[0]?.source !== 'ai' && getUndoHistoryEpoch() === startEpoch) {
            recordCommittedGroupActions(entries, committedActions);
        }
    };
    const result = await executeAppActionBatch(actions, options);
    if (result.status === 'conflicted' || result.status === 'cancelled') {
        return conflictedRedo(result.blocked);
    }
    if (result.status === 'rejected' || result.status === 'failed') {
        throw new Error(`Grouped redo failed: ${result.reason}`);
    }
    if (getUndoHistoryEpoch() !== startEpoch) {
        const staleOutcome = settleGroupBatchResult(result, committed, null);
        return staleOutcome.status === 'committed' ? staleOutcome : { status: 'not-applied' };
    }

    const reconciliationError = reconcileAfterRedoGroup(entries);
    return settleGroupBatchResult(result, committed, reconciliationError);
}

function executeRedo(entry: UndoEntry, startEpoch: number): Promise<RedoOutcome> {
    return runPreparedRedo([entry], startEpoch, () => replayRedo(entry, startEpoch));
}

async function replayRedo(entry: UndoEntry, startEpoch: number): Promise<RedoOutcome> {
    if (entry.kind === 'callback') {
        if (!runCallbackTransition(entry.redo, REDO_NOT_APPLIED, { entry })) {
            return { status: 'not-applied' };
        }
        return { status: 'applied', committed: true };
    }

    const options: NonNullable<Parameters<typeof executeAppAction>[1]> = {
        undoEntryId: entry.id,
        skipUndo: true,
        skipMacroRecording: true,
        replaysRecordedAction: true,
        source: entry.source,
    };
    let committed = false;
    options.onCommitted = () => {
        committed = true;
        if (entry.source !== 'ai' && getUndoHistoryEpoch() === startEpoch) {
            recordAction(entry.action);
        }
    };

    try {
        await executeAppAction(entry.redoAction ?? entry.action, options);
    } catch (error) {
        if (error instanceof AppActionBlockedError) {
            return { status: 'conflict', blocked: true };
        }
        if (error instanceof AppActionConflictError) {
            return { status: 'conflict' };
        }
        if (error instanceof AppActionCommittedError) {
            if (getUndoHistoryEpoch() !== startEpoch) {
                return { status: 'committed', committed: true, error };
            }
            // Every path that reports a committed error did so after the write landed, so
            // the entry's inverse reconciles against live state before this outcome is
            // reported — the ordinary path's own reconcile below, and the grouped path's,
            // which runs it ahead of both committed outcomes. Skipping it here leaves a
            // replayed creation with the clip restored and its take lane not, and the
            // next undo then recaptures that empty lane over the entry's capture.
            return { status: 'committed', committed: true, error: reconcileAfterRedo(entry) ?? error };
        }
        throw error;
    }

    if (getUndoHistoryEpoch() !== startEpoch) {
        return { status: 'not-applied' };
    }
    const reconciliationError = reconcileAfterRedo(entry);
    if (reconciliationError) {
        return { status: 'committed', committed, error: reconciliationError };
    }
    return { status: 'applied', committed };
}

/** One member of a redo step target: an action entry whose replay resolves to
 *  a handler that declares `canReportConflict`. The handler resolved is the one
 *  the redo replay will actually run — `redoAction ?? action`, not the
 *  inverse's. */
function isRedoStepOverCapableMember(entry: UndoEntry): boolean {
    if (!isActionEntry(entry)) {
        return false;
    }
    return getCommandHandler(entry.redoAction ?? entry.action)?.canReportConflict === true;
}

/** The next redoable unit at the head of `future`: one entry, or the whole
 *  contiguous run of entries sharing its `groupId`. */
type RedoCandidate = {
    /** The unit's head entry; its label names the unit to the user. */
    readonly head: UndoEntry;
    /** The unit's entries. */
    readonly entries: readonly UndoEntry[];
    /** What remains of `future` behind the unit. */
    readonly behind: readonly UndoEntry[];
};

function takeRedoCandidate(future: readonly UndoEntry[]): RedoCandidate | null {
    const unit = nextUndoUnit(future);
    if (!unit) {
        return null;
    }
    return { head: future[0]!, entries: future.slice(0, unit.last + 1), behind: future.slice(unit.last + 1) };
}

/** Nothing was redone. Conflicted entries stay exactly where they were; only a
 *  purge of not-applied entries made earlier in the scan needs persisting. */
function settleWithoutRedo({
    startEpoch,
    initialPast,
    initialFuture,
    futureAtConflict,
}: {
    readonly startEpoch: number;
    readonly initialPast: readonly UndoEntry[];
    readonly initialFuture: readonly UndoEntry[];
    readonly futureAtConflict: readonly UndoEntry[];
}): void {
    if (futureAtConflict.length !== initialFuture.length) {
        commitRedoTransition({
            startEpoch,
            initialPast,
            initialFuture,
            retainedFuture: futureAtConflict,
            pastEntries: [],
        });
    }
}

export type RedoResult = {
    /** Whether this call re-applied a history unit rather than refusing or only purging inert entries. */
    readonly headConsumed: boolean;
};

function completeRedo(outcome: RedoOutcome, onCommitted?: () => void): RedoResult {
    try {
        if ((outcome.status === 'committed' || outcome.status === 'applied') && outcome.committed) {
            onCommitted?.();
        }
    } catch (error) {
        throw outcome.status === 'committed' ? outcome.error : error;
    }
    if (outcome.status === 'committed') {
        throw outcome.error;
    }
    return { headConsumed: true };
}

type StepOverRedoInput = {
    readonly startEpoch: number;
    readonly initialPast: readonly UndoEntry[];
    readonly initialFuture: readonly UndoEntry[];
    /** The running `future`, positioned at the conflicted unit's first entry. */
    readonly futureAtConflict: readonly UndoEntry[];
    /** The conflicted unit's entries, which stay at the head of `future`, retryable. */
    readonly conflictedEntries: readonly UndoEntry[];
    readonly onCommitted?: (() => void) | undefined;
};

/**
 * One conflicted redo unit no longer wedges every redo behind it (#2878): the
 * unit is reported by name, kept at the head of `future` for a later retry,
 * and one keystroke steps onto the unit directly behind it — gated, no
 * recursion, at most two notifications per press. This mirrors undo's #2881
 * contract, and the symmetry is deliberate, not assumed, because redo's
 * replay surface is not the one undo's safety argument covered: a redo
 * replays a recorded FORWARD action (`redoAction ?? action`), not a guarded
 * inverse.
 *
 * The reasoning transfers because the guard lives in the HANDLER the replay
 * runs, not in inverse-vs-forward. For a `canReportConflict` handler,
 * `describe()` records the replay payload with the `expected*` snapshot
 * captured when the entry was made — `handleSetTrackGain`, for one, whose
 * paired redo carries `expectedGain` — and its `execute` compares that
 * expectation against the live document, returning `{ status: 'conflict' }`
 * and writing nothing on mismatch. Replays are also self-contained: each
 * action names its entities and carries full arguments, so a replay whose
 * dependency is absent (a track only the conflicted entry would have
 * restored) refuses through that same guard rather than applying wrongly. A
 * gated step therefore ends either in a correct application or a refused one
 * — never a silently wrong one — which is what made stepping over safe in
 * undo.
 *
 * The gate is still what draws the line: `executeAppAction` never calls
 * `validate` on the single dispatch, and handlers routed through
 * `toHandlerExecutionResult` (`no-write` | `written`) can never refuse, so
 * replaying one over a document that never received the conflicted unit's
 * changes could silently overwrite the very divergence that caused the
 * conflict. Between a blocked redo and a clobbered edit, blocked is
 * recoverable.
 */
async function stepOverConflictedRedoOrSettle({
    startEpoch,
    initialPast,
    initialFuture,
    futureAtConflict,
    conflictedEntries,
    onCommitted,
}: StepOverRedoInput): Promise<RedoResult> {
    const next = takeRedoCandidate(futureAtConflict.slice(conflictedEntries.length));
    if (!next || !next.entries.every(isRedoStepOverCapableMember)) {
        settleWithoutRedo({ startEpoch, initialPast, initialFuture, futureAtConflict });
        return { headConsumed: false };
    }

    let outcome: RedoOutcome;
    if (next.head.groupId) {
        outcome = await executeActionGroupRedo(next.entries, startEpoch);
    } else {
        outcome = await executeRedo(next.head, startEpoch);
    }
    if (getUndoHistoryEpoch() !== startEpoch) {
        return handleStaleRedoOutcome(outcome);
    }

    if (outcome.status === 'conflict') {
        // The step target refused too. Nothing was written by either unit,
        // both stay redoable at the head of `future`, and the conflict
        // notification already reported the blocked redo. No third unit is
        // touched.
        settleWithoutRedo({ startEpoch, initialPast, initialFuture, futureAtConflict });
        return { headConsumed: false };
    }
    if (outcome.status === 'not-applied') {
        // Unreachable — the gate admits only action entries whose replay runs
        // a flagged handler — but settling keeps everything in place rather
        // than guess at a purge.
        settleWithoutRedo({ startEpoch, initialPast, initialFuture, futureAtConflict });
        return { headConsumed: false };
    }

    notifySkippedRedoConflict(undoEntryLabel(conflictedEntries[0]!), undoEntryLabel(next.head));
    commitRedoTransition({
        startEpoch,
        initialPast,
        initialFuture,
        retainedFuture: [...conflictedEntries, ...next.behind],
        pastEntries: next.entries,
    });
    return completeRedo(outcome, onCommitted);
}

type ConflictedRedoInput = StepOverRedoInput & {
    /** Names the refused unit to the user. */
    readonly label: string;
    readonly blocked: boolean;
    readonly stepOverConflicts: boolean;
};

/**
 * A head whose redo refused. Nothing was written, so the entry stays at the head of `future`
 * and remains redoable. A blocked refusal (a transient state the handler already reported)
 * steps onto nothing; a diverged document is reported here and #2878 steps onto the unit
 * behind it when the gate admits that replay.
 */
function settleConflictedRedo({
    label,
    blocked,
    stepOverConflicts,
    ...input
}: ConflictedRedoInput): Promise<RedoResult> | RedoResult {
    if (blocked) {
        settleWithoutRedo(input);
        return { headConsumed: false };
    }
    notifyUser(`Cannot redo "${label}": project state has changed`, 'warning');
    if (!stepOverConflicts) {
        settleWithoutRedo(input);
        return { headConsumed: false };
    }
    return stepOverConflictedRedoOrSettle(input);
}

function takeLeadingActionGroup(future: readonly UndoEntry[], entry: UndoEntry): UndoEntry[] | null {
    if (!entry.groupId) {
        return null;
    }
    const groupEntries: UndoEntry[] = [];
    for (const candidate of future) {
        if (candidate.groupId !== entry.groupId) {
            break;
        }
        groupEntries.push(candidate);
    }
    return groupEntries.every(isActionEntry) ? groupEntries : null;
}

type RedoLoopContext = {
    readonly startEpoch: number;
    readonly initialPast: readonly UndoEntry[];
    readonly initialFuture: readonly UndoEntry[];
    readonly stepOverConflicts: boolean;
    readonly onCommitted?: (() => void) | undefined;
};

async function attemptLeadingRedoUnit(
    future: readonly UndoEntry[],
    context: RedoLoopContext
): Promise<
    | { readonly done: true; readonly result: RedoResult }
    | { readonly done: false; readonly nextFuture: readonly UndoEntry[] }
> {
    const entry = future[0]!;
    const groupEntries = takeLeadingActionGroup(future, entry);
    const unitEntries = groupEntries ?? [entry];
    let outcome: RedoOutcome;
    if (groupEntries) {
        outcome = await executeActionGroupRedo(groupEntries, context.startEpoch);
    } else {
        outcome = await executeRedo(entry, context.startEpoch);
    }
    if (getUndoHistoryEpoch() !== context.startEpoch) {
        return { done: true, result: handleStaleRedoOutcome(outcome) };
    }
    if (outcome.status === 'conflict') {
        const result = await settleConflictedRedo({
            startEpoch: context.startEpoch,
            initialPast: context.initialPast,
            initialFuture: context.initialFuture,
            futureAtConflict: future,
            conflictedEntries: unitEntries,
            label: undoEntryLabel(entry),
            blocked: outcome.blocked === true,
            stepOverConflicts: context.stepOverConflicts,
            onCommitted: context.onCommitted,
        });
        return { done: true, result };
    }
    const nextFuture = future.slice(unitEntries.length);
    if (groupEntries || outcome.status === 'applied' || outcome.status === 'committed') {
        commitRedoTransition({
            startEpoch: context.startEpoch,
            initialPast: context.initialPast,
            initialFuture: context.initialFuture,
            retainedFuture: nextFuture,
            pastEntries: unitEntries,
        });
        return { done: true, result: completeRedo(outcome, context.onCommitted) };
    }
    return { done: false, nextFuture };
}

async function redoImpl(stepOverConflicts: boolean, onCommitted?: () => void): Promise<RedoResult> {
    const stored = undoStore.value;
    if (!stored || stored.future.length === 0) {
        return { headConsumed: false };
    }
    const startEpoch = getUndoHistoryEpoch();
    const state = normalizeSingletonUndoGroups(stored);
    if (state !== stored) {
        undoStore.set(state);
    }

    const context: RedoLoopContext = {
        startEpoch,
        initialPast: state.past,
        initialFuture: state.future,
        stepOverConflicts,
        onCommitted,
    };
    let future: readonly UndoEntry[] = state.future;
    while (future.length > 0) {
        const step = await attemptLeadingRedoUnit(future, context);
        if (step.done) {
            return step.result;
        }
        future = step.nextFuture;
    }

    if (future.length !== state.future.length) {
        commitRedoTransition({
            startEpoch,
            initialPast: state.past,
            initialFuture: state.future,
            retainedFuture: future,
            pastEntries: [],
        });
    }
    return { headConsumed: false };
}

export type RedoOptions = {
    /**
     * Whether one keystroke may step over a conflicted unit onto a
     * conflict-capable unit behind it (#2878). Defaults to `true` — every
     * user-driven entry point wants the step. Step-targeted history moves pass
     * `false`: the step they target names the entry to STOP at, so stepping
     * over a conflicted unit there would redo a unit no history row names. With
     * `false`, a conflicted unit leaves `past` unchanged, which is how such a
     * move tells that nothing was applied.
     */
    readonly stepOverConflicts?: boolean;
    /** Called once after a replay applies, including a committed error, but never for a no-write replay. */
    readonly onCommitted?: () => void;
};

export async function redo(options: RedoOptions = {}): Promise<void> {
    flushActiveKeyboardGestures();
    await runUndoRedoExclusive(() =>
        runAfterPendingRecordingSettlement(async () => {
            for (let pending = waitForPendingForwardActions(); pending; pending = waitForPendingForwardActions()) {
                await pending;
            }
            const endNavigation = beginUndoNavigation();
            try {
                return await redoImpl(options.stepOverConflicts ?? true, options.onCommitted);
            } finally {
                endNavigation();
            }
        })
    );
}
