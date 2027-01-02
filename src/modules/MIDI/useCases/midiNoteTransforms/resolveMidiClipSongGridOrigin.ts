import { trackStore } from '#/modules/Arrangement/stores';
import { resolveClipSongGridOrigin } from '#/utils/clipLoopOrigin';
import { type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { classifyMidiReplayProducer } from './classifyMidiReplayProducer';

function findLiveClip(clipId: string) {
    for (const track of trackStore.value?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return clip;
        }
    }
    return null;
}

export function resolveMidiClipSongGridOrigin(clipId: string): number {
    const clip = findLiveClip(clipId);
    return clip ? resolveClipSongGridOrigin(clip) : 0;
}

export function resolveMidiClipSongGridOriginForBatch(
    clipId: string,
    context?: HandlerValidationContext | HandlerNoopContext
): number {
    const liveClip = findLiveClip(clipId);
    if (liveClip) {
        return resolveClipSongGridOrigin(liveClip);
    }
    if (context?.actions !== undefined && context.actionIndex !== undefined) {
        const lastPrecedingIndex = Math.min(context.actionIndex - 1, context.actions.length - 1);
        for (let index = lastPrecedingIndex; index >= 0; index -= 1) {
            const action = context.actions[index];
            const producer = action ? classifyMidiReplayProducer(action) : null;
            if (producer?.kind === 'clip' && producer.action.payload.id === clipId) {
                return resolveClipSongGridOrigin(producer.action.payload);
            }
        }
    }
    return 0;
}
