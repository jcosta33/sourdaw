import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';
import { movesSplitClipLiveState } from '../../useCases/clipEditing/movesSplitClipLiveState';

import { projectsClip, readPlannedClip, touchesClip } from './readPlannedClip';

type ClipEditType =
    | 'renameClip'
    | 'muteClip'
    | 'lockClip'
    | 'setClipColor'
    | 'setClipFollowAction'
    | 'setClipFade'
    | 'nudgeClip'
    | 'trimClipStart'
    | 'trimClipEnd'
    | 'slipClipContent';

export type ClipEditAction = Extract<AppAction, { type: ClipEditType }>;

const CLIP_EDIT_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'renameClip',
    'muteClip',
    'lockClip',
    'setClipColor',
    'setClipFollowAction',
    'setClipFade',
    'nudgeClip',
    'trimClipStart',
    'trimClipEnd',
    'slipClipContent',
]);

/** The only other actions a fresh edit may share its batch with on the same clip: a split, or an edit the plan projects. */
function isAdmittedNeighbour(action: AppAction, clip: Clip): boolean {
    if (action.type === 'splitClip') {
        return true;
    }
    return CLIP_EDIT_TYPES.has(action.type) && projectsClip(action, clip);
}

function hasOnlyAdmittedNeighbours(clip: Clip, context: HandlerValidationContext): boolean {
    return context.actions.every(
        (action, index) =>
            index === context.actionIndex || !touchesClip(action, clip) || isAdmittedNeighbour(action, clip)
    );
}

/**
 * The one rule admitting a clip edit into a batch of more than one action, which every clip edit handler's
 * validation applies. A single action is admitted as it always was. Otherwise the edit is admitted only when:
 *
 * - the plan knows the clip as the batch's earlier actions leave it, so the inverse it records is read from that
 *   state (a clip an earlier action mints is not in the store, so the plan never knows it);
 * - the plan projects the edit itself, so its inverse is a guarded edit rather than a captured audio state whose
 *   restore must replay alone (an audio start trim or audio slip is admitted only in a batch of its own);
 * - for a fresh edit, every other action of the batch that may change the clip is a split or an edit the plan
 *   projects, so both the grouped undo (the later actions' inverses first) and the grouped redo (the earlier
 *   actions' redos first) replay against a state the plan knows;
 * - for a fresh edit, it does not move the clip's stored rows or clip-scoped lanes after a split of the clip, which
 *   the split's restore could not vouch for.
 *
 * A recorded inverse or redo replayed by grouped undo or redo (`context.replaysRecordedHistory`, which only those
 * executors set) that carries the expectation its handler guards (`guarded`) replays only the batch a fresh edit
 * was admitted in, or a group of entries recorded one action at a time, so its own guard decides it against the
 * state the plan knows, and the neighbour and split conditions, which describe the fresh batch, do not apply to it.
 * A fresh batch never earns that exemption from its payload: an expectation a fresh command carries is checked by
 * its guard and the edit still meets every fresh condition.
 */
export function admitsBatchClipEdit(
    action: ClipEditAction,
    guarded: boolean,
    context?: HandlerValidationContext
): boolean {
    if (!context || context.actions.length < 2) {
        return true;
    }
    const clip = readPlannedClip(action.payload.clipId, context);
    if (!clip || !projectsClip(action, clip)) {
        return false;
    }
    if (guarded && context.replaysRecordedHistory) {
        return true;
    }
    return hasOnlyAdmittedNeighbours(clip, context) && !movesSplitClipLiveState(clip.id, context);
}
