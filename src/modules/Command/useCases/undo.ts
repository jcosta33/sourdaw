import { notifyUser } from '#/utils/Notification/notifyUser';
import { flushActiveKeyboardGestures } from '#/utils/UI/activeKeyboardGesture';

import { AppActionBlockedError, type AppActionCommittedError } from '../errors/AppActionExecutionError';
import { isActionEntry, type UndoEntry } from '../models/UndoEntry';
import { isInertUndoUnit, newestUndoUnit, undoEntryLabel } from '../models/UndoUnit';
import { waitForPendingForwardActions } from '../stores/pendingForwardActions';
import { getUndoEditEpoch, getUndoHistoryEpoch } from '../stores/undoHistoryEpoch';
import { beginUndoNavigation } from '../stores/undoNavigationStore';
import { undoStore } from '../stores/undoStore';

import { applyUndo } from './applyUndoEntry';
import { commitUndoTransition } from './commitUndoTransition';
import { createLegacyTrimUndoAuthorizer, type LegacyTrimUndoAuthorizer } from './createLegacyTrimUndoAuthorizer';
import { executeActionGroupUndo } from './executeActionGroupUndo';
import { executeAppAction } from './executeAppAction';
import { getCommandHandler } from './getCommandHandler';
import { getProjectMutationAdmissionFailure } from './getProjectMutationAdmissionFailure';
import { normalizeSingletonUndoGroups } from './normalizeSingletonUndoGroups';
import { runAfterPendingRecordingSettlement } from './undoRecordingSettlementPort';
import { runUndoRedoExclusive } from './undoRedo';
import { runPreparedUndoReplay } from './undoReplayPreparationPort';

/** What one `undo()` call did to the entry that headed `past` when it began. */
export type UndoResult = {
    /**
     * `false` when that entry is still on `past`, because its inverse conflicted
     * and wrote nothing. A caller sweeping the history must stop there rather
     * than count entries: one call also drops any inert entries it passes, so
     * `past` can shorten by more than the sweep asked for, and stack length says
     * nothing about whether the entry it stopped at is still applied.
     */
    readonly headConsumed: boolean;
};

function notifyUndoConflict(label: string): void {
    notifyUser(`Cannot undo "${label}": project state has changed`, 'warning');
}

function notifyPartialGroupUndo(label: string): void {
    notifyUser(`Only part of "${label}" could be undone: project state has changed`, 'warning');
}

function notifySkippedUndoConflict(skippedLabel: string, undoneLabel: string): void {
    notifyUser(`Skipped "${skippedLabel}": project state has changed; undid "${undoneLabel}"`, 'warning');
}

function handleStaleUndoOutcome(outcome: CandidateOutcome): UndoResult {
    if (outcome.status === 'undone' && outcome.committedError) {
        throw outcome.committedError;
    }
    return { headConsumed: false };
}

/**
 * The newest undoable unit on `past`: one entry, or the whole contiguous run of
 * entries sharing its `groupId`.
 */
type UndoCandidate = {
    /** The newest entry of the unit; its label names the unit to the user. */
    readonly head: UndoEntry;
    /** The unit's entries, oldest first. */
    readonly entries: readonly UndoEntry[];
    /** What remains of `past` beneath the unit. */
    readonly below: readonly UndoEntry[];
};

function takeCandidate(past: readonly UndoEntry[]): UndoCandidate | null {
    const unit = newestUndoUnit(past);
    if (!unit) {
        return null;
    }
    return { head: past[unit.last]!, entries: past.slice(unit.first), below: past.slice(0, unit.first) };
}

/** `past` with every fully inert unit at its top removed. Undoing one writes
 *  nothing, so dropping it costs the user no undo; partially inert units stay. */
function dropInertTopUnits(past: readonly UndoEntry[]): readonly UndoEntry[] {
    let remaining = past;
    for (;;) {
        const top = takeCandidate(remaining);
        if (!top || !isInertUndoUnit(top.entries)) {
            return remaining;
        }
        remaining = top.below;
    }
}

/** One member of a step target: an action entry whose inverse resolves to a
 *  handler that declares `canReportConflict`. */
function isStepOverCapableMember(entry: UndoEntry): boolean {
    if (!isActionEntry(entry) || entry.inverseAction === null) {
        return false;
    }
    return getCommandHandler(entry.inverseAction)?.canReportConflict === true;
}

