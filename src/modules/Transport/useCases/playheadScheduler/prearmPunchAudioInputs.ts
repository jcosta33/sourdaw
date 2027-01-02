import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    armPreparedAudioRecordingStart,
    getMixLatencySeconds,
    prepareAudioRecording,
    releasePreparedAudioRecording,
} from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { secondsBetweenBeats } from '../../models/TempoMap';
import { transportStore } from '../../stores/transportStore';
import { isPunchRegionArmed } from '../transportControls/isPunchRegionArmed';
import { isTakeTargetTrack } from '../transportControls/isTakeTargetTrack';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { opensPunchIn } from './opensPunchIn';
import { schedulerSession } from './schedulerSession';
import { type SchedulerRuntime, type SchedulerTickContext } from './schedulerSessionContext';

const PUNCH_ARM_LOOKAHEAD_SECONDS = 0.15;

const preparedTrackInputs = new Map<string, string | null>();
const failedTrackInputs = new Map<string, string | null>();
const armedTrackIds = new Set<string>();
const preparedAttemptTokens = new Map<string, symbol>();

function clear(): void {
    preparedTrackInputs.clear();
    failedTrackInputs.clear();
    armedTrackIds.clear();
    preparedAttemptTokens.clear();
    releasePreparedAudioRecording();
}

function consumeTrack(trackId: string): void {
    preparedTrackInputs.delete(trackId);
    failedTrackInputs.delete(trackId);
    armedTrackIds.delete(trackId);
    preparedAttemptTokens.delete(trackId);
}

function releaseRemovedOrChangedTracks(armedById: ReadonlyMap<string, string | null>): void {
    for (const [trackId, inputId] of [...preparedTrackInputs.entries()]) {
        if (!armedById.has(trackId) || armedById.get(trackId) !== inputId) {
            preparedTrackInputs.delete(trackId);
            armedTrackIds.delete(trackId);
            preparedAttemptTokens.delete(trackId);
            releasePreparedAudioRecording(trackId);
        }
    }
    for (const [trackId, inputId] of [...failedTrackInputs.entries()]) {
        if (!armedById.has(trackId) || armedById.get(trackId) !== inputId) {
            failedTrackInputs.delete(trackId);
        }
    }
}

function startTrackPreparation(trackId: string, inputId: string | null, generation: number): void {
    if (failedTrackInputs.get(trackId) === inputId || preparedTrackInputs.has(trackId)) {
        return;
    }
    const attempt = Symbol('punch-prepare-attempt');
    const stopsAtPrepare = recordingLifecycle.recordingStopCount;
    preparedTrackInputs.set(trackId, inputId);
    preparedAttemptTokens.set(trackId, attempt);
    void Promise.resolve(prepareAudioRecording(trackId, inputId)).then(
        (ok) => {
            if (preparedAttemptTokens.get(trackId) !== attempt || generation !== schedulerSession.generation) {
                return undefined;
            }
            if (!ok) {
                preparedTrackInputs.delete(trackId);
                armedTrackIds.delete(trackId);
                preparedAttemptTokens.delete(trackId);
            }
            return undefined;
        },
        (error: unknown) => {
            if (preparedAttemptTokens.get(trackId) !== attempt || generation !== schedulerSession.generation) {
                return;
            }
            preparedTrackInputs.delete(trackId);
            armedTrackIds.delete(trackId);
            preparedAttemptTokens.delete(trackId);
            logger.error(new Error(`Punch-in audio input failed to prepare on track ${trackId}`, { cause: error }));
            if (recordingLifecycle.recordingStopCount === stopsAtPrepare) {
                failedTrackInputs.set(trackId, inputId);
                notifyUser('Punch-in audio input failed to prepare. Check the selected audio input.', 'error');
            }
        }
    );
}

function readArmedAudioTracks() {
    return (trackStore.value?.tracks.filter(isTakeTargetTrack) ?? []).filter((track) => track.kind === 'audio');
}

function isPunchInAhead(current: SchedulerTickContext['current'], punchScanBeat: number): boolean {
    if (!isPunchRegionArmed(current)) {
        return false;
    }
    if (punchScanBeat < current.punchInBeat) {
        return true;
    }
    return (
        current.isLooping &&
        current.loopEnd > current.loopStart &&
        current.punchInBeat >= current.loopStart &&
        current.punchInBeat < current.loopEnd
    );
}

