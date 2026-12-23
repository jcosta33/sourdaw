import { stripPartialFadeEndpoints } from '#/utils/clipFadeEnvelope';

import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip } from '../../models/Track';

import { type SliceableClipFade, sliceClipFades } from './sliceClipFades';

/** Applies sliced fade fields onto `clip`, deleting any stale partial-fade keys. */
export function applySlicedClipFades<T extends Clip>(
    clip: T,
    source: SliceableClipFade,
    span: { startBeat: number; endBeat: number },
    timeline: TempoTimeline
): T {
    const cleaned = stripPartialFadeEndpoints(clip, { fadeIn: true, fadeOut: true });
    return Object.assign(cleaned, sliceClipFades(source, span.startBeat, span.endBeat, timeline));
}
