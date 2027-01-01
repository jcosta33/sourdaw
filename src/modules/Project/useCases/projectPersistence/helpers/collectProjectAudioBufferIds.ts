import { type HydratableProjectData, type HydratableProjectTrack } from './isHydratableProjectData';
import { resolveActiveArrangementSnapshot } from './resolveActiveArrangementSnapshot';

function addClipBufferIds(ids: Set<string>, clip: HydratableProjectTrack['clips'][number]): void {
    const bufferId = clip.bufferId ?? clip.audioBufferId;
    if (bufferId) {
        ids.add(bufferId);
    }
    if (clip.originalAudioBufferId) {
        ids.add(clip.originalAudioBufferId);
    }
    if (clip.denoisedAudioBufferId) {
        ids.add(clip.denoisedAudioBufferId);
    }
}

function collectTrackBufferIds({ ids, tracks }: { ids: Set<string>; tracks: readonly HydratableProjectTrack[] }): void {
    for (const track of tracks) {
        const frozenBufferId = track.freezeState?.frozenBufferId ?? track.frozenBufferId;
        if (frozenBufferId) {
            ids.add(frozenBufferId);
        }
        for (const clip of track.clips) {
            addClipBufferIds(ids, clip);
        }
        for (const alternative of track.alternatives ?? []) {
            for (const clip of alternative.clips) {
                addClipBufferIds(ids, clip);
            }
        }
    }
}

type CollectProjectAudioBufferIdsInput = {
    data: HydratableProjectData;
};

export function collectProjectAudioBufferIds({ data }: CollectProjectAudioBufferIdsInput): string[] {
    const ids = new Set<string>();
    const activeArrangement = resolveActiveArrangementSnapshot(data);
    collectTrackBufferIds({
        ids,
        tracks: activeArrangement?.tracks?.tracks ?? data.arrangement.tracks,
    });
    for (const slot of data.loopStation?.slots ?? []) {
        ids.add(slot.audioBufferId);
    }
    return [...ids];
}