function releaseStaleArmedTracks(armedAudioTracks: ReturnType<typeof readArmedAudioTracks>, generation: number): void {
    for (const track of armedAudioTracks) {
        if (!armedTrackIds.has(track.id)) {
            continue;
        }
        releasePreparedAudioRecording(track.id);
        preparedTrackInputs.delete(track.id);
        armedTrackIds.delete(track.id);
        preparedAttemptTokens.delete(track.id);
        startTrackPreparation(track.id, track.inputId ?? null, generation);
    }
}

function armTracksInLookahead(armedAudioTracks: ReturnType<typeof readArmedAudioTracks>, startFrame: number): void {
    for (const track of armedAudioTracks) {
        if (!preparedTrackInputs.has(track.id)) {
            continue;
        }
        if (armPreparedAudioRecordingStart(track.id, startFrame)) {
            armedTrackIds.add(track.id);
        } else {
            preparedTrackInputs.delete(track.id);
            armedTrackIds.delete(track.id);
            preparedAttemptTokens.delete(track.id);
        }
    }
}

function reconcileLookaheadArming(
    runtime: SchedulerRuntime,
    tick: SchedulerTickContext,
    armedAudioTracks: ReturnType<typeof readArmedAudioTracks>,
    punchScanBeat: number
): void {
    if (tick.initial) {
        return;
    }
    if (punchScanBeat >= tick.current.punchInBeat) {
        releaseStaleArmedTracks(armedAudioTracks, runtime.schedulerGeneration);
        return;
    }
    const secondsUntilPunchIn = secondsBetweenBeats(
        tick.changes,
        punchScanBeat,
        tick.current.punchInBeat,
        tick.current.tempo
    );
    const sampleRate = runtime.ctx.sampleRate;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
        return;
    }
    if (secondsUntilPunchIn >= 0 && secondsUntilPunchIn <= PUNCH_ARM_LOOKAHEAD_SECONDS) {
        const latencySeconds =
            (runtime.ctx.baseLatency || 0) + (runtime.ctx.outputLatency || 0) + getMixLatencySeconds();
        const startFrame = Math.max(0, Math.round((tick.now + secondsUntilPunchIn + latencySeconds) * sampleRate));
        armTracksInLookahead(armedAudioTracks, startFrame);
        return;
    }
    if (secondsUntilPunchIn > PUNCH_ARM_LOOKAHEAD_SECONDS) {
        releaseStaleArmedTracks(armedAudioTracks, runtime.schedulerGeneration);
    }
}

function reconcile(runtime: SchedulerRuntime, tick: SchedulerTickContext): void {
    const { current } = tick;
    if (current.isRecording || schedulerSession.punchRecordingActive) {
        return;
    }
    const punchScanBeat = tick.seam ? tick.seam.passPosition : tick.newPosition;
    const armedAudioTracks = readArmedAudioTracks();
    const armedById = new Map<string, string | null>(
        armedAudioTracks.map((track) => [track.id, track.inputId ?? null])
    );

    if (opensPunchIn(current, punchScanBeat)) {
        releaseRemovedOrChangedTracks(armedById);
        return;
    }

    if (!isPunchInAhead(current, punchScanBeat)) {
        if (preparedTrackInputs.size > 0 || failedTrackInputs.size > 0 || armedTrackIds.size > 0) {
            clear();
        }
        return;
    }

    releaseRemovedOrChangedTracks(armedById);
    for (const track of armedAudioTracks) {
        startTrackPreparation(track.id, track.inputId ?? null, runtime.schedulerGeneration);
    }
    reconcileLookaheadArming(runtime, tick, armedAudioTracks, punchScanBeat);
}

function prepareNextLoopPass(): void {
    const current = transportStore.value;
    if (
        !current ||
        !current.isLooping ||
        !isPunchRegionArmed(current) ||
        current.loopEnd <= current.loopStart ||
        current.punchInBeat < current.loopStart ||
        current.punchInBeat >= current.loopEnd
    ) {
        return;
    }
    const generation = schedulerSession.generation;
    for (const track of readArmedAudioTracks()) {
        startTrackPreparation(track.id, track.inputId ?? null, generation);
    }
}

function wasAlreadyNotifiedFailure(trackId: string, inputId: string | null): boolean {
    return failedTrackInputs.get(trackId) === (inputId ?? null);
}

export const punchAudioPrearm = {
    reconcile,
    consumeTrack,
    prepareNextLoopPass,
    wasAlreadyNotifiedFailure,
    clear,
};
