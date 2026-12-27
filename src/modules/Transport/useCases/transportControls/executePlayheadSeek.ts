import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import {
    AudioEngineToken,
    type readAudioEngine,
    repositionNativeLiveGraphSession,
    stopAllScheduled,
} from '#/modules/AudioEngine/useCases';
import { resetMidiState } from '#/modules/MIDI/useCases';

import { getTempoAtBeat } from '../../models/TempoMap';
import { getTransportState } from '../../repositories/transport/getTransportState';
import { updateTransportState } from '../../repositories/transport/updateTransportState';
import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { playheadSeekRequestRef } from '../../stores/playheadSeekRequestRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { advanceSchedulerDiscontinuityEpoch } from '../playheadScheduler/advanceSchedulerDiscontinuityEpoch';
import { schedulerSession } from '../playheadScheduler/schedulerSession';
import { startPlayheadScheduler } from '../playheadScheduler/startPlayheadScheduler';
import { stopPlayheadScheduler } from '../playheadScheduler/stopPlayheadScheduler';
import { secondsBetweenBeats } from '../secondsBetweenBeats';

import { panicYeastRuntime } from './panicYeastRuntime';
import { recordingLifecycle } from './recordingLifecycle';
import { stopActiveRecording } from './stopActiveRecording';

// Pending seeks share their admitted transport owner. A seek's own restart
// advances that owner's generation, while only the newest request may publish
// after a recording flush.
let seekOwner: SeekOwner | null = null;

// #3101: the scheduler restarts at the target beat, and until now nothing
// told the engine, which kept rolling from wherever it already was. Locating
// one transport and not the other is only inaudible while the native
// topology carries no clips; the moment it does, a seek would leave the two
// playing different parts of the arrangement at once.
//
// A locate on the live session rather than a fresh one. The engine's loop
// region and transport maps are installed and survive a reposition, so
// re-sending the topology to reach a new position would buy nothing and cost
// a stop/start edge through a transport that never stopped — see
// `repositionNativeLiveGraphSession` for the engine laws that hold it up.
//
// Only while playing. A seek with the transport parked writes nothing: a
// parked engine renders no frame and its playhead feed is closed, so its
// position is neither heard nor read, and the next play re-sends the
// position it starts from. The gesture that most often seeks — dragging the
// playhead across the ruler with the transport stopped — therefore costs the
// bridge nothing at all.
//
// Sent from the seek itself rather than from its `finishSeek`, which runs
// behind the recording flush: the session applies its commands in arrival
// order, so a stop or a pause landing during that flush must queue *behind*
// this locate and win. Deferred, it would instead be admitted after the stop
// and set a parked engine rolling again at the seek target.
//
// Fired rather than awaited, as every other transport gesture fires its
// native command: Web Audio is the audible path, so nothing about seeking
// waits on the engine, and a session that never started declines — the
// ordinary browser-build answer.
function repositionNativeSessionOnSeek(targetBeat: number, tempo: number): void {
    Promise.resolve(
        repositionNativeLiveGraphSession({
            positionSeconds: secondsBetweenBeats(tempoMapStore.value?.changes ?? [], 0, targetBeat, tempo),
        })
    ).catch((error: unknown) => {
        logger.warn(new Error('Native live graph session failed to reposition on seek', { cause: error }));
    });
}

type SeekOwner = { generation: number };

type PendingSeek = {
    request: number;
    owner: SeekOwner;
    wasPlaying: boolean;
    targetBeat: number;
};

type SeekEngine = Pick<ReturnType<typeof readAudioEngine>, 'setTransportInfo'>;

function claimSeekOwner(): SeekOwner {
    if (seekOwner?.generation !== schedulerSession.generation) {
        seekOwner = { generation: schedulerSession.generation };
    }
    return seekOwner;
}

// A parked seek tells the engine where the transport now stands, since no
// scheduler restart will.
function publishParkedPosition(engine: SeekEngine, targetBeat: number): void {
    const currentState = getTransportState();
    if (!currentState) {
        return;
    }
    const changes = tempoMapStore.value?.changes ?? [];
    const positionSeconds = secondsBetweenBeats(changes, 0, targetBeat, currentState.tempo);
    const tempo = getTempoAtBeat(changes, targetBeat, currentState.tempo);
    engine.setTransportInfo(
        targetBeat,
        positionSeconds,
        tempo,
        false,
        currentState.loopStart,
        currentState.loopEnd,
        currentState.isLooping
    );
}

