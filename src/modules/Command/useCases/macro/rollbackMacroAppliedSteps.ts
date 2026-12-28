import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';

import { AppActionConflictError } from '../../errors/AppActionExecutionError';
import { type UndoEntry } from '../../models/UndoEntry';
import { getUndoEditEpoch, getUndoHistoryEpoch } from '../../stores/undoHistoryEpoch';
import { undoStore } from '../../stores/undoStore';
import { undoTreeStore } from '../../stores/undoTree';
import { executeAppAction } from '../executeAppAction';
import { isAppActionCommittedError } from '../isAppActionCommittedError';
import { normalizeLegacyLoopAnchorInverse } from '../normalizeLegacyLoopAnchorInverse';
import { runCallbackTransition } from '../runCallbackTransition';
import { runUndoRedoExclusive } from '../undoRedo';
import { runPreparedUndoReplay } from '../undoReplayPreparationPort';
import { UNDO_CONFLICT } from '../undoResult';
import { undoTreeMoveTo } from '../undoTree/undoTreeMoveTo';

import { type MacroUndoSnapshot } from './captureMacroUndoSnapshot';

function formatRollbackEntryFailure(entry: UndoEntry, detail: string): string {
    const fallbackLabel = entry.kind === 'callback' ? 'callback' : entry.action.type;
    const label = entry.label || fallbackLabel;
    return `${label}: ${detail}`;
}

function formatErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isSamePastIds(left: readonly UndoEntry[], right: readonly UndoEntry[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    return left.every((entry, index) => entry.id === right[index]?.id);
}

async function replaySingleRollbackEntry(entry: UndoEntry): Promise<{ reverted: boolean; failure: string | null }> {
    try {
        flushAutomergeStorageWrites();

        if (entry.kind === 'callback') {
            if (!runCallbackTransition(entry.undo, UNDO_CONFLICT, { entry })) {
                return { reverted: false, failure: formatRollbackEntryFailure(entry, 'project state has changed') };
            }
            return { reverted: true, failure: null };
        }

        if (entry.inverseAction === null) {
            return { reverted: false, failure: formatRollbackEntryFailure(entry, 'no inverse command to replay') };
        }

        await executeAppAction(normalizeLegacyLoopAnchorInverse(entry.inverseAction), {
            undoEntryId: entry.id,
            skipUndo: true,
            skipMacroRecording: true,
            replaysRecordedAction: true,
        });
        return { reverted: true, failure: null };
    } catch (rollbackError) {
        return {
            reverted: isAppActionCommittedError(rollbackError),
            failure: formatRollbackEntryFailure(entry, formatErrorMessage(rollbackError)),
        };
    }
}

function restoreCleanUndoState(
    snapshot: MacroUndoSnapshot,
    startEditEpoch: number,
    liveFuture: readonly UndoEntry[],
    nextPast: UndoEntry[]
): void {
    if (getUndoHistoryEpoch() !== snapshot.historyEpoch) {
        return;
    }
    const canRestorePriorSnapshot =
        isSamePastIds(nextPast, snapshot.priorPast) && liveFuture.length === 0 && getUndoEditEpoch() === startEditEpoch;
    undoStore.set({
        past: nextPast,
        future: canRestorePriorSnapshot ? [...snapshot.priorFuture] : [...liveFuture],
    });
    if (snapshot.priorUndoTree?.enabled && undoTreeStore.value?.enabled && canRestorePriorSnapshot) {
        undoTreeStore.set(snapshot.priorUndoTree);
    } else {
        undoTreeMoveTo(nextPast.at(-1)?.id ?? null);
    }
}

function reconcileRolledBackUndoState(
    snapshot: MacroUndoSnapshot,
    startEditEpoch: number,
    revertedEntries: readonly UndoEntry[],
    rollbackFailure: string | null
): void {
    if (getUndoHistoryEpoch() !== snapshot.historyEpoch) {
        return;
    }
    const live = undoStore.value;
    if (!live) {
        return;
    }

    const revertedIds = new Set(revertedEntries.map((entry) => entry.id));
    const nextPast = live.past.filter((entry) => !revertedIds.has(entry.id));

    if (rollbackFailure !== null) {
        undoStore.set({ past: nextPast, future: live.future });
        undoTreeMoveTo(nextPast.at(-1)?.id ?? null);
        return;
    }

    restoreCleanUndoState(snapshot, startEditEpoch, live.future, nextPast);
}

/**
 * Roll back every undo entry pushed since `snapshot` was captured, newest-first.
 * Returns `null` when nothing needed rolling back or every applied entry reverted
 * cleanly; returns a user-facing description of the rollback failure otherwise.
 */
export async function rollbackMacroAppliedSteps(snapshot: MacroUndoSnapshot): Promise<string | null> {
    return runUndoRedoExclusive(async () => {
        if (getUndoHistoryEpoch() !== snapshot.historyEpoch) {
            return null;
        }
        const startEditEpoch = getUndoEditEpoch();
        const appliedEntries = (undoStore.value?.past ?? []).filter((entry) => !snapshot.priorPastIds.has(entry.id));
        if (appliedEntries.length === 0) {
            return null;
        }

        try {
            return await runPreparedUndoReplay(
                { entries: appliedEntries },
                async () => {
                    const revertedEntries: UndoEntry[] = [];
                    let rollbackFailure: string | null = null;

                    for (let index = appliedEntries.length - 1; index >= 0; index -= 1) {
                        if (getUndoHistoryEpoch() !== snapshot.historyEpoch) {
                            break;
                        }
                        const entry = appliedEntries[index];
                        if (!entry) {
                            continue;
                        }
                        const result = await replaySingleRollbackEntry(entry);
                        if (getUndoHistoryEpoch() !== snapshot.historyEpoch) {
                            break;
                        }
                        if (result.reverted) {
                            revertedEntries.unshift(entry);
                        }
                        if (result.failure !== null) {
                            rollbackFailure = result.failure;
                            break;
                        }
                    }

                    if (getUndoHistoryEpoch() !== snapshot.historyEpoch) {
                        return null;
                    }

                    try {
                        flushAutomergeStorageWrites();
                    } catch (flushError) {
                        rollbackFailure ??= formatErrorMessage(flushError);
                    }

                    reconcileRolledBackUndoState(snapshot, startEditEpoch, revertedEntries, rollbackFailure);
                    return rollbackFailure;
                },
                { startEpoch: snapshot.historyEpoch, onStale: () => null }
            );
        } catch (prepError) {
            if (getUndoHistoryEpoch() !== snapshot.historyEpoch) {
                return null;
            }
            if (prepError instanceof AppActionConflictError && prepError.reason) {
                return prepError.reason;
            }
            return formatErrorMessage(prepError);
        }
    });
}
