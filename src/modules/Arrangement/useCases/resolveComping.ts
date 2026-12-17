import { type ResolvedClip } from '../models/ResolvedClip';
import { type Clip } from '../models/Track';
import { takeLaneStore } from '../stores/takeLaneStore';

import { projectCompingProgramme } from './comping/resolveCompingProgramme';
import { liveTempoTimeline } from './liveTempoTimeline';

export function resolveClipsWithComping(
    trackId: string,
    clips: Clip[],
    window?: Parameters<typeof projectCompingProgramme>[0]['window']
): ResolvedClip[] {
    return projectCompingProgramme({
        trackId,
        clips,
        laneState: takeLaneStore.value,
        timeline: liveTempoTimeline,
        window,
    });
}
