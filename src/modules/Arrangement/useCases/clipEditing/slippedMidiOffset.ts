import { type AppAction } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';

import { planMidiSlip } from './planMidiSlip';

/** The offset a MIDI slip stores: a recorded inverse restores it verbatim; a fresh slip wraps it into the loop. */
export function slippedMidiOffset(
    payload: Extract<AppAction, { type: 'slipClipContent' }>['payload'],
    clip: Clip
): number {
    const plan = planMidiSlip(clip, payload.offset, {
        rowLiftBeats: payload.rowLiftBeats,
        loopOriginBeat: payload.loopOriginBeat,
    });
    return plan === 'refused' ? (clip.midiOffsetBeats ?? 0) : (plan.clip.midiOffsetBeats ?? 0);
}