/**
 * Whether undo may step over one conflicted unit onto the candidate beneath it
 * (#2881). Guardedness is a property of the HANDLER an inverse will run, not of
 * the undo entry: `executeAppAction` never calls `handler.validate`, and many
 * undoable handlers route through `toHandlerExecutionResult` (`no-write` |
 * `written`) and can never refuse. So the step is admitted only when EVERY
 * member is an action entry whose `inverseAction` resolves to a handler that
 * declares `canReportConflict` — one whose `execute` can genuinely return
 * `{ status: 'conflict' }`. A callback member reports success unconditionally,
 * an unflagged handler cannot refuse, and a missing handler resolves to
 * nothing, so stepping onto any of them could silently overwrite the very edit
 * that caused the conflict. Between a blocked history and a clobbered edit,
 * blocked is recoverable.
 */
function canStepOverConflictOnto(candidate: UndoCandidate): boolean {
    return candidate.entries.every(isStepOverCapableMember);
}

/**
 * Whether the whole unit can be replayed as one inverse batch. That needs every
 * member to be an action entry carrying an `inverseAction`; a callback member has
 * no action to batch, and a member without an inverse has nothing to contribute.
 * Anything else is replayed member by member instead.
 */
function isAtomicActionGroup(entries: readonly UndoEntry[]): boolean {
    return entries.every((entry) => isActionEntry(entry) && entry.inverseAction !== null);
}

type CandidateOutcome =
    /** At least one entry was undone. `retained` keeps its place on `past`. */
    | {
          readonly status: 'undone';
          readonly applied: boolean;
          readonly undone: readonly UndoEntry[];
          readonly retained: readonly UndoEntry[];
          /** An older member of the same unit conflicted after the undone ones ran. */
          readonly partialConflict: boolean;
          readonly committedError?: AppActionCommittedError | undefined;
      }
    /** Nothing to undo and nothing written: the unit is dropped. */
    | { readonly status: 'inert' }
    /** Nothing was written. `retained` stays on `past` and stays retryable. `blocked`: a transient refusal the handler already reported, never stepped over. */
    | { readonly status: 'conflict'; readonly retained: readonly UndoEntry[]; readonly blocked?: true };

/** Undoes a unit member by member, newest first. Used for every unit that is not
 *  an atomic action group: a single entry, or a group mixing callbacks, inert
 *  entries and actions, whose members can only be replayed one at a time. */
async function undoEntriesNewestFirst(entries: readonly UndoEntry[], startEpoch: number): Promise<CandidateOutcome> {
    const legacyTrim = createLegacyTrimUndoAuthorizer(entries);
    if (legacyTrim.hasCallbackAfterLegacyTrim) {
        return { status: 'conflict', retained: entries };
    }
    try {
        return await runPreparedUndoReplay(
            { entries },
            () => replayEntriesNewestFirst(entries, legacyTrim.authorizerAt, startEpoch),
            { startEpoch, onStale: () => ({ status: 'inert' }) }
        );
    } catch (error) {
        if (error instanceof AppActionBlockedError) {
            return { status: 'conflict', retained: entries, blocked: true };
        }
        throw error;
    }
}

function staleReplayOutcome(
    outcome: Awaited<ReturnType<typeof applyUndo>>,
    entry: UndoEntry,
    undone: readonly UndoEntry[],
    retained: readonly UndoEntry[]
): CandidateOutcome {
    if (outcome.status === 'committed') {
        return {
            status: 'undone',
            applied: true,
            undone: [entry, ...undone],
            retained,
            partialConflict: false,
            committedError: outcome.error,
        };
    }
    return { status: 'inert' };
}

function conflictReplayOutcome({
    retained,
    undone,
    applied,
    blocked,
}: {
    readonly retained: readonly UndoEntry[];
    readonly undone: readonly UndoEntry[];
    readonly applied: boolean;
    readonly blocked: boolean;
}): CandidateOutcome {
    if (undone.length > 0) {
        return { status: 'undone', undone, retained, partialConflict: true, applied };
    }
    if (blocked) {
        return { status: 'conflict', retained, blocked: true };
    }
    return { status: 'conflict', retained };
}

