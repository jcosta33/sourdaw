import { trackStore } from '#/modules/Arrangement/stores';
import { resolveClipBeatOrigin } from '#/utils/clipLoopOrigin';

/**
 * Earliest stored clip-relative beat editable for `clipId`: `0` unless a
 * start-trimmed loop shifts its audible window into negative beats.
 */
export function resolveMidiClipBeatFloor(clipId: string): number {
    for (const track of trackStore.value?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return resolveClipBeatOrigin(clip);
        }
    }
    return 0;
}
