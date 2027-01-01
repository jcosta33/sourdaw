import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { movesLiveCapturedClipState } from './movesLiveCapturedClipState';
import { projectClipReplayPrefix } from './projectClipReplayPrefix';

function splitsClip(action: AppAction, clipId: string): boolean {
    if (action.type !== 'splitClip' && action.type !== 'restoreClipSplitState') {
        return false;
    }
    return action.payload.clipId === clipId || action.payload.rightClipId === clipId;
}

function editsClip(action: AppAction, clipId: string): boolean {
    return (
        (action.type === 'nudgeClip' || action.type === 'trimClipStart' || action.type === 'slipClipContent') &&
        action.payload.clipId === clipId
    );
}

/** A prefix the replay cannot project leaves the move unproven, so it counts as one. */
function movesLiveStateAfter(
    action: AppAction,
    priorActions: readonly AppAction[],
    context: HandlerValidationContext
): boolean {
    const state = projectClipReplayPrefix(priorActions, undefined, context);
    return !state || movesLiveCapturedClipState(action, state);
}

/**
 * Whether an action of the batch, up to and including the one at `context.actionIndex`, moves the stored
 * MIDI rows or clip-scoped lanes of `clipId` after an earlier action of the batch split it. The grouped undo of
 * the batch replays its inverses in reverse, so that edit's inverse runs before the split's restore, and the
 * replay prefix carries neither the rows nor the lanes the inverse moves back: the restore would refuse the
 * undo of a batch that committed, so such an edit is not admitted.
 */
export function movesSplitClipLiveState(clipId: string, context?: HandlerValidationContext): boolean {
    if (!context) {
        return false;
    }
    const actions = context.actions.slice(0, context.actionIndex + 1);
    return actions.some(
        (action, index) =>
            editsClip(action, clipId) &&
            actions.slice(0, index).some((prior) => splitsClip(prior, clipId)) &&
            movesLiveStateAfter(action, actions.slice(0, index), context)
    );
}
