import { stripPartialFadeEndpoints } from '#/utils/clipFadeEnvelope';

import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip } from '../../models/Track';

import { type SliceableClipFade, sliceClipFades } from './sliceClipFades';

/** Applies sliced fade fields onto `clip`, deleting any stale partial-fade keys. */
export function applySlicedClipFades<TClip extends Clip>(
    clip: TClip,
    source: SliceableClipFade,
    span: { startBeat: number; endBeat: number },
    timeline: TempoTimeline
): TClip {
    const cleaned = stripPartialFadeEndpoints(clip, { fadeIn: true, fadeOut: true });
    return Object.assign(cleaned, sliceClipFades(source, span.startBeat, span.endBeat, timeline));
}
