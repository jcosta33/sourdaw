/**
 * The loop length an end-drag previews, from the clip law the commit writes, so
 * the drawing repeats as the release will (#8996).
 */
import { type Clip } from '../../models/Track';
import { planEndTrim } from '../../useCases/clipEditing/planEndTrim';

export function previewEndTrimLoopLength(clip: Clip | undefined, newEndBeat: number): number | undefined {
    if (!clip) {
        return undefined;
    }
    return planEndTrim(clip, newEndBeat)?.loopLength;
}
