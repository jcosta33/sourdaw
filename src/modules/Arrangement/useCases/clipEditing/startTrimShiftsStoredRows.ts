import { type AppAction } from '#/utils/handlerContract';

import { type Clip } from '../../stores/trackStore';

import { planStartTrim } from './planStartTrim';

/**
 * Whether the start trim shifts the stored rows of the MIDI clip it names (a looped trim past one loop
 * length). The projection carries the clip a trim leaves, never those rows, so a later split of the clip
 * would capture rows the trim has not written.
 */
export function startTrimShiftsStoredRows(action: Extract<AppAction, { type: 'trimClipStart' }>, clip: Clip): boolean {
    if (clip.type !== 'midi') {
        return false;
    }
    const plan = planStartTrim(clip, action.payload.newStartBeat, {
        anchorBeat: action.payload.loopOriginBeat,
        audioOffsetBeats: action.payload.audioOffsetBeats,
        midiOffsetBeats: action.payload.midiOffsetBeats,
    });
    if (plan === null || plan === 'refused') {
        return false;
    }
    return plan.rowShiftBeats !== null && plan.rowShiftBeats !== 0;
}
