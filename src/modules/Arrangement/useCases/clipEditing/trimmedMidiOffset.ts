import { type AppAction } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';

import { planStartTrim } from './planStartTrim';

/** The stored MIDI offset a trim of the start leaves, from the writer's own law, wrap included. */
export function trimmedMidiOffset(
    clip: Clip,
    payload: Extract<AppAction, { type: 'trimClipStart' }>['payload']
): number {
    const unchanged = clip.midiOffsetBeats ?? 0;
    if (!Number.isFinite(payload.newStartBeat)) {
        return unchanged;
    }
    const plan = planStartTrim(clip, payload.newStartBeat, {
        anchorBeat: payload.loopOriginBeat,
        audioOffsetBeats: payload.audioOffsetBeats,
        midiOffsetBeats: payload.midiOffsetBeats,
    });
    if (plan === null || plan === 'refused') {
        return unchanged;
    }
    return plan.clip.midiOffsetBeats ?? 0;
}
