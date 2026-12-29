import { type TimelineRenderModel } from '../../models/TimelineRenderModel';
import { getRenderedTrackExtent } from '../../models/TimelineTrackExtent';

/**
 * Resolves the rows and clips a rubber-band rectangle covers. Track rows advance by
 * the same rendered extent the canvas draws and the y-to-track mappings step by.
 */
export function collectTimelineRectHits(input: {
    tracks: TimelineRenderModel['tracks'];
    top: number;
    bottom: number;
    leftBeat: number;
    rightBeat: number;
}): { clipIds: string[]; trackIds: string[] } {
    const clipIds: string[] = [];
    const trackIds: string[] = [];
    let trackYOffset = 0;
    for (const track of input.tracks) {
        const h = getRenderedTrackExtent(track);
        if (!(trackYOffset + h <= input.top || trackYOffset > input.bottom)) {
            trackIds.push(track.id);
            for (const clip of track.clips) {
                if (clip.endBeat > input.leftBeat && clip.startBeat < input.rightBeat) {
                    clipIds.push(clip.id);
                }
            }
        }
        trackYOffset += h;
    }
    return { clipIds, trackIds };
}
