/**
 * The position an end-drag previews, from the clip law the commit writes, so
 * the drawing repeats as the release will (#8996).
 */
import { type Clip } from '../../models/Track';
import { type ClipPreviewPosition } from '../../stores/clipDragPreviewRef';
import { planEndTrim } from '../../useCases/clipEditing/planEndTrim';

export function previewEndTrimPosition(
    orig: ClipPreviewPosition,
    clip: Clip | undefined,
    newEndBeat: number
): ClipPreviewPosition {
    if (!clip) {
        return { ...orig, endBeat: newEndBeat, loopLength: undefined };
    }
    return { ...orig, endBeat: newEndBeat, loopLength: planEndTrim(clip, newEndBeat)?.loopLength };
}