async function replayEntriesNewestFirst(
    entries: readonly UndoEntry[],
    authorizerAt: LegacyTrimUndoAuthorizer['authorizerAt'],
    startEpoch: number
): Promise<CandidateOutcome> {
    const undone: UndoEntry[] = [];
    let applied = false;

    for (let index = entries.length - 1; index >= 0; index--) {
        if (getUndoHistoryEpoch() !== startEpoch) {
            return { status: 'inert' };
        }
        const entry = entries[index]!;
        const authorizeFirstHandler = authorizerAt(index);
        const outcome = await applyUndo({ entry, runExecuteAppAction: executeAppAction, authorizeFirstHandler });
        if (getUndoHistoryEpoch() !== startEpoch) {
            return staleReplayOutcome(outcome, entry, undone, entries.slice(0, index));
        }

        if (outcome.status === 'inert') {
            continue;
        }
        if (outcome.status === 'conflict') {
            return conflictReplayOutcome({
                retained: entries.slice(0, index + 1),
                undone,
                applied,
                blocked: outcome.blocked === true,
            });
        }

        applied ||= outcome.status === 'committed' || outcome.applied === true;
        undone.unshift(entry);
        if (outcome.status === 'committed') {
            return {
                status: 'undone',
                applied,
                undone,
                retained: entries.slice(0, index),
                partialConflict: false,
                committedError: outcome.error,
            };
        }
    }

    if (undone.length === 0) {
        return { status: 'inert' };
    }
    return { status: 'undone', undone, retained: [], partialConflict: false, applied };
}

function conflictOutcome(retained: readonly UndoEntry[], blocked: boolean): CandidateOutcome {
    if (blocked) {
        return { status: 'conflict', retained, blocked: true };
    }
    return { status: 'conflict', retained };
}

async function undoCandidate(candidate: UndoCandidate, startEpoch: number): Promise<CandidateOutcome> {
    if (!candidate.head.groupId || !isAtomicActionGroup(candidate.entries)) {
        return undoEntriesNewestFirst(candidate.entries, startEpoch);
    }

    let applied = false;
    const outcome = await executeActionGroupUndo(candidate.entries, {
        startEpoch,
        onCommitted: (actions) => {
            applied = actions.length > 0;
        },
    });
    if (outcome.status === 'conflict') {
        return conflictOutcome(candidate.entries, outcome.blocked === true);
    }
    if (outcome.status === 'inert') {
        return { status: 'inert' };
    }
    return {
        status: 'undone',
        applied: applied || outcome.status === 'committed',
        undone: candidate.entries,
        retained: [],
        partialConflict: false,
        committedError: outcome.status === 'committed' ? outcome.error : undefined,
    };
}

type UndoSettleInput = {
    readonly startEpoch: number;
    readonly startEditEpoch: number;
    readonly initialPast: readonly UndoEntry[];
    /** The entry that headed `past` when the call began. */
    readonly headId: string;
    readonly retainedPast: readonly UndoEntry[];
};

type UndoCommitInput = UndoSettleInput & {
    readonly undoneEntries: readonly UndoEntry[];
};

function toUndoResult(headId: string, retainedPast: readonly UndoEntry[]): UndoResult {
    return { headConsumed: !retainedPast.some((entry) => entry.id === headId) };
}

function commitUndo({
    startEpoch,
    startEditEpoch,
    initialPast,
    headId,
    retainedPast,
    undoneEntries,
}: UndoCommitInput): UndoResult {
    commitUndoTransition({ startEpoch, startEditEpoch, initialPast, retainedPast, futureEntries: undoneEntries });
    return toUndoResult(headId, retainedPast);
}

/** Nothing was undone. Conflicted entries stay exactly where they were; only a
 *  purge of inert entries needs persisting so their wedge is gone. */
function settleWithoutUndo({
    startEpoch,
    startEditEpoch,
    initialPast,
    headId,
    retainedPast,
}: UndoSettleInput): UndoResult {
    if (retainedPast.length !== initialPast.length) {
        commitUndoTransition({ startEpoch, startEditEpoch, initialPast, retainedPast, futureEntries: [] });
    }
    return toUndoResult(headId, retainedPast);
}

type StepOverInput = {
    readonly startEpoch: number;
    readonly startEditEpoch: number;
    readonly initialPast: readonly UndoEntry[];
    readonly headId: string;
    /** The conflicted unit's head entry, which names it in the skip notification. */
    readonly conflictedHead: UndoEntry;
    /** The conflicted unit's entries, which stay on `past` at the head, retryable. */
    readonly retained: readonly UndoEntry[];
    /** `past` beneath the conflicted unit. */
    readonly beneath: readonly UndoEntry[];
    readonly onCommitted?: (() => void) | undefined;
};

