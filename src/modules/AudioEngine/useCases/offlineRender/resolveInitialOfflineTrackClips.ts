import { type renderTempoTimeline } from './renderTempoTimeline';
import { resolveTrackClipsWithComping } from './resolveTrackClipsWithComping';

import type { TakeLaneStoreState, Track } from '#/modules/Arrangement/stores';
import type { OfflineRoutedClipEntry } from './collectOfflineRoutedTrackClips';

export function resolveInitialOfflineTrackClips(input: {
    track: Track;
    takeLanes: TakeLaneStoreState | null | undefined;
    tempoTimeline: ReturnType<typeof renderTempoTimeline>;
}): OfflineRoutedClipEntry[] {
    const { track, takeLanes, tempoTimeline } = input;
    const clips: OfflineRoutedClipEntry[] = [];
    for (const clip of resolveTrackClipsWithComping(track.id, track.clips, takeLanes, tempoTimeline)) {
        if (clip.type === 'midi' && track.midiOutputTrackId) {
            continue;
        }
        clips.push({ clip, padIndex: -1, sourceTrack: track });
    }
    return clips;
}