function finishSeek(engine: SeekEngine, { request, owner, wasPlaying, targetBeat }: PendingSeek): Promise<boolean> {
    // Stop/Play and Stop/Record claim a new generation even while the
    // successor is held before its worker starts. A late flush owns none
    // of that session's teardown, position or restart.
    if (schedulerSession.generation !== owner.generation || request !== playheadSeekRequestRef.current) {
        return Promise.resolve(false);
    }

    advanceSchedulerDiscontinuityEpoch();
    const yeastPanic = panicYeastRuntime();
    if (wasPlaying) {
        stopPlayheadScheduler();
        stopAllScheduled();
        resetMidiState();
    }

    updateTransportState({ playheadPosition: targetBeat });
    playheadPositionRef.current = targetBeat;
    // The store position above is a fresh epoch — the new roll's origin if
    // playback resumes below, the parked position otherwise — so the dead
    // roll's wrap count dies with it. The restart branch re-zeros beside
    // its own clock anchor; the parked branch leaves the count matching
    // the epoch it just wrote.
    playheadWrapCountRef.current = 0;

    // Resume only playback after a seek. We deliberately do not re-arm
    // recording here: `stopPlayheadScheduler` already flushed the recorded
    // automation segment up to the seek point (via `stopAutomationRecording`),
    // and re-starting the scheduler re-arms a fresh automation session for the
    // remainder. Recording stays committed/closed so the lane is split at the
    // seek rather than re-armed on every jump.
    // Gate the restart on live state, not the `wasPlaying` captured before
    // the recording flush await. A stop/pause landing during the flush wins;
    // do not resurrect the scheduler for a transport that is no longer
    // playing.
    if (wasPlaying && getTransportState()?.isPlaying === true) {
        startPlayheadScheduler();
    } else {
        publishParkedPosition(engine, targetBeat);
    }

    const completedGeneration = schedulerSession.generation;
    owner.generation = completedGeneration;
    return yeastPanic.then(
        () => request === playheadSeekRequestRef.current && completedGeneration === schedulerSession.generation
    );
}

function toRecordingTeardownError(error: unknown): Error {
    if (error instanceof Error) {
        return error;
    }
    return new Error('Recording teardown failed before playhead seek', { cause: error });
}

function startRecordingTeardown(): Promise<void> {
    try {
        return Promise.resolve(stopActiveRecording());
    } catch (error: unknown) {
        return Promise.reject(toRecordingTeardownError(error));
    }
}

export const executePlayheadSeek = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function executePlayheadSeek(beat: number): Promise<boolean> {
            audioEngine.beginAudioPreviewIntent().release();
            const request = ++playheadSeekRequestRef.current;
            const state = getTransportState();
            if (!state) {
                return Promise.resolve(false);
            }

            const seek: PendingSeek = {
                request,
                owner: claimSeekOwner(),
                wasPlaying: state.isPlaying,
                targetBeat: Math.max(0, beat),
            };

            // Only while playing; see `repositionNativeSessionOnSeek`.
            if (seek.wasPlaying) {
                repositionNativeSessionOnSeek(seek.targetBeat, state.tempo);
            }

            // A start that is armed but not yet recording must fall through to the
            // teardown too. During a count-in `isRecording` is still false, and the
            // armed wake holds the beat the count-in counted to — left alive it would
            // open the take back there after the seek moved the playhead on. Pause and
            // stop cancel the same trap through `stopActiveRecording`, so the seek
            // routes through it as well, inheriting this path's ordering: the armed
            // start is dead before the seek commits its beat.
            if (!state.isRecording && !recordingLifecycle.hasPendingRecordingStart()) {
                return finishSeek(audioEngine, seek);
            }

            // The recorder flush runs while the engine is still live. A failed flush
            // does not strand the transport at the old position, but the returned
            // promise still rejects after the seek so runtime receipts report a warning.
            return startRecordingTeardown().then(
                () => finishSeek(audioEngine, seek),
                async (recordingError: unknown) => {
                    try {
                        await finishSeek(audioEngine, seek);
                    } catch (seekError: unknown) {
                        throw new AggregateError(
                            [recordingError, seekError],
                            'Recording teardown and playhead seek failed',
                            { cause: seekError }
                        );
                    }
                    throw recordingError;
                }
            );
        }
);
