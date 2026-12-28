import type { HydratableProjectData, HydratableProjectTrack } from './isHydratableProjectData';

export function collectProjectFreezeOnlyBufferIds(data: HydratableProjectData): string[] {
    const frozen = new Set<string>();
    const ordinary = new Set<string>();
    const visit = (tracks: readonly HydratableProjectTrack[]): void => {
        for (const track of tracks) {
            const frozenId = track.freezeState?.frozenBufferId ?? track.frozenBufferId;
            if (frozenId) {
                frozen.add(frozenId);
            }
            for (const clip of [
                ...track.clips,
                ...(track.alternatives ?? []).flatMap((alternative) => alternative.clips),
            ]) {
                const id = clip.bufferId ?? clip.audioBufferId;
                if (id) {
                    ordinary.add(id);
                }
                if (clip.originalAudioBufferId) {
                    ordinary.add(clip.originalAudioBufferId);
                }
                if (clip.denoisedAudioBufferId) {
                    ordinary.add(clip.denoisedAudioBufferId);
                }
            }
        }
    };
    visit(data.arrangement.tracks);
    for (const arrangement of data.arrangements ?? []) {
        visit(arrangement.tracks?.tracks ?? []);
    }
    for (const slot of data.loopStation?.slots ?? []) {
        ordinary.add(slot.audioBufferId);
    }
    return Array.from(frozen).filter((id) => !ordinary.has(id));
}
