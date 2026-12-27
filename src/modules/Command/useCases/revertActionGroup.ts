import { AppActionConflictError } from '../errors/AppActionExecutionError';
import { isActionEntry, type UndoEntry } from '../models/UndoEntry';
import { getUndoEditEpoch, getUndoHistoryEpoch } from '../stores/undoHistoryEpoch';
import { undoStore } from '../stores/undoStore';

import { commitRevertedEntries } from './commitRevertedEntries';
import { executeAppAction, type ExecuteAppActionOptions } from './executeAppAction';
import { getLegacyInverseReplayFailure } from './getLegacyInverseReplayFailure';
import { isAppActionCommittedError } from './isAppActionCommittedError';
import { normalizeLegacyLoopAnchorInverse } from './normalizeLegacyLoopAnchorInverse';
import { runCallbackTransition } from './runCallbackTransition';
import { runUndoRedoExclusive } from './undoRedo';
import { runPreparedUndoReplay } from './undoReplayPreparationPort';
import { UNDO_CONFLICT } from './undoResult';

/**
 * Undo a single undo entry, returning whether anything was actually undone. An
 * action entry with no `inverseAction` cannot be undone — see `undoRedo`'s
 * `executeUndo` for why a non-undoable entry must not be consumed.
 *
 * The inverse is an internal replay driven by the undo engine, so it must not
 * commit its own undo entry or appear in an active macro recording. It goes
 * through the same legacy-anchor normalization seam the `undo` paths use
 * (#5198): a keyless legacy trim/loop/slip inverse in a persisted group must
 * restore anchorless — a slip's captured offset verbatim, rows unmoved — not
 * replay the fresh-action mint or wrap laws.
 */
async function replayEntryInverse(entry: UndoEntry, authorizeFirstHandler?: () => string | null): Promise<boolean> {
    if (entry.kind === 'callback') {
        if (!runCallbackTransition(entry.undo, UNDO_CONFLICT, { entry })) {
            throw new AppActionConflictError('callbackUndo', 'Project state has changed');
        }
        return true;
    }
    if (entry.inverseAction) {
        const options: ExecuteAppActionOptions = {
            undoEntryId: entry.id,
            skipUndo: true,
            skipMacroRecording: true,
            replaysRecordedAction: true,
        };
        if (authorizeFirstHandler) {
            options.authorizeFirstHandler = authorizeFirstHandler;
        }
        await executeAppAction(normalizeLegacyLoopAnchorInverse(entry.inverseAction), options);
        return true;
    }
    return false;
}

/**
 * Revert every undo entry tagged with `groupId`, owning the undo-store write
 * inside the Command module. Used by AiRuntime to revert an AI action group
 * without reconstructing the past/future split — and the undo-tree position —
 * by hand. The entries are undone newest-first, removed from `past`, and pushed
 * onto `future` so a redo re-applies them in order.
 */
async function revertActionGroupImpl(groupId: string): Promise<void> {
    const state = undoStore.value;
    if (!state) {
        return;
    }
    const startEpoch = getUndoHistoryEpoch();
    const startEditEpoch = getUndoEditEpoch();

    const groupEntries = state.past.filter((entry) => entry.groupId === groupId);
    if (groupEntries.length === 0) {
        return;
    }

    const hasLegacyTrim = groupEntries.some(
        (entry) =>
            isActionEntry(entry) &&
            entry.inverseAction?.type === 'trimClipStart' &&
            entry.inverseAction.payload.midiOffsetBeats === undefined
    );
    if (hasLegacyTrim && groupEntries.some((entry) => !isActionEntry(entry))) {
        throw new AppActionConflictError('trimClipStart', 'A callback prefix cannot prove the legacy trim coordinates');
    }

    const { revertedEntries, failure } = await runPreparedUndoReplay(
        { entries: groupEntries },
        async () => {
            const revertedEntries: UndoEntry[] = [];
            let failure: unknown;
            for (let index = groupEntries.length - 1; index >= 0; index--) {
                if (getUndoHistoryEpoch() !== startEpoch) {
                    break;
                }
                const entry = groupEntries[index]!;
                try {
                    const remainingInverses = groupEntries
                        .slice(0, index + 1)
                        .reverse()
                        .flatMap((candidate) =>
                            isActionEntry(candidate) && candidate.inverseAction ? [candidate.inverseAction] : []
                        );
                    let authorizeReplay: (() => string | null) | undefined;
                    if (hasLegacyTrim) {
                        authorizeReplay = () => getLegacyInverseReplayFailure(remainingInverses, 'revertActionGroup');
                    }
                    if (await replayEntryInverse(entry, authorizeReplay)) {
                        revertedEntries.unshift(entry);
                    }
                    if (getUndoHistoryEpoch() !== startEpoch) {
                        break;
                    }
                } catch (error) {
                    if (isAppActionCommittedError(error)) {
                        revertedEntries.unshift(entry);
                    }
                    failure = error;
                    break;
                }
            }
            return { revertedEntries, failure };
        },
        { startEpoch, onStale: () => ({ revertedEntries: [], failure: undefined }) }
    );

    if (getUndoHistoryEpoch() !== startEpoch) {
        if (isAppActionCommittedError(failure)) {
            throw failure;
        }
        return;
    }

    commitRevertedEntries(revertedEntries, { startEpoch, startEditEpoch, initialPast: state.past });
    if (failure !== undefined) {
        throw failure instanceof Error ? failure : new Error('Action group revert failed', { cause: failure });
    }
}

export function revertActionGroup(groupId: string): Promise<void> {
    return runUndoRedoExclusive(() => revertActionGroupImpl(groupId));
}