/**
 * One conflicted unit no longer wedges the whole history behind it (#2881): a
 * single step onto the first unit beneath that is not fully inert is attempted,
 * gated by `canStepOverConflictOnto`, and nothing further. Fully inert units
 * between the two are no step target — undoing one writes nothing — so they are
 * dropped exactly as the head purge drops them, and stay dropped whether or not
 * the step that follows is admitted. One keystroke touches at most two real
 * units (the conflicted head attempted, one step target undone) and emits at
 * most two notifications (the conflict message plus the skip summary) — never an
 * unbounded scan. The conflicted unit stays at the head of `past`, retryable, so
 * `headConsumed` stays `false` and history sweeps still stop on it.
 */
async function stepOverConflictedHeadOrSettle({
    startEpoch,
    startEditEpoch,
    initialPast,
    headId,
    conflictedHead,
    retained,
    beneath,
    onCommitted,
}: StepOverInput): Promise<UndoResult> {
    const beneathPastInert = dropInertTopUnits(beneath);
    const next = takeCandidate(beneathPastInert);
    if (!next || !canStepOverConflictOnto(next)) {
        return settleWithoutUndo({
            startEpoch,
            startEditEpoch,
            initialPast,
            headId,
            retainedPast: [...beneathPastInert, ...retained],
        });
    }

    const outcome = await undoCandidate(next, startEpoch);
    if (getUndoHistoryEpoch() !== startEpoch) {
        return handleStaleUndoOutcome(outcome);
    }
    if (outcome.status === 'conflict') {
        // The step target refused too. Nothing was written by either unit, both
        // stay on `past` retryable, and the conflict notification already
        // reported the blocked undo. No third unit is touched.
        return settleWithoutUndo({
            startEpoch,
            startEditEpoch,
            initialPast,
            headId,
            retainedPast: [...next.below, ...outcome.retained, ...retained],
        });
    }
    if (outcome.status === 'inert') {
        // Unreachable — fully inert units beneath were dropped above, and the
        // gate admits only members carrying an inverse — but dropping an inert
        // unit here matches the scan's own inert purge.
        return settleWithoutUndo({
            startEpoch,
            startEditEpoch,
            initialPast,
            headId,
            retainedPast: [...next.below, ...retained],
        });
    }

    // The gate admits only all-flagged atomic groups and single flagged entries,
    // so a partial conflict inside the step target cannot arise.
    notifySkippedUndoConflict(undoEntryLabel(conflictedHead), undoEntryLabel(next.head));
    const result = commitUndo({
        startEpoch,
        startEditEpoch,
        initialPast,
        headId,
        retainedPast: [...next.below, ...outcome.retained, ...retained],
        undoneEntries: outcome.undone,
    });
    try {
        if (outcome.applied) {
            onCommitted?.();
        }
    } catch (error) {
        throw outcome.committedError ?? error;
    }
    if (outcome.committedError) {
        throw outcome.committedError;
    }
    return result;
}

type ConflictedHeadInput = StepOverInput & {
    readonly blocked: boolean;
    readonly stepOverConflicts: boolean;
};

/**
 * A head whose inverse refused. A blocked refusal (a transient state the handler already
 * reported) leaves the history untouched and steps over nothing; a diverged document is
 * reported here and may step onto the unit beneath.
 */
function settleConflictedHead({
    blocked,
    stepOverConflicts,
    ...input
}: ConflictedHeadInput): Promise<UndoResult> | UndoResult {
    const { startEpoch, startEditEpoch, initialPast, headId, beneath, retained } = input;
    if (blocked) {
        return settleWithoutUndo({
            startEpoch,
            startEditEpoch,
            initialPast,
            headId,
            retainedPast: [...beneath, ...retained],
        });
    }
    notifyUndoConflict(undoEntryLabel(input.conflictedHead));
    if (!stepOverConflicts) {
        return settleWithoutUndo({
            startEpoch,
            startEditEpoch,
            initialPast,
            headId,
            retainedPast: [...beneath, ...retained],
        });
    }
    return stepOverConflictedHeadOrSettle(input);
}

