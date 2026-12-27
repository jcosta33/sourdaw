import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerAfterCommit, type HandlerValidationContext } from '#/utils/handlerContract';
import { runAllAsyncEffects } from '#/utils/runEffects';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { hasProjectEntityIdCollision } from '../projectEntityIdCollision';
import { handleRestoreTrack } from '../restore/handleRestoreTrack';
import { isRestoreTracksSessionPayload } from '../restore/isRestoreTrackSessionPayload';

import { forgetDiscardedPluginStates, overlayDiscardedPluginStates } from './discardedPluginStateCarry';

type RestoreTracksAction = Extract<AppAction, { type: 'restoreTracks' }>;
type RestoreTrackSnapshot = RestoreTracksAction['payload']['restores'][number];

function sortRestores(restores: readonly RestoreTrackSnapshot[]): RestoreTrackSnapshot[] {
    return [...restores].sort((first, second) => first.trackIndex - second.trackIndex);
}

function batchRestoreTracksFor(ordered: readonly RestoreTrackSnapshot[]): { trackId: string; trackIndex: number }[] {
    return ordered.map((restore) => ({ trackId: restore.trackId, trackIndex: restore.trackIndex }));
}

function validateRestoreTracks(action: RestoreTracksAction, context: HandlerValidationContext): boolean {
    const { restores } = action.payload;
    if (restores.length === 0) {
        return true;
    }
    const state = getTrackStoreState();
    if (!state || new Set(restores.map((restore) => restore.trackId)).size !== restores.length) {
        return false;
    }
    const ordered = sortRestores(restores);
    if (ordered.some((restore) => hasProjectEntityIdCollision(restore.trackId, context))) {
        return false;
    }
    if (!handleRestoreTrack.validate) {
        return true;
    }
    const batchRestoreTracks = batchRestoreTracksFor(ordered);
    const prefix = context.actions.slice(0, context.actionIndex);
    const orderedActions: Extract<AppAction, { type: 'restoreTrack' }>[] = ordered.map((restore) => ({
        type: 'restoreTrack',
        payload: { ...restore, batchRestoreTracks },
    }));
    for (const [index, currentRestore] of orderedActions.entries()) {
        const priorRestores = orderedActions.slice(0, index);
        const valid = handleRestoreTrack.validate(currentRestore, {
            ...context,
            actions: [...prefix, ...priorRestores, currentRestore],
            actionIndex: context.actionIndex + index,
        });
        if (!valid) {
            return false;
        }
    }
    return true;
}

function canRestoreTracksInContext(action: RestoreTracksAction, context?: HandlerValidationContext): boolean {
    return validateRestoreTracks(action, context ?? { actions: [action], actionIndex: 0 });
}

/**
 * Inverse-action handler for `removeAllTracks`. Replays one `restoreTrack` snapshot
 * per removed track through the same restore logic `restoreTrack` itself uses, so the
 * whole arrangement returns as a single undo unit.
 *
 * `undoable: false` — invoked only by undo machinery; must not create new undo entries.
 */
export const handleRestoreTracks = createHandler<'restoreTracks'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validateSessionActionArguments: isRestoreTracksSessionPayload,
    validate: validateRestoreTracks,
    // A redo of a created track: the discard that undid it recorded the plugin state a
    // save captured after the snapshot was taken.
    materializeCommandArguments: (action, context) => {
        if (context?.undoEntryId !== undefined) {
            overlayDiscardedPluginStates(context.undoEntryId, action.payload.restores);
        }
    },
    execute: (action, context) => {
        const { restores } = action.payload;
        if (restores.length === 0) {
            return { status: 'no-write' };
        }
        if (!canRestoreTracksInContext(action, context)) {
            return { status: 'conflict' };
        }

        // Restore ascending by the index each track held: a parent folder must exist
        // before a child references it, and each track lands back at its own slot.
        // Sort defensively rather than trusting the payload's order.
        const ordered = sortRestores(restores);

        const state = getTrackStoreState();
        if (!state) {
            return { status: 'conflict' };
        }
        // State diverged if any restored track already exists — re-adding it would
        // duplicate it. Check the whole batch up front so a mid-batch conflict never
        // leaves a partial write behind.
        const alreadyPresent = ordered.some((restore) => state.tracks.some((track) => track.id === restore.trackId));
        if (alreadyPresent) {
            return { status: 'conflict' };
        }

        // Every sibling in the batch, so `restoreTrack` skips the current-state check
        // on routing patches that target another track being restored in this same
        // batch — that track does not exist yet either.
        const batchRestoreTracks = batchRestoreTracksFor(ordered);

        const afterCommits: HandlerAfterCommit[] = [];
        const afterAmbiguousCommits: HandlerAfterCommit[] = [];
        for (const restore of ordered) {
            const result = handleRestoreTrack.execute({
                type: 'restoreTrack',
                payload: { ...restore, batchRestoreTracks },
            });
            // `restoreTrack` writes synchronously today. Awaiting here instead would put
            // an `await` between two CRDT writes, dropping the later ones out of this
            // action's Automerge transaction — so a thenable is refused loudly rather
            // than silently splitting the batch across transactions.
            if (!result || result instanceof Promise) {
                return { status: 'conflict' };
            }
            if (result.status !== 'written') {
                return { status: 'conflict' };
            }
            // Collected independently: a restore carrying only one of the two effects
            // would have both dropped by a combined check.
            if (result.afterCommit) {
                afterCommits.push(result.afterCommit);
            }
            if (result.afterAmbiguousCommit) {
                afterAmbiguousCommits.push(result.afterAmbiguousCommit);
            }
        }

        const undoEntryId = context?.undoEntryId;
        return {
            status: 'written',
            afterCommit: () => {
                if (undoEntryId !== undefined) {
                    forgetDiscardedPluginStates(undoEntryId);
                }
                return runAllAsyncEffects(afterCommits);
            },
            afterAmbiguousCommit: () => runAllAsyncEffects(afterAmbiguousCommits),
        };
    },
    describe: () => ({ label: 'Restore all tracks', inverseAction: null }),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: false,
});
