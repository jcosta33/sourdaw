import { resolveLoopedOffsetBeats } from '#/utils/clipLoopOrigin';
import { type AppAction } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';

/** The offset a MIDI slip stores: a recorded inverse restores it verbatim; a fresh slip wraps it into the loop. */
export function slippedMidiOffset(
    payload: Extract<AppAction, { type: 'slipClipContent' }>['payload'],
    clip: Clip
): number {
    if (payload.rowLiftBeats !== undefined) {
        return payload.offset;
    }
    return resolveLoopedOffsetBeats({
        offsetBeats: payload.offset,
        loopEnabled: clip.loopEnabled ?? false,
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
    });
}