function finalizeCommittedUndo(
    context: UndoLoopContext,
    candidate: UndoCandidate,
    beneath: readonly UndoEntry[],
    outcome: Extract<CandidateOutcome, { status: 'undone' }>
): UndoResult {
    if (outcome.partialConflict) {
        notifyPartialGroupUndo(undoEntryLabel(candidate.head));
    }
    const result = commitUndo({
        startEpoch: context.startEpoch,
        startEditEpoch: context.startEditEpoch,
        initialPast: context.initialPast,
        headId: context.headId,
        retainedPast: [...beneath, ...outcome.retained],
        undoneEntries: outcome.undone,
    });
    try {
        if (outcome.applied) {
            context.onCommitted?.();
        }
    } catch (error) {
        throw outcome.committedError ?? error;
    }
    if (outcome.committedError) {
        throw outcome.committedError;
    }
    return result;
}

type UndoLoopContext = {
    readonly startEpoch: number;
    readonly startEditEpoch: number;
    readonly initialPast: readonly UndoEntry[];
    readonly headId: string;
    readonly stepOverConflicts: boolean;
    readonly onCommitted?: (() => void) | undefined;
};

async function undoImpl(stepOverConflicts: boolean, onCommitted?: () => void): Promise<UndoResult> {
    const stored = undoStore.value;
    if (!stored || stored.past.length === 0) {
        return { headConsumed: false };
    }
    const startEpoch = getUndoHistoryEpoch();
    const startEditEpoch = getUndoEditEpoch();
    const initial = normalizeSingletonUndoGroups(stored);
    if (initial !== stored) {
        undoStore.set(initial);
    }

    const initialPast: readonly UndoEntry[] = initial.past;
    const headId = initialPast[initialPast.length - 1]!.id;
    const context: UndoLoopContext = {
        startEpoch,
        startEditEpoch,
        initialPast,
        headId,
        stepOverConflicts,
        onCommitted,
    };
    let past = dropInertTopUnits(initialPast);

    if (getProjectMutationAdmissionFailure() !== null) {
        if (past.length > 0) {
            notifyUndoConflict(undoEntryLabel(past[past.length - 1]!));
        }
        return settleWithoutUndo({ startEpoch, startEditEpoch, initialPast, headId, retainedPast: past });
    }

    for (;;) {
        const candidate = takeCandidate(past);
        if (!candidate) {
            return settleWithoutUndo({ startEpoch, startEditEpoch, initialPast, headId, retainedPast: past });
        }
        past = candidate.below;

        const outcome = await undoCandidate(candidate, startEpoch);
        if (getUndoHistoryEpoch() !== startEpoch) {
            return handleStaleUndoOutcome(outcome);
        }
        if (outcome.status === 'inert') {
            continue;
        }
        if (outcome.status === 'conflict') {
            return settleConflictedHead({
                startEpoch,
                startEditEpoch,
                initialPast,
                headId,
                conflictedHead: candidate.head,
                retained: outcome.retained,
                beneath: past,
                blocked: outcome.blocked === true,
                stepOverConflicts,
                onCommitted,
            });
        }
        return finalizeCommittedUndo(context, candidate, past, outcome);
    }
}

export type UndoOptions = {
    /**
     * Whether one keystroke may step over a conflicted head onto a
     * conflict-capable unit beneath it (#2881). Defaults to `true` — every
     * user-driven entry point (keyboard, menu, buttons, commands) wants the
     * step. Anchor-targeted history sweeps pass `false`: the row they target
     * names the entry to STOP at, so stepping past a conflicted head there
     * would undo the row the user clicked to keep.
     */
    readonly stepOverConflicts?: boolean;
    /** Called once after an inverse applies, including a step beneath a retained conflict or a committed error. */
    readonly onCommitted?: () => void;
};

export function undo(options: UndoOptions = {}): Promise<UndoResult> {
    flushActiveKeyboardGestures();
    return runUndoRedoExclusive(() =>
        runAfterPendingRecordingSettlement(async () => {
            for (let pending = waitForPendingForwardActions(); pending; pending = waitForPendingForwardActions()) {
                await pending;
            }
            const endNavigation = beginUndoNavigation();
            try {
                return await undoImpl(options.stepOverConflicts ?? true, options.onCommitted);
            } finally {
                endNavigation();
            }
        })
    );
}
