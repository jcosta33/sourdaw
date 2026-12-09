import { type OfflineBeatAtSecondsFromAnchor } from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';

/** Mixdown renders from timeline zero, including history before a requested selection. */
export function projectMixdownRenderEndBeat({
    frameCount,
    sampleRate,
    defaultTempo,
    changes,
    beatAtSecondsFromAnchor,
}: {
    frameCount: number;
    sampleRate: number;
    defaultTempo: number;
    changes: Parameters<OfflineBeatAtSecondsFromAnchor>[0];
    beatAtSecondsFromAnchor: OfflineBeatAtSecondsFromAnchor | null | undefined;
}): number {
    if (!beatAtSecondsFromAnchor) {
        throw new Error('Offline inverse musical projection is not configured');
    }
    return beatAtSecondsFromAnchor(changes, 0, frameCount / sampleRate, defaultTempo);
}
