import { readTempoAtBeat } from '#/modules/Transport/stores';

import { trackStore } from '../../stores/trackStore';

export function readClipStartTempo(clipId: string): number | undefined {
    for (const track of trackStore.value?.tracks ?? []) {
        const clip = track.clips.find((entry) => entry.id === clipId && entry.type === 'audio');
        if (clip) {
            return readTempoAtBeat({ beat: clip.startBeat });
        }
    }
    return undefined;
}
