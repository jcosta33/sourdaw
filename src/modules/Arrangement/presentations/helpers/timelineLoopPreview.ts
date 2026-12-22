/**
 * What a clip drag previews of the loop fields its commit writes (#8996), so the
 * drawing repeats as the release will.
 */
import { loopOriginEntry } from '#/utils/clipLoopOrigin';

import { type Clip } from '../../models/Track';
import { type ClipPreviewPosition } from '../../stores/clipDragPreviewRef';
import { trackStore } from '../../stores/trackStore';
import { planEndTrim } from '../../useCases/clipEditing/planEndTrim';
import { planStartTrim } from '../../useCases/clipEditing/planStartTrim';
import { resolveSlipOffsetWrap } from '../../useCases/clipEditing/resolveSlipOffsetWrap';

export function findStoredClip(clipId: string): Clip | undefined {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
}

export function previewSlippedClip(
    current: ClipPreviewPosition,
    clip: Clip,
    clipType: Clip['type'],
    offsetBeats: number
): ClipPreviewPosition {
    if (clipType === 'audio') {
        return { ...current, audioOffsetBeats: offsetBeats, audioSlipOffsetBeats: offsetBeats };
    }
    // The preview moves no rows, so it takes the lift the commit gives them off the offset.
    const wrap = resolveSlipOffsetWrap(clip, offsetBeats);
    const midiOffsetBeats = wrap.midiOffsetBeats - wrap.rowLiftBeats;
    return { ...current, audioSlipOffsetBeats: undefined, midiOffsetBeats };
}

/** A looped MIDI clip with no anchor can get one from a start trim, which the drawing reads. */
export function previewStartTrimAnchor(
    clipId: string,
    clipType: Clip['type'] | undefined,
    newStartBeat: number
): Pick<ClipPreviewPosition, 'loopOriginBeat'> {
    const clip = findStoredClip(clipId);
    if (clipType !== 'midi' || !clip) {
        return {};
    }
    const planned = planStartTrim(clip, newStartBeat);
    if (!planned || planned === 'refused') {
        return {};
    }
    return loopOriginEntry(planned.clip.loopOriginBeat);
}

export function previewEndTrimLoopLength(clip: Clip | undefined, newEndBeat: number): number | undefined {
    if (!clip) {
        return undefined;
    }
    return planEndTrim(clip, newEndBeat)?.loopLength;
}
