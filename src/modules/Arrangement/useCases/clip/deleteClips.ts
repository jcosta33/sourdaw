import { logger } from '#/infra/logger/appLogger';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getTrackStoreState } from '../getTrackStoreState';

function existingClipIds(clipIds: readonly string[]): string[] {
    const existing = new Set(getTrackStoreState()?.tracks.flatMap((track) => track.clips.map((clip) => clip.id)));
    return clipIds.filter((clipId) => existing.has(clipId));
}

/**
 * Deletes the clips a person chose as one undo step (#3622), in the order given.
 *
 * Every `removeClip` rides one batch, so the gesture deletes all of its clips or none: a refusal leaves
 * every clip in place and tells the user why, and one undo restores them all. Separate dispatches would
 * each meet the project write the previous one left pending and be refused one by one. Resolves `true`
 * once the deletion committed; a handler failure is a defect and rejects.
 */
export async function deleteClips(clipIds: readonly string[]): Promise<boolean> {
    const ids = existingClipIds(clipIds);
    if (ids.length === 0) {
        return false;
    }
    const label = `Delete ${ids.length} clip${ids.length === 1 ? '' : 's'}`;
    const actions: AppAction[] = ids.map((clipId) => ({ type: 'removeClip', payload: { clipId } }));
    const result = await executeAppActionBatch(actions, {
        groupId: `delete-clips-${crypto.randomUUID()}`,
        groupLabel: label,
        source: 'manual',
    });
    if (result.status === 'rejected' || result.status === 'conflicted') {
        notifyUser(`${label} was refused: ${result.reason}`, 'warning');
        return false;
    }
    if (result.status === 'failed' || result.status === 'cancelled') {
        throw new Error(`${label} failed: ${result.reason}`);
    }
    if (result.status === 'ambiguous') {
        logger.error(new Error(`${label} has an uncertain committed outcome: ${result.reason}`));
        notifyUser(`${label} may have committed: ${result.reason}`, 'warning');
        return false;
    }
    if (result.status === 'committed-with-warning') {
        notifyUser(`${label} committed with a project warning: ${result.warning}`, 'warning');
    }
    return result.status !== 'no-op';
}
