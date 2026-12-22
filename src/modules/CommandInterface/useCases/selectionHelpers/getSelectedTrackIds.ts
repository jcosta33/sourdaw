import { clipSelectionStore, trackStore } from '#/modules/Arrangement/stores';

export function getSelectedTrackIds(): string[] {
    const tracks = trackStore.value?.tracks;
    if (!tracks || tracks.length === 0) {
        return [];
    }

    const selected = new Set<string>();
    const clipSelection = clipSelectionStore.value;

    for (const trackId of clipSelection?.marqueeSelection?.trackIds ?? []) {
        selected.add(trackId);
    }

    let selectedClipIds: string[] = [];
    if (clipSelection && clipSelection.selectedClipIds.length > 0) {
        selectedClipIds = clipSelection.selectedClipIds;
    } else if (clipSelection?.selectedClipId) {
        selectedClipIds = [clipSelection.selectedClipId];
    }

    if (selectedClipIds.length > 0) {
        const clipIdSet = new Set(selectedClipIds);
        for (const track of tracks) {
            if (track.clips.some((clip) => clipIdSet.has(clip.id))) {
                selected.add(track.id);
            }
        }
    }

    if (trackStore.value?.selectedTrackId) {
        selected.add(trackStore.value.selectedTrackId);
    }

    return tracks.filter((track) => track.kind !== 'master' && selected.has(track.id)).map((track) => track.id);
}
