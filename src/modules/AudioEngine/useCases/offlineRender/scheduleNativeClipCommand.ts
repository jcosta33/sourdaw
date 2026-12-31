import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import {
    type AudioGraphClipWindow,
    type AudioGraphCommand,
    type AudioGraphFractionalFadeIntervals,
} from '../../models/AudioGraphBackend';
import { secondsToFrames } from '../livePlayback/secondsToFrames';

import { projectNativeClipFade } from './projectNativeClipFade';
import { type projectOfflineAudioClipPlaybacks } from './projectOfflineAudioClipPlaybacks';

type PlayableClipSource = { sourceId: string; buffer: AudioBuffer };
type ClipPlaybackProjection = ReturnType<typeof projectOfflineAudioClipPlaybacks>[number];

/**
 * A playback the region end cuts goes whole, so its fades keep the uncut clip's
 * shape, and sounds through a window that ends at the cut and closes itself.
 * An unbounded render (`cutAfterSec` undefined) leaves the window open.
 */
function regionCutWindow(playback: ClipPlaybackProjection, sampleRate: number): { window?: AudioGraphClipWindow } {
    if (playback.cutAfterSec === undefined) {
        return {};
    }
    const parentFrames = secondsToFrames(playback.playDuration, sampleRate);
    const toFrame = Math.min(parentFrames, secondsToFrames(playback.cutAfterSec, sampleRate));
    if (toFrame === 0) {
        return {};
    }
    return {
        window: {
            fromFrame: 0,
            toFrame,
            atFrame: secondsToFrames(playback.startSec, sampleRate),
            sampleRate,
            closingFadeFrames: Math.min(toFrame, secondsToFrames(MICRO_FADE_SECONDS, sampleRate)),
        },
    };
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

export function scheduleNativeClipCommand(
    trackId: string,
    source: PlayableClipSource,
    playback: ClipPlaybackProjection,
    sampleRate: number,
    fractionalIntervals?: AudioGraphFractionalFadeIntervals
): AudioGraphCommand {
    const legacy = projectNativeClipFade(playback);
    let fade = legacy;
    if (fractionalIntervals) {
        const releaseUnderway =
            fractionalIntervals.fadeOut !== undefined && fractionalIntervals.fadeOut.startTime <= playback.startSec;
        fade = {
            ...legacy,
            fadeIn: fractionalIntervals.fadeIn || releaseUnderway ? undefined : legacy.fadeIn,
            fadeOut: fractionalIntervals.fadeOut ? undefined : legacy.fadeOut,
            fractionalIntervals,
        };
    }
    return {
        kind: 'schedule-clip',
        playback: {
            trackId,
            source,
            startTime: playback.startSec,
            sourceOffsetSeconds: playback.bufferOffsetSec,
            durationSeconds: playback.playDuration,
            playbackRate: playback.playbackRate,
            gain: playback.clipGainValue,
            fade,
            ...regionCutWindow(playback, sampleRate),
        },
    };
}
