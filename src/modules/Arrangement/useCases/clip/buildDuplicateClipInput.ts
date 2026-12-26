import { copyPartialFadeEndpoints } from '#/utils/clipFadeEnvelope';
import { shiftLoopOriginEntry } from '#/utils/clipLoopOrigin';

import { nextDuplicateClipName } from '../../models/DuplicateClipName';
import { type Clip } from '../../models/Track';

import { relocateAudioSourceTimeFields } from './relocateAudioSourceTimeFields';

/** The producer's copy shape, shared with admission of a later replay member. */
export function buildDuplicateClipInput(
    clip: Clip,
    input: {
        targetClipId: string;
        destinationTrackId: string;
        startBeat: number;
        existingClipNames: Iterable<string>;
    }
): Clip {
    const result: Clip = {
        id: input.targetClipId,
        trackId: input.destinationTrackId,
        startBeat: input.startBeat,
        endBeat: input.startBeat + (clip.endBeat - clip.startBeat),
        name: nextDuplicateClipName(clip.name, input.existingClipNames),
        type: clip.type,
        audioBufferId: clip.audioBufferId,
        assetHash: clip.assetHash,
        audioOffsetBeats: clip.audioOffsetBeats,
        midiOffsetBeats: clip.midiOffsetBeats,
        fadeInBeats: clip.fadeInBeats,
        fadeOutBeats: clip.fadeOutBeats,
        gain: clip.gain,
        color: clip.color,
        locked: clip.locked,
        muted: clip.muted,
        stretchMode: clip.stretchMode,
        stretchRatio: clip.stretchRatio,
        loopEnabled: clip.loopEnabled,
        loopLength: clip.loopLength,
        // An unanchored source stays unanchored; an anchored loop moves with its copy.
        ...shiftLoopOriginEntry(clip, input.startBeat - clip.startBeat),
        ...relocateAudioSourceTimeFields(clip, input.startBeat - clip.startBeat),
        followAction: clip.followAction,
    };
    if (clip.skipMicroFadeIn === true) {
        result.skipMicroFadeIn = true;
    }
    if (clip.skipMicroFadeOut === true) {
        result.skipMicroFadeOut = true;
    }
    copyPartialFadeEndpoints(clip, result);
    return result;
}
