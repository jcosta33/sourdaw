import { clipSelectionStore, trackStore } from '#/modules/Arrangement/stores';

function collectSelectedClipIds(): string[] {
    const clipSelection = clipSelectionStore.value;
    if (!clipSelection) {
        return [];
    }
    if (clipSelection.selectedClipIds.length > 0) {
        return clipSelection.selectedClipIds;
    }
    if (clipSelection.selectedClipId) {
        return [clipSelection.selectedClipId];
    }
    return [];
}

export function getSelectedTrackIds(): string[] {
    const tracks = trackStore.value?.tracks;
    if (!tracks || tracks.length === 0) {
        return [];
    }

    const selected = new Set<string>(clipSelectionStore.value?.marqueeSelection?.trackIds ?? []);
    const selectedClipIds = collectSelectedClipIds();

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
