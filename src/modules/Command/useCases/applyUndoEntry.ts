import { type AppAction } from '#/utils/handlerContract';

import {
    AppActionBlockedError,
    AppActionCommittedError,
    AppActionConflictError,
} from '../errors/AppActionExecutionError';
import { isActionEntry, type UndoEntry } from '../models/UndoEntry';

import { type UndoOutcome } from './executeActionGroupUndo';
import { type executeAppAction, type ExecuteAppActionOptions } from './executeAppAction';
import { getLegacyInverseReplayFailure } from './getLegacyInverseReplayFailure';
import { normalizeLegacyLoopAnchorInverse } from './normalizeLegacyLoopAnchorInverse';
import { runCallbackTransition } from './runCallbackTransition';
import { UNDO_CONFLICT } from './undoResult';

export type ExecuteUndoInput = {
    entry: UndoEntry;
    runExecuteAppAction: typeof executeAppAction;
    authorizeFirstHandler?: (() => string | null) | undefined;
};

/**
 * Performs the undo side-effect for one entry and reports what happened.
 * Action entries without an `inverseAction` are inert: undoing them is a no-op,
 * so the caller drops them instead of leaving them to wedge the stack above
 * older undoable entries. Dropped inert entries never reach `future` — nothing
 * was undone, so redo must not re-apply their action.
 */
export type AppliedUndoOutcome =
    Exclude<UndoOutcome, { status: 'undone' }> | { readonly status: 'undone'; readonly applied: boolean };

function isLegacyTrimInverse(action: AppAction): boolean {
    return action.type === 'trimClipStart' && action.payload.midiOffsetBeats === undefined;
}

export function isLegacyTrimEntry(entry: UndoEntry): boolean {
    return isActionEntry(entry) && entry.inverseAction !== null && isLegacyTrimInverse(entry.inverseAction);
}

function remainingInverseActions(entries: readonly UndoEntry[], throughIndex: number): AppAction[] {
    const actions: AppAction[] = [];
    for (const candidate of entries.slice(0, throughIndex + 1).reverse()) {
        if (isActionEntry(candidate) && candidate.inverseAction !== null) {
            actions.push(normalizeLegacyLoopAnchorInverse(candidate.inverseAction));
        }
    }
    return actions;
}

export function legacyTrimAuthorizer(entries: readonly UndoEntry[], index: number, oldest: number) {
    const entry = entries[index];
    if (oldest === -1 || index < oldest || !entry || !isActionEntry(entry) || entry.inverseAction === null) {
        return undefined;
    }
    return () => getLegacyInverseReplayFailure(remainingInverseActions(entries, index), 'undo');
}

export async function applyUndo({
    entry,
    runExecuteAppAction,
    authorizeFirstHandler,
}: ExecuteUndoInput): Promise<AppliedUndoOutcome> {
    if (entry.kind === 'callback') {
        if (!runCallbackTransition(entry.undo, UNDO_CONFLICT, { entry })) {
            return { status: 'conflict' };
        }
        return { status: 'undone', applied: true };
    }
    if (!entry.inverseAction) {
        return { status: 'inert' };
    }

    let applied = false;
    try {
        const inverseAction = normalizeLegacyLoopAnchorInverse(entry.inverseAction);
        const options: ExecuteAppActionOptions = {
            undoEntryId: entry.id,
            skipUndo: true,
            skipMacroRecording: true,
            replaysRecordedAction: true,
            onCommitted: () => {
                applied = true;
            },
        };
        if (authorizeFirstHandler) {
            options.authorizeFirstHandler = authorizeFirstHandler;
        }
        await runExecuteAppAction(inverseAction, options);
        return { status: 'undone', applied };
    } catch (error) {
        if (error instanceof AppActionBlockedError) {
            return { status: 'conflict', blocked: true };
        }
        if (error instanceof AppActionConflictError) {
            return { status: 'conflict' };
        }
        if (error instanceof AppActionCommittedError) {
            return { status: 'committed', error };
        }
        throw error;
    }
}
