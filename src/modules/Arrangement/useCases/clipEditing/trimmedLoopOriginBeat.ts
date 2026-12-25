import { type AppAction } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';

import { clipHasNotesBeforeOffset } from './clipHasNotesBeforeOffset';
import { planStartTrim } from './planStartTrim';

/** The loop anchor a trim of the start leaves (`null`: none), from the writer's own law, restore leg included. */
export function trimmedLoopOriginBeat(
    clip: Clip,
    payload: Extract<AppAction, { type: 'trimClipStart' }>['payload']
): number | null {
    const unchanged = clip.loopOriginBeat ?? null;
    if (!Number.isFinite(payload.newStartBeat)) {
        return unchanged;
    }
    const anchor = payload.appliedLoopOriginBeat === undefined ? payload.loopOriginBeat : payload.appliedLoopOriginBeat;
    const plan = planStartTrim(clip, payload.newStartBeat, {
        anchorBeat: anchor,
        audioOffsetBeats: payload.audioOffsetBeats,
        midiOffsetBeats: payload.midiOffsetBeats,
        hasNotesBeforeOffset: clipHasNotesBeforeOffset(clip, Math.max(0, payload.newStartBeat)),
    });
    if (plan === null || plan === 'refused') {
        return unchanged;
    }
    return plan.clip.loopOriginBeat ?? null;
}
