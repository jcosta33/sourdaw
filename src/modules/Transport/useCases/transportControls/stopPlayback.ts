import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { batchStoreUpdates } from '#/infra/store/createStore';
import {
    AudioEngineToken,
    type readAudioEngine,
    stopAllScheduled,
    stopNativeLiveGraphSession,
} from '#/modules/AudioEngine/useCases';
import { resetMidiState } from '#/modules/MIDI/useCases';

import { getTempoAtBeat } from '../../models/TempoMap';
import { getTransportState } from '../../repositories/transport/getTransportState';
import { updateTransportState } from '../../repositories/transport/updateTransportState';
import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { stopPlayheadScheduler } from '../playheadScheduler/stopPlayheadScheduler';
import { secondsBetweenBeats } from '../secondsBetweenBeats';

import { captureManualRecordingEnd, type ManualRecordingGesture } from './captureManualRecordingEnd';
import { panicYeastRuntime } from './panicYeastRuntime';
import { stopActiveRecording } from './stopActiveRecording';

function captureTeardown(teardown: () => void | Promise<void>): Promise<void> {
    try {
        return Promise.resolve(teardown());
    } catch (error) {
        const failure = error instanceof Error ? error : new Error('Runtime teardown failed', { cause: error });
        return Promise.reject(failure);
    }
}

function haltTransport(
    engine: Pick<ReturnType<typeof readAudioEngine>, 'setTransportInfo'>,
    recordingEnd: ManualRecordingGesture
): Promise<void> {
    // Runtime recording can still be flushing after transport state turns false,
    // and this also cancels a pending count-in.
    const recordingFlush = captureTeardown(() => stopActiveRecording(undefined, recordingEnd));
    const state = getTransportState();
    if (!state) {
        return recordingFlush;
    }

    // §8.7 / N5 — Spacebar stop used to flip `isRecording: false` directly,
    // which bypassed `stopAudioRecording` + `stopRecording`: the media
    // recorder kept capturing, the audio buffer never flushed, and the clip
    // stayed empty. Route through `stopActiveRecording` so the recording
    // pipeline commits the buffer to the clip before we halt the transport.
    const yeastTeardown = captureTeardown(panicYeastRuntime);
    stopPlayheadScheduler();
    stopAllScheduled();
    resetMidiState();

    let playheadPosition = 0;
    if (state.loopEnd > state.loopStart) {
        playheadPosition = state.loopStart;

        // Optional DAW standard UX: if already stopped at the loop start, double-stopping jumps to 0
        if (!state.isPlaying && state.playheadPosition === state.loopStart) {
            playheadPosition = 0;
        }
    }

    // D3.c.4a (#3066): the native engine holds its own `is_playing`, so a stop
    // it never hears leaves it running the topology forever. A session that
    // never started declines, which is the ordinary browser-build answer.
    const changes = tempoMapStore.value?.changes ?? [];
    const positionSeconds = secondsBetweenBeats(changes, 0, playheadPosition, state.tempo);
    Promise.resolve(
        stopNativeLiveGraphSession({
            positionSeconds,
        })
    ).catch((error: unknown) => {
        logger.warn(new Error('Native live graph session failed to stop', { cause: error }));
    });

    const tempo = getTempoAtBeat(changes, playheadPosition, state.tempo);
    engine.setTransportInfo(
        playheadPosition,
        positionSeconds,
        tempo,
        false,
        state.loopStart,
        state.loopEnd,
        state.isLooping
    );

    const current = getTransportState();
    if (current && (current.isPlaying || current.isRecording || current.playheadPosition !== playheadPosition)) {
        updateTransportState({ isPlaying: false, isRecording: false, playheadPosition });
    }
    playheadPositionRef.current = playheadPosition;
    // Same law as pause: the resting epoch above ends the counted roll, and a
    // parked capture reads the store, never the count.
    playheadWrapCountRef.current = 0;
    return Promise.all([recordingFlush, yeastTeardown]).then(() => undefined);
}

/**
 * A Stop that changes transport state is one publication. Stopping from a recording
 * clears `isRecording` inside `stopActiveRecording` and `isPlaying` below, so
 * subscribers would otherwise see a rolling, not-recording transport in
 * between — the one state in which an armed Auto track is not heard — and
 * close and reopen its monitor edge. Notifications are held to the end of the
 * synchronous teardown and each store notifies once with its final value.
 */
export const stopPlayback = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function stopPlayback(): Promise<void> {
            const recordingEnd = getTransportState()?.isRecording ? captureManualRecordingEnd() : undefined;
            audioEngine.beginAudioPreviewIntent().release();
            return batchStoreUpdates(() => haltTransport(audioEngine, recordingEnd));
        }
);
