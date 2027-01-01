import { trackStore } from '#/modules/Arrangement/stores';

export function currentTracks() {
    return trackStore.value?.tracks ?? [];
}

export type DemoTrack = ReturnType<typeof currentTracks>[number];

export function requireTrack(tracks: DemoTrack[], name: string): DemoTrack {
    const track = tracks.find((candidate) => candidate.name === name);
    if (!track) {
        throw new Error(`Missing demo track: ${name}`);
    }
    return track;
}
