import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { type AppAction } from '#/utils/handlerContract';

import { AppActionAdmissionRefusedError, AppActionConflictError } from '../../errors/AppActionExecutionError';
import { type UndoEntry } from '../../models/UndoEntry';
import { undoStore } from '../../stores/undoStore';
import { undoTreeStore, type UndoTreeStoreState } from '../../stores/undoTree';
import { ACTION_LABELS } from '../actionLabels';
import { executeAppAction } from '../executeAppAction';
import { getProjectMutationAdmissionFailure } from '../getProjectMutationAdmissionFailure';
import { humanizeActionType } from '../humanizeActionType';
import { isAppActionCommittedError } from '../isAppActionCommittedError';
import { normalizeLegacyLoopAnchorInverse } from '../normalizeLegacyLoopAnchorInverse';
import { runCallbackTransition } from '../runCallbackTransition';
import { runUndoRedoExclusive } from '../undoRedo';
import { runPreparedUndoReplay } from '../undoReplayPreparationPort';
import { UNDO_CONFLICT } from '../undoResult';
import { undoTreeMoveTo } from '../undoTree/undoTreeMoveTo';

// Some handlers (such as extractGroove) put a kebab-case code in conflict reason for programmatic callers.
const MACHINE_CODE_REASON = /^[a-z0-9]+(?:-[a-z0-9]+)+$/u;

export type MacroUndoSnapshot = {
    readonly priorPast: readonly UndoEntry[];
    readonly priorPastIds: ReadonlySet<string>;
    readonly priorFuture: readonly UndoEntry[];
    readonly priorUndoTree: UndoTreeStoreState | null;
};

export function captureMacroUndoSnapshot(): MacroUndoSnapshot {
    const priorPast = [...(undoStore.value?.past ?? [])];
    const priorPastIds = new Set(priorPast.map((entry) => entry.id));
    const priorFuture = [...(undoStore.value?.future ?? [])];
    const priorUndoTree = undoTreeStore.value;
    return { priorPast, priorPastIds, priorFuture, priorUndoTree };
}

function formatRollbackEntryFailure(entry: UndoEntry, detail: string): string {
    const fallbackLabel = entry.kind === 'callback' ? 'callback' : entry.action.type;
    const label = entry.label || fallbackLabel;
    return `${label}: ${detail}`;
}

function isSamePastIds(left: readonly UndoEntry[], right: readonly UndoEntry[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    return left.every((entry, index) => entry.id === right[index]?.id);
}

/**
 * Roll back every undo entry pushed since `snapshot` was captured, newest-first.
 * Returns `null` when nothing needed rolling back or every applied entry reverted
 * cleanly; returns a user-facing description of the rollback failure otherwise.
 */
export async function rollbackMacroAppliedSteps(snapshot: MacroUndoSnapshot): Promise<string | null> {
    return runUndoRedoExclusive(async () => {
        const appliedEntries = (undoStore.value?.past ?? []).filter((entry) => !snapshot.priorPastIds.has(entry.id));
        if (appliedEntries.length === 0) {
            return null;
        }

        try {
            return await runPreparedUndoReplay({ entries: appliedEntries }, async () => {
                const revertedEntries: UndoEntry[] = [];
                let rollbackFailure: string | null = null;

                for (let index = appliedEntries.length - 1; index >= 0; index -= 1) {
                    const entry = appliedEntries[index]!;
                    try {
                        flushAutomergeStorageWrites();

                        if (entry.kind === 'callback') {
                            if (!runCallbackTransition(entry.undo, UNDO_CONFLICT, { entry })) {
                                rollbackFailure = formatRollbackEntryFailure(entry, 'project state has changed');
                                break;
                            }
                            revertedEntries.unshift(entry);
                            continue;
                        }

                        if (entry.inverseAction === null) {
                            rollbackFailure = formatRollbackEntryFailure(entry, 'no inverse command to replay');
                            break;
                        }

                        await executeAppAction(normalizeLegacyLoopAnchorInverse(entry.inverseAction), {
                            undoEntryId: entry.id,
                            skipUndo: true,
                            skipMacroRecording: true,
                            replaysRecordedAction: true,
                        });
                        revertedEntries.unshift(entry);
                    } catch (rollbackError) {
                        if (isAppActionCommittedError(rollbackError)) {
                            revertedEntries.unshift(entry);
                        }
                        const detail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
                        rollbackFailure = formatRollbackEntryFailure(entry, detail);
                        break;
                    }
                }

                try {
                    flushAutomergeStorageWrites();
                } catch (flushError) {
                    if (rollbackFailure === null) {
                        rollbackFailure = flushError instanceof Error ? flushError.message : String(flushError);
                    }
                }

                const revertedIds = new Set(revertedEntries.map((entry) => entry.id));
                const live = undoStore.value;
                if (live) {
                    const nextPast = live.past.filter((entry) => !revertedIds.has(entry.id));
                    if (rollbackFailure === null) {
                        const canRestorePriorSnapshot =
                            isSamePastIds(nextPast, snapshot.priorPast) && live.future.length === 0;
                        undoStore.set({
                            past: nextPast,
                            future: canRestorePriorSnapshot ? [...snapshot.priorFuture] : live.future,
                        });
                        if (
                            snapshot.priorUndoTree?.enabled &&
                            undoTreeStore.value?.enabled &&
                            canRestorePriorSnapshot
                        ) {
                            undoTreeStore.set(snapshot.priorUndoTree);
                        } else {
                            undoTreeMoveTo(nextPast.at(-1)?.id ?? null);
                        }
                    } else {
                        undoStore.set({ past: nextPast, future: live.future });
                        undoTreeMoveTo(nextPast.at(-1)?.id ?? null);
                    }
                }

                return rollbackFailure;
            });
        } catch (prepError) {
            if (prepError instanceof AppActionConflictError && prepError.reason) {
                return prepError.reason;
            }
            return prepError instanceof Error ? prepError.message : String(prepError);
        }
    });
}

export type FormatMacroStepRefusalArgs = {
    readonly action: AppAction;
    readonly stepIndex: number;
    readonly totalSteps: number;
    readonly error: AppActionConflictError;
    readonly rollbackFailure: string | null;
};

export function formatMacroStepRefusal({
    action,
    stepIndex,
    totalSteps,
    error,
    rollbackFailure,
}: FormatMacroStepRefusalArgs): string {
    const stepLabel = ACTION_LABELS[action.type] ?? humanizeActionType(action.type);
    const stepPrefix = `Step ${stepIndex + 1} of ${totalSteps} (${stepLabel})`;
    const rawReason = error.reason?.trim();

    let base: string;
    if (rawReason && !MACHINE_CODE_REASON.test(rawReason)) {
        base = `${stepPrefix} failed: ${rawReason}`;
    } else if (error instanceof AppActionAdmissionRefusedError) {
        base = `${stepPrefix} failed: ${getProjectMutationAdmissionFailure() ?? "the project can't be changed right now"}`;
    } else {
        base = `${stepPrefix} conflicts with current project state`;
    }

    if (rollbackFailure !== null) {
        const cleanBase = base.replace(/\.$/u, '');
        return `${cleanBase}; could not roll back earlier steps (${rollbackFailure})`;
    }
    return base;
}
