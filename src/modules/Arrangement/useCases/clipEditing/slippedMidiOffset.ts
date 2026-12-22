import { type AppAction } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';

import { resolveSlipOffsetWrap } from './resolveSlipOffsetWrap';

/** The offset a MIDI slip stores: a recorded inverse restores it verbatim; a fresh slip wraps it into the loop. */
export function slippedMidiOffset(
    payload: Extract<AppAction, { type: 'slipClipContent' }>['payload'],
    clip: Clip
): number {
    if (payload.rowLiftBeats !== undefined) {
        return payload.offset;
    }
    return resolveSlipOffsetWrap(clip, payload.offset).midiOffsetBeats;
}
