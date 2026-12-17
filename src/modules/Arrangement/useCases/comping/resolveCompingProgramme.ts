import { type ResolvedClip } from '../../models/ResolvedClip';
import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip } from '../../models/Track';
import { type TakeLaneStoreState } from '../../stores/takeLaneStore';

import { projectCompingProgramme } from './projectCompingProgramme';

/** Resolve the complete programme for callers that need every source owner. */
export function resolveCompingProgramme(
    trackId: string,
    clips: Clip[],
    laneState: TakeLaneStoreState | null,
    timeline: TempoTimeline
): ResolvedClip[] {
    return projectCompingProgramme({ trackId, clips, laneState, timeline });
}
