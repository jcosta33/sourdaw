import { type AppAction } from '#/utils/handlerContract';

import { type Clip } from '../../stores/trackStore';

import { type ShiftedOwnerState } from './ShiftedOwnerState';
import { slipWrapRowLiftBeats } from './slipWrapRowLiftBeats';
import { startTrimShiftsStoredRows } from './startTrimShiftsStoredRows';

type StartTrimAction = Extract<AppAction, { type: 'trimClipStart' }>;
type SlipAction = Extract<AppAction, { type: 'slipClipContent' }>;

function readTrackClip(state: ShiftedOwnerState, clipId: string): Clip | undefined {
    return state.tracks?.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
}

function startTrimMovesRows(action: StartTrimAction, state: ShiftedOwnerState): boolean {
    const clip = readTrackClip(state, action.payload.clipId);
    if (!clip) {
        return false;
    }
    return startTrimShiftsStoredRows(action, clip);
}

/** A recorded inverse states its row shift; a fresh slip lifts the rows when its wrap raises the phase. */
function slipMovesRows(action: SlipAction, state: ShiftedOwnerState): boolean {
    const clip = readTrackClip(state, action.payload.clipId);
    if (!clip || action.payload.clipType !== 'midi' || clip.type !== 'midi') {
        return false;
    }
    const lift =
        action.payload.rowLiftBeats ??
        slipWrapRowLiftBeats({
            loopEnabled: clip.loopEnabled ?? false,
            clipDurationBeats: clip.endBeat - clip.startBeat,
            configuredLoopLengthBeats: clip.loopLength,
            offsetBeats: action.payload.offset,
        });
    return lift !== 0;
}

function ownsClipScopedLane(state: ShiftedOwnerState, clipId: string): boolean {
    return state.lanes.some((lane) => lane.clipId === clipId);
}

/**
 * Whether the action moves state of a clip that a later planned action reads live rather than from the
 * replay prefix: the clip's stored MIDI rows (a looped start trim past one loop length, a slip whose wrap
 * raises the phase) or its clip-scoped automation lanes (a nudge, which shifts every lane the clip owns).
 * The prefix carries neither, so a plan made after such an edit would capture state the edit has not written.
 */
export function movesLiveCapturedClipState(action: AppAction, state: ShiftedOwnerState): boolean {
    if (action.type === 'trimClipStart') {
        return startTrimMovesRows(action, state);
    }
    if (action.type === 'slipClipContent') {
        return slipMovesRows(action, state);
    }
    if (action.type === 'nudgeClip') {
        return ownsClipScopedLane(state, action.payload.clipId);
    }
    return false;
}
