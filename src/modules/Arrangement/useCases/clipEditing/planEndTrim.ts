import { type Clip } from '../../models/Track';

/**
 * The clip a trim of the end leaves, as a pure law over the clip as it stands. Null when the
 * request is not finite or not past the clip's start, so nothing is written.
 */
export function planEndTrim(clip: Clip, newEndBeat: number): Clip | null {
    if (!Number.isFinite(newEndBeat) || newEndBeat <= clip.startBeat) {
        return null;
    }
    const next: Clip = { ...clip, endBeat: newEndBeat };
    if (newEndBeat !== clip.endBeat && Object.hasOwn(next, 'skipMicroFadeOut')) {
        delete next.skipMicroFadeOut;
    }
    return next;
}
