import { midiFragmentWindowEntry, shiftLoopOriginEntry } from '#/utils/clipLoopOrigin';

import { type Clip } from '../../models/Track';
import { cutEdgeFadeEntry, stripCutEdgeMicroFades } from '../clipEditing/cutEdgeFadeEntry';

/**
 * The content fields of a Delete Time right fragment, which plays the source
 * from the span end with its head on the span start. A MIDI fragment takes the
 * MIDI fragment law (`midiFragmentWindowEntry`); the audio offset stays in
 * source coordinates advanced by the consumed span while the head rides the
 * compressing relocation by −duration, so the audio anchor rides that
 * relocation — composed, the consumed advance cancels the offset advance, the
 * region `audioOffsetBeats - (startBeat - loopOriginBeat)` stays the source's
 * own, and the entry lands at the cut phase. Unanchored sources keep the key
 * absent — the inverse plan's snapshot is compared structurally against the
 * normalized live state (#5198). The fragment's start is a cut edge, so the
 * entry also drops its fade-in.
 */
export function deletedRightContentEntry(clip: Clip, operation: { startBeat: number; endBeat: number }) {
    const fades = cutEdgeFadeEntry({ start: true, end: false });
    if (clip.type === 'midi') {
        return { ...fades, ...midiFragmentWindowEntry(clip, operation.endBeat, operation.startBeat) };
    }
    return { ...fades, midiOffsetBeats: 0, ...shiftLoopOriginEntry(clip, operation.startBeat - operation.endBeat) };
}

/** Expected right-side clip left after deleting `range` of length `duration` ahead of it. */
export function deletedRightSurvivorClip(
    clip: Clip,
    id: string,
    range: { startBeat: number; endBeat: number },
    duration: number
): Clip {
    return stripCutEdgeMicroFades(
        {
            ...clip,
            id,
            startBeat: range.startBeat,
            endBeat: clip.endBeat - duration,
            audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (range.endBeat - clip.startBeat),
            ...deletedRightContentEntry(clip, range),
        },
        { start: true, end: false }
    );
}
