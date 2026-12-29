import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { captureDurableDocumentWitness, captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { captureClipReplayPublication } from '../clip/captureClipReplayPublication';

type RestoreInverseAction = Extract<AppAction, { type: 'restoreTrack' | 'restoreTracks' }>;
type PendingRedoInverseCapture = {
    readonly inverseAction: RestoreInverseAction;
    readonly recordedRedo: NonNullable<HandlerValidationContext['recordedRedo']>;
};

// Batch descriptions precede every write. Keep the inverse this redo described
// from the live rows, then replace the history entry's first-run snapshot once
// the removal commits, so the next undo restores what this redo removed.
const pendingRedoInverseCaptures = new WeakMap<AppAction, PendingRedoInverseCapture>();

export function rememberRedoInverse(
    action: AppAction,
    inverseAction: RestoreInverseAction,
    recordedRedo: HandlerValidationContext['recordedRedo']
): void {
    if (recordedRedo !== undefined && recordedRedo.isCurrent()) {
        pendingRedoInverseCaptures.set(action, { inverseAction, recordedRedo });
    }
}

/**
 * A redo describes a fresh snapshot from the rows it removes. Stage that snapshot
 * before the removal writes, so the Command commit boundary replaces the entry's
 * first-run snapshot only once the redo's own publication is proved.
 */
export function stageRedoInverseCapture(action: AppAction, context: HandlerValidationContext | undefined): void {
    const pendingRedo = pendingRedoInverseCaptures.get(action);
    pendingRedoInverseCaptures.delete(action);
    if (pendingRedo?.recordedRedo.isCurrent() && context?.replaysRecordedHistory === true) {
        commitRedoInverseCapture({
            phase: 'stage',
            action,
            inverseAction: pendingRedo.inverseAction,
            publicationAuthority: {
                captureIdentity: captureProjectIdentity,
                captureWitness: captureDurableDocumentWitness,
                captureOwnedPublication: captureClipReplayPublication,
            },
        });
    }
}
