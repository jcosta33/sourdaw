import type { trackStore } from '#/modules/Arrangement/stores';

type Track = NonNullable<typeof trackStore.value>['tracks'][number];

export function clipContainsAutomationBeat(track: Track, clipId: string, beat: number): boolean {
    const clip = track.clips.find((candidate) => candidate.id === clipId);
    return clip !== undefined && !(beat < clip.startBeat || beat > clip.endBeat);
}
