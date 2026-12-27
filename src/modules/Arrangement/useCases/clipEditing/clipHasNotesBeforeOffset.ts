import { getNotesForClip } from '#/modules/MIDI/useCases';
import { positiveLoopModulo } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type Clip } from '../../models/Track';

/**
 * Whether an unanchored looped MIDI clip with a positive content offset holds
 * any note in the pre-offset phase `[offset - phase, offset)`. Only then does
 * start-trimming need to mint `startBeat - phase` instead of `startBeat` to
 * keep those notes inside the loop window (#9136).
 */
export function clipHasNotesBeforeOffset(clip: Clip, newStartBeat: number): boolean | undefined {
    const midiOffsetBeats = clip.midiOffsetBeats ?? 0;
    if (
        clip.type !== 'midi' ||
        clip.loopEnabled !== true ||
        clip.loopOriginBeat !== undefined ||
        !Number.isFinite(midiOffsetBeats) ||
        midiOffsetBeats <= 0 ||
        newStartBeat < clip.startBeat
    ) {
        return undefined;
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    });
    if (!(loopLengthBeats > 0)) {
        return false;
    }
    const phase = positiveLoopModulo(midiOffsetBeats, loopLengthBeats);
    const windowStartBeat = midiOffsetBeats - phase;
    return getNotesForClip(clip.id).some(
        (note) => note.startBeat >= windowStartBeat && note.startBeat < midiOffsetBeats
    );
}
