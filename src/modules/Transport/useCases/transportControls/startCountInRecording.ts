import { logger } from '#/infra/logger/appLogger';
import {
    armPreparedAudioRecordingStart,
    getAudioContext,
    getMixLatencySeconds,
    prepareAudioRecording,
    releasePreparedAudioRecording,
    resumeEngine,
} from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getTempoAtBeat } from '../../models/TempoMap';
import { getTimeSignatureAtBeat } from '../../models/TimeSignatureMap';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';
import { ensureTrackStrips } from '../ensureTrackStrips';

import { readTakeTargetAudioTracks } from './readTakeTargetAudioTracks';
import { recordingLifecycle } from './recordingLifecycle';
import { runAfterPreviewOutputRestored } from './runAfterPreviewOutputRestored';
import { scheduleCountInClicks, type CountIn } from './scheduleCountInClicks';

import type { TransportState } from '../../models/TransportState';

/**
 * The punch window grants its crossing detection one scheduler grain (10 ms)
 * before it stops calling the take on time. The count-in's armed start rides
 * the JS timer wheel, whose unloaded wake-up jitter alone is a few
 * milliseconds, so it gets five grains: within this window of the boundary the
 * take still opens on the boundary beat, and beyond it the miss is surfaced
 * instead — a take that begins audibly behind the counted-downbeat is not a
 * take the user asked for.
 */
const COUNT_IN_BOUNDARY_TOLERANCE_SEC = 0.05;

let countInPrearmGeneration = 0;

type CountInBoundaryCallback = (
    boundaryBeat: number,
    countInStartFrame?: number,
    preparedTrackIds?: readonly string[]
) => void;

/**
 * Arm the recording start on the audio clock the count-in clicks were
 * scheduled on (ADR 0039: a feature evaluates against the clock that scheduled
 * the sound it is reasoning about).
 */
function armCountInRecordingStart(input: {
    countInEndTimeSec: number;
    countInDurationSec: number;
    boundaryBeat: number;
    countInStartFrame: number | undefined;
    preparedTrackIds: readonly string[];
    onBoundaryReached: CountInBoundaryCallback;
}): void {
    const {
        countInEndTimeSec,
        countInDurationSec,
        boundaryBeat,
        countInStartFrame,
        preparedTrackIds,
        onBoundaryReached,
    } = input;
    let wakeTimerId: ReturnType<typeof setTimeout> | null = null;
    function wake(): void {
        if (recordingLifecycle.countInTimerId !== wakeTimerId) {
            return;
        }
        recordingLifecycle.setCountInTimerId(null);
        const now = getAudioContext().currentTime;
        if (now < countInEndTimeSec) {
            wakeTimerId = setTimeout(wake, (countInEndTimeSec - now) * 1000);
            recordingLifecycle.setCountInTimerId(wakeTimerId);
            return;
        }
        countInPrearmGeneration += 1;
        if (now - countInEndTimeSec > COUNT_IN_BOUNDARY_TOLERANCE_SEC) {
            releasePreparedAudioRecording();
            notifyUser('Missed the count-in start — recording was not begun. Press record again.', 'warning');
            return;
        }
        onBoundaryReached(boundaryBeat, countInStartFrame, preparedTrackIds);
    }
    wakeTimerId = setTimeout(wake, countInDurationSec * 1000);
    recordingLifecycle.setCountInTimerId(wakeTimerId);
}

function handleCountInPrepFailure(trackId: string, error: unknown, isCountInStillActive: () => boolean): void {
    if (!isCountInStillActive()) {
        return;
    }
    countInPrearmGeneration += 1;
    const timerId = recordingLifecycle.countInTimerId;
    if (timerId !== null) {
        clearTimeout(timerId);
        recordingLifecycle.setCountInTimerId(null);
    }
    recordingLifecycle.cancelPendingRecordingStart();
    releasePreparedAudioRecording();
    logger.error(new Error(`Count-in audio input failed to prepare on track ${trackId}`, { cause: error }));
    notifyUser('Unable to prepare audio input during count-in. Check the selected audio input.', 'error');
}

function launchCountInAudioPreparation(
    audioTracks: ReturnType<typeof readTakeTargetAudioTracks>,
    isCountInStillActive: () => boolean
): void {
    for (const track of audioTracks) {
        void Promise.resolve(prepareAudioRecording(track.id, track.inputId, { trackStopPrefix: true })).catch(
            (error: unknown) => handleCountInPrepFailure(track.id, error, isCountInStillActive)
        );
    }
}

export function startCountInRecording(
    state: TransportState,
    previewReady: Promise<void> | undefined,
    onBoundaryReached: CountInBoundaryCallback
): void {
    const { numerator, denominator } = getTimeSignatureAtBeat(
        timeSignatureMapStore.value?.changes ?? [],
        state.playheadPosition,
        state.timeSignatureNumerator,
        state.timeSignatureDenominator
    );
    const countInTempo = getTempoAtBeat(tempoMapStore.value?.changes ?? [], state.playheadPosition, state.tempo);
    const secondsPerCountInBeat = (60 / countInTempo) * (4 / denominator);
    const countInBeats = state.countInBars * numerator;

    Promise.resolve(resumeEngine()).catch((error: unknown) => {
        logger.warn(new Error('Audio engine resume failed on count-in', { cause: error }));
        notifyUser('Audio is still suspended — click anywhere to enable sound.', 'warning');
    });
    const strips = ensureTrackStrips();
    if (strips.status === 'failed') {
        logger.warn(`Count-in recording rejected: ${strips.reason}`);
        notifyUser(`Recording could not start: ${strips.reason}. Try again.`, 'error');
        return;
    }

    const audioTracks = readTakeTargetAudioTracks();
    const preparedTrackIds = audioTracks.map((track) => track.id);
    const countInGen = ++countInPrearmGeneration;
    const stopsAtCountInStart = recordingLifecycle.recordingStopCount;
    function isCountInStillActive(): boolean {
        return countInGen === countInPrearmGeneration && recordingLifecycle.recordingStopCount === stopsAtCountInStart;
    }

    launchCountInAudioPreparation(audioTracks, isCountInStillActive);

    let countInVolume = 0.5;
    if (Number.isFinite(state.metronomeVolume)) {
        countInVolume = state.metronomeVolume;
    }

    const countIn: CountIn = {
        beats: countInBeats,
        beatsPerBar: numerator,
        secondsPerBeat: secondsPerCountInBeat,
        volume: countInVolume,
    };
    runAfterPreviewOutputRestored(previewReady, () => {
        if (!isCountInStillActive()) {
            releasePreparedAudioRecording();
            return;
        }
        const { endTimeSec, durationSec } = scheduleCountInClicks(countIn);
        const ctx = getAudioContext();
        const sampleRate = ctx.sampleRate;
        const latencySeconds = (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getMixLatencySeconds();
        let countInStartFrame: number | undefined;
        if (Number.isFinite(sampleRate) && sampleRate > 0) {
            countInStartFrame = Math.max(0, Math.round((endTimeSec + latencySeconds) * sampleRate));
            for (const track of audioTracks) {
                armPreparedAudioRecordingStart(track.id, countInStartFrame);
            }
        }
        armCountInRecordingStart({
            countInEndTimeSec: endTimeSec,
            countInDurationSec: durationSec,
            boundaryBeat: state.playheadPosition,
            countInStartFrame,
            preparedTrackIds,
            onBoundaryReached,
        });
    });
}
