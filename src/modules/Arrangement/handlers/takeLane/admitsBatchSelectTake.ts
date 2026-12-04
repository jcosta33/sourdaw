import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { payloadMentions } from '#/utils/payloadMentions';

import { projectsTakeLaneState } from '../../models/ProjectsTakeLaneStateByActionType';

type SelectTakeAction = Extract<AppAction, { type: 'selectTake' }>;

/** Actions that rewrite lanes without naming a track: a project swap, replayed history and whole-project track removal. */
const LANE_WIDE_ACTION_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'newProject',
    'loadPreset',
    'restoreProjectVersion',
    'repairProjectData',
    'importDawProject',
    'removeAllTracks',
    'restoreTracks',
    'undo',
    'redo',
    'playMacro',
]);

/** Actions that rewrite the take lane of the one track they name without being projected as a take-lane change. */
const TRACK_LANE_ACTION_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'switchTrackAlternative',
    'deleteTrackAlternative',
    'restoreTrackAlternativeState',
    'createCompGroup',
    'discardCreatedCompGroup',
    'commitRecording',
    'discardRecording',
    'restoreRecording',
]);

/** Whether `other` changes the lane the selection writes, other than by selecting a take of it. */
function isUnprojectedNeighbour(action: SelectTakeAction, other: AppAction): boolean {
    if (other.type === 'selectTake') {
        return false;
    }
    if (LANE_WIDE_ACTION_TYPES.has(other.type)) {
        return true;
    }
    const rewritesLane = projectsTakeLaneState(other.type) || TRACK_LANE_ACTION_TYPES.has(other.type);
    return rewritesLane && payloadMentions(other.payload, action.payload.trackId);
}

/**
 * The one rule admitting a take selection into a batch of more than one action. A single action is admitted as it
 * always was. Otherwise the selection is admitted only when no other action of the batch rewrites the same
 * track's take lane (its takes, its comp regions, or the lane itself), because the selection leg guards the lane
 * and the selected take but its restore writes every take's selected flag of a lane the plan would not know.
 * Selections of the same lane chain through the plan, and anything touching another track's lane is independent.
 */
export function admitsBatchSelectTake(action: SelectTakeAction, context?: HandlerValidationContext): boolean {
    if (!context || context.actions.length < 2) {
        return true;
    }
    return context.actions.every(
        (other, index) =>
            index === context.actionIndex ||
            isSnapshottedTrackRemoval(action, other, index, context.actionIndex) ||
            !isUnprojectedNeighbour(action, other)
    );
}

/**
 * The two halves of removing the selected track around a selection. A `removeTrack` after the selection captures the
 * whole lane, selected flags included, in its restore snapshot. Undoing in reverse order replays that snapshot's
 * `restoreTrack` before the selection's inverse, which the plan reads through the restored lane. A removal before
 * the selection is not exempt (the selection then finds no lane), nor is a restore after it.
 */
function isSnapshottedTrackRemoval(
    action: SelectTakeAction,
    other: AppAction,
    index: number,
    actionIndex: number
): boolean {
    if (index > actionIndex) {
        return other.type === 'removeTrack' && other.payload.trackId === action.payload.trackId;
    }
    return other.type === 'restoreTrack' && other.payload.trackId === action.payload.trackId;
}
