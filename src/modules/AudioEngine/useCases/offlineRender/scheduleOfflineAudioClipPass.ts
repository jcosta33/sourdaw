import { getGainEnvelopeSeries } from '#/modules/Arrangement/stores';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { audioBufferCache } from '../../stores/audioBufferCache';

import { type captureOfflineSchedulingInput } from './captureOfflineSchedulingInput';
import { type OfflineTrackClock } from './createOfflineTrackClock';
import { type OfflineTrackClipPass } from './createOfflineTrackMidiScheduler';
import { projectOfflineAudioClipPlaybacks } from './projectOfflineAudioClipPlaybacks';
import { scheduleOfflineClipSource } from './scheduleOfflineClipSource';
import { type OfflineScheduleTally } from './types';

type OfflineAudioClipPassInput = {
    captured?: Pick<ReturnType<typeof captureOfflineSchedulingInput>, 'buffers' | 'gainEnvelopes'>;
    offlineCtx: OfflineAudioContext;
    trackInputNode: GainNode;
    regionStartBeat?: number;
    regionEndSeconds?: number;
    durationSeconds: number;
    onWarning?: (message: string) => void;
    tally?: OfflineScheduleTally;
    tallyStartSeconds?: number;
    prepareUnityAudioClip?: (buffer: AudioBuffer) => Promise<AudioBuffer>;
};

function lookupAudioClipPreparation(
    input: OfflineAudioClipPassInput,
    buffer: AudioBuffer,
    playbackRate: number
): Promise<AudioBuffer> | undefined {
    if (!input.prepareUnityAudioClip) {
        return undefined;
    }
    if (playbackRate !== 1) {
        return undefined;
    }
    if (buffer.sampleRate === input.offlineCtx.sampleRate) {
        return undefined;
    }
    return input.prepareUnityAudioClip(buffer);
}

export async function scheduleOfflineAudioClipPass(
    input: OfflineAudioClipPassInput,
    clock: OfflineTrackClock,
    clip: OfflineTrackClipPass['clip'],
    checkCallerAbort: () => void
): Promise<void> {
    if (!clip.audioBufferId) {
        return;
    }
    const buffers = input.captured?.buffers ?? audioBufferCache;
    const buffer = buffers.get(clip.audioBufferId);
    if (!buffer) {
        input.onWarning?.(
            `Audio clip "${clip.name}" is missing its audio buffer and will be silent in the export. ` +
                `Try re-importing the file or reloading the project.`
        );
        return;
    }

    // The loop, trim, stretch and fade arithmetic — extracted so the native export path (#2225) maps the same
    // projection into `schedule-clip` commands rather than a second copy of it. The envelope reader rides along here
    // (#2865): this render applies the curve, the native one gates the clip out instead.
    const playbacks = projectOfflineAudioClipPlaybacks({
        clip,
        bufferDurationSeconds: buffer.duration,
        regionStartBeat: input.regionStartBeat ?? 0,
        regionStartSec: clock.regionStartSeconds,
        durationSeconds: input.durationSeconds,
        regionEndSeconds: input.regionEndSeconds,
        compensationDelay: clock.compensationDelaySeconds,
        projectBeatToSeconds: clock.projectBeatToSeconds,
        resolveTempoAtBeat: clock.resolveClipTempo,
        projectWebAudioFades: true,
        readGainEnvelopeSeries: (clipId, start, end) =>
            getGainEnvelopeSeries(clipId, start, end, input.captured?.gainEnvelopes),
    });
    for (const playback of playbacks) {
        checkCallerAbort();
        const preparation = lookupAudioClipPreparation(input, buffer, playback.playbackRate);
        let scheduledBuffer = buffer;
        if (preparation) {
            scheduledBuffer = await preparation;
            checkCallerAbort();
        }
        scheduleOfflineClipSource({
            context: input.offlineCtx,
            destinationNode: input.trackInputNode,
            buffer: scheduledBuffer,
            startSec: playback.startSec,
            bufferOffsetSec: playback.bufferOffsetSec,
            playDuration: playback.playDuration,
            cutAfterSec: playback.cutAfterSec,
            playbackRate: playback.playbackRate,
            clipGainValue: playback.clipGainValue,
            envelope: playback.envelope,
            fadeIn: playback.fadeIn,
            fadeOut: playback.fadeOut,
            crossingFades: playback.webAudioFades,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        if (playback.rawIterEndSec > (input.tallyStartSeconds ?? 0)) {
            input.tally?.scheduledBuffers.push(buffer);
        }
    }
}
