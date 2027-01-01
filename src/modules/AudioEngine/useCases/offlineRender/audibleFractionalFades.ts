import { type AudioGraphFadeInterval, type AudioGraphFractionalFadeIntervals } from '../../models/AudioGraphBackend';

import { type projectOfflineAudioClipPlaybacks } from './projectOfflineAudioClipPlaybacks';

type ClipPlaybackProjection = ReturnType<typeof projectOfflineAudioClipPlaybacks>[number];

function packFractionalIntervals(
    fadeIn: AudioGraphFadeInterval | undefined,
    fadeOut: AudioGraphFadeInterval | undefined
): AudioGraphFractionalFadeIntervals | undefined {
    if (fadeIn && fadeOut) {
        return { fadeIn, fadeOut };
    }
    if (fadeIn) {
        return { fadeIn };
    }
    if (fadeOut) {
        return { fadeOut };
    }
    return undefined;
}

export function audibleFractionalFades(
    playback: ClipPlaybackProjection,
    durationSeconds: number
): AudioGraphFractionalFadeIntervals | undefined {
    const crossing = playback.webAudioFades;
    if (!crossing || crossing.partial || playback.clipGainValue === 0) {
        return undefined;
    }
    const audibleStart = Math.max(0, playback.startSec);
    const audibleEnd = Math.min(durationSeconds, playback.startSec + (playback.cutAfterSec ?? playback.playDuration));
    if (audibleStart >= audibleEnd) {
        return undefined;
    }
    const fadeIn = crossing.fadeIn && audibleStart < crossing.fadeIn.endTime ? crossing.fadeIn : undefined;
    const fadeOut = crossing.fadeOut && audibleEnd > crossing.fadeOut.startTime ? crossing.fadeOut : undefined;
    return packFractionalIntervals(fadeIn, fadeOut);
}
