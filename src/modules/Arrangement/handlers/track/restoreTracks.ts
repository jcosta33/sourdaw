import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerAfterCommit, type HandlerValidationContext } from '#/utils/handlerContract';
import { runAllAsyncEffects } from '#/utils/runEffects';

import { trackEntityIds } from '../../models/TrackUsesEntityId';
import { decodeTrackSnapshot } from '../../stores/trackStore';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { handleRestoreTrack } from '../restore/handleRestoreTrack';

import { forgetDiscardedPluginStates, overlayDiscardedPluginStates } from './discardedPluginStateCarry';

type RestoreTracksAction = Extract<AppAction, { type: 'restoreTracks' }>;
type RestoreTrackSnapshot = RestoreTracksAction['payload']['restores'][number];

function sortRestores(restores: readonly RestoreTrackSnapshot[]): RestoreTrackSnapshot[] {
    return [...restores].sort((first, second) => first.trackIndex - second.trackIndex);
}

function batchRestoreTracksFor(ordered: readonly RestoreTrackSnapshot[]): { trackId: string; trackIndex: number }[] {
    return ordered.map((restore) => ({ trackId: restore.trackId, trackIndex: restore.trackIndex }));
}

function restoreSnapshotsCollide(ordered: readonly RestoreTrackSnapshot[]): boolean {
    const seen = new Set<string>();
    for (const restore of ordered) {
        const decoded = decodeTrackSnapshot(restore.trackSnapshot);
        if (decoded === null) {
            return true;
        }
        for (const id of trackEntityIds(decoded)) {
            if (seen.has(id)) {
                return true;
            }
            seen.add(id);
        }
    }
    return false;
}

function validateRestoreTracks(action: RestoreTracksAction, context: HandlerValidationContext): boolean {
    const restores = action.payload.restores;
    if (restores.length === 0) {
        return true;
    }
    const ordered = sortRestores(restores);
    const batchRestoreTracks = batchRestoreTracksFor(ordered);
    for (const restore of ordered) {
        const subAction: Extract<AppAction, { type: 'restoreTrack' }> = {
            type: 'restoreTrack',
            payload: { ...restore, batchRestoreTracks },
        };
        if (handleRestoreTrack.validate?.(subAction, context) !== true) {
            return false;
        }
    }
    return !restoreSnapshotsCollide(ordered);
}

function executeRestoreMembers(
    ordered: readonly RestoreTrackSnapshot[],
    batchRestoreTracks: ReturnType<typeof batchRestoreTracksFor>
): { afterCommits: HandlerAfterCommit[]; afterAmbiguousCommits: HandlerAfterCommit[] } | null {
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
            return null;
        }
        if (result.status !== 'written') {
            return null;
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
    return { afterCommits, afterAmbiguousCommits };
}

/**
 * Inverse-action handler for `removeAllTracks`. Replays one `restoreTrack` snapshot
 * per removed track through the same restore logic `restoreTrack` itself uses, so the
 * whole arrangement returns as a single undo unit.
 *
 * `undoable: false` — invoked only by undo machinery; must not create new undo entries.
 */
export const handleRestoreTracks = createHandler<'restoreTracks'>({
    // A redo of a created track: the discard that undid it recorded the plugin state a
    // save captured after the snapshot was taken.
    materializeCommandArguments: (action, context) => {
        if (context?.undoEntryId !== undefined) {
            overlayDiscardedPluginStates(context.undoEntryId, action.payload.restores);
        }
    },
    validate: (action, context) => validateRestoreTracks(action, context),
    execute: (action, context) => {
        const { restores } = action.payload;
        if (restores.length === 0) {
            return { status: 'no-write' };
        }
        const validationContext = context ?? { actions: [action], actionIndex: 0 };
        if (!validateRestoreTracks(action, validationContext)) {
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

        const members = executeRestoreMembers(ordered, batchRestoreTracks);
        if (members === null) {
            return { status: 'conflict' };
        }
        const { afterCommits, afterAmbiguousCommits } = members;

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
