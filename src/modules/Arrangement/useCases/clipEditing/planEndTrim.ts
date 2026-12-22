import { type Clip } from '../../models/Track';
import { type ClipLoopLengthWrite, writeClipLoopLength } from '../clipLoop/writeClipLoopLength';

/**
 * The clip a trim of the end leaves, as a pure law over the clip as it stands. Null when the
 * request is not finite or not past the clip's start, so nothing is written. A looped clip with
 * no stored loop length takes the one it played, so the new end repeats it (#8996).
 */
export function planEndTrim(
    clip: Clip,
    newEndBeat: number,
    loopLengthWrite: ClipLoopLengthWrite = 'played'
): Clip | null {
    if (!Number.isFinite(newEndBeat) || newEndBeat <= clip.startBeat) {
        return null;
    }
    const trimmed = { ...clip, endBeat: newEndBeat };
    if (loopLengthWrite === 'played' && clip.loopEnabled !== true) {
        return trimmed;
    }
    return writeClipLoopLength(clip, trimmed, loopLengthWrite);
}
