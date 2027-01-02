import { trackStore } from '#/modules/Arrangement/stores';
import { type ClipSongGridOriginInput, resolveClipSongGridOrigin } from '#/utils/clipLoopOrigin';
import { type HandlerNoopContext, type HandlerValidationContext } from '#/utils/handlerContract';

import { projectClipActionForGridOrigin } from './projectClipActionForGridOrigin';

function findLiveClip(clipId: string) {
    for (const track of trackStore.value?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return clip;
        }
    }
    return null;
}

export function resolveMidiClipSongGridOrigin(
    clipId: string,
    context?: HandlerValidationContext | HandlerNoopContext
): number {
    const liveClip = findLiveClip(clipId);
    let projected: ClipSongGridOriginInput | null = null;
    if (liveClip) {
        projected = {
            startBeat: liveClip.startBeat,
            endBeat: liveClip.endBeat,
            midiOffsetBeats: liveClip.midiOffsetBeats,
            loopEnabled: liveClip.loopEnabled,
            loopLength: liveClip.loopLength,
            loopOriginBeat: liveClip.loopOriginBeat,
        };
    }
    if (context?.actions !== undefined && context.actionIndex !== undefined) {
        for (const action of context.actions.slice(0, context.actionIndex)) {
            projected = projectClipActionForGridOrigin(projected, action, clipId);
        }
    }
    return projected ? resolveClipSongGridOrigin(projected) : 0;
}
