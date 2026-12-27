import { DEFAULT_TEMPO_BPM, transportStore } from '#/modules/Transport/stores';

import { type Clip } from '../../models/Track';

export type BounceTailHandling = 'auto' | 'manual' | 'off';

export type BounceSpan = {
    startBeat: number;
    endBeat: number;
    finalEndBeat: number;
};

export function resolveBounceSpan(clips: readonly Clip[], tailHandling: BounceTailHandling): BounceSpan {
    let startBeat = Infinity;
    let endBeat = -Infinity;
    for (const clip of clips) {
        if (clip.startBeat < startBeat) {
            startBeat = clip.startBeat;
        }
        if (clip.endBeat > endBeat) {
            endBeat = clip.endBeat;
        }
    }
    let finalEndBeat = endBeat;
    if (tailHandling === 'manual') {
        const tempo = transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM;
        finalEndBeat += (5 * tempo) / 60;
    }
    return { startBeat, endBeat, finalEndBeat };
}
