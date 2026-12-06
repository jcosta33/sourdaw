import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { getAllTracks } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    getAudioContext,
    getCompensationDelay,
    openCachedAudioBufferHold,
    startLoopStationCapture,
} from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { DEFAULT_TEMPO_BPM, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getNextLayerId } from '../../repositories/loopStationIdCounter/getNextLayerId';
import { loopStationStore, type LoopSlot } from '../../stores/loopStationStore';

import { loopSlotAudio, type LoopSlotCapture } from './loopSlotAudio';
import { prepareCapturedLoop } from './prepareCapturedLoop';
import { stopSlot } from './stopSlot';
import { triggerSlot } from './triggerSlot';
import { updateLoopSlot } from './updateLoopSlot';

type FirstFrame = Awaited<ReturnType<typeof startLoopStationCapture>['firstFrame']>;

export const beginLoopStationFirstPass = inject({ startCapture: startLoopStationCapture })(
    ({ startCapture }) =>
        function beginLoopStationFirstPass(slot: LoopSlot): void {
            if (loopSlotAudio.has(slot.id)) {
                return;
            }
            const tracks = getAllTracks().filter((track) => track.id === slot.trackId);
            if (tracks.length !== 1 || tracks[0]?.kind !== 'audio' || !tracks[0].armed) {
                notifyUser('Arm an audio track to record a loop.', 'warning');
                return;
            }
            const root = captureProjectRootIdentity();
            const transport = transportStore.value;
            const anchorBeat = transport?.playheadPosition ?? 0;
            const tempo = transport?.tempo ?? DEFAULT_TEMPO_BPM;
            const tempoChanges = tempoMapStore.value?.changes ?? [];
            try {
                const context = getAudioContext();
                const playbackDelay =
                    (context.baseLatency || 0) + (context.outputLatency || 0) + getCompensationDelay(slot.trackId);
                const capture = startCapture({ slotId: slot.id, trackId: slot.trackId, inputId: tracks[0].inputId });
                let firstFrame: FirstFrame | null = null;
                let finishing = false;
                const owner: LoopSlotCapture = {
                    kind: 'capture',
                    dispose: capture.dispose,
                    finish: () => {
                        if (finishing) {
                            return;
                        }
                        finishing = true;
                        updateLoopSlot(slot.id, (current) => ({ ...current, state: 'finishing' }));
                        try {
                            capture.stop();
                        } catch (error) {
                            failCapture(error);
                        }
                    },
                };
                const stillOwnsSlot = () =>
                    loopSlotAudio.get(slot.id) === owner && captureProjectRootIdentity() === root;
                const failCapture = (error: unknown) => {
                    if (stillOwnsSlot()) {
                        stopSlot(slot.id);
                        reportCaptureFailure(error);
                    }
                };
                loopSlotAudio.set(slot.id, owner);
                updateLoopSlot(slot.id, (current) => ({ ...current, state: 'waiting' }));
                void capture.firstFrame.then(
                    (frame) => {
                        if (!stillOwnsSlot()) {
                            return;
                        }
                        firstFrame = frame;
                        if (!finishing) {
                            updateLoopSlot(slot.id, (current) => ({ ...current, state: 'recording' }));
                        }
                    },
                    () => {
                        // The terminal outcome carries the reason admission did not complete.
                    }
                );
                void capture.terminal
                    .then((result) => {
                        if (!stillOwnsSlot()) {
                            return;
                        }
                        if (!finishing || result.kind !== 'completed') {
                            const reason =
                                result.kind === 'failed'
                                    ? result.reason
                                    : 'Loop Station input ended before a complete first pass.';
                            failCapture(new Error(reason));
                            return;
                        }
                        if (
                            getAudioContext() !== context ||
                            context.sampleRate !== result.sampleRate ||
                            result.buffer.sampleRate !== result.sampleRate ||
                            !Number.isSafeInteger(result.sampleZeroContextFrame) ||
                            result.sampleZeroContextFrame < 0 ||
                            (firstFrame !== null &&
                                (firstFrame.sampleZeroContextFrame !== result.sampleZeroContextFrame ||
                                    firstFrame.sampleRate !== result.sampleRate)) ||
                            !getAllTracks().some((track) => track.id === slot.trackId && track.kind === 'audio')
                        ) {
                            failCapture(
                                new Error('Loop Station did not receive PCM from its admitted track and clock.')
                            );
                            return;
                        }
                        const buffer = prepareCapturedLoop({
                            buffer: result.buffer,
                            compensationSeconds: playbackDelay + (result.inputLatencySeconds ?? 0),
                            createBuffer: context.createBuffer.bind(context),
                        });
                        if (!buffer) {
                            failCapture(new Error('Loop Station captured no audio after latency compensation.'));
                            return;
                        }
                        const layerId = getNextLayerId();
                        const cacheHold = openCachedAudioBufferHold();
                        try {
                            cacheHold.retain(layerId);
                            cacheAudioBuffer({ buffer, bufferId: layerId });
                            const lengthBeats =
                                beatAtSecondsFromAnchor(tempoChanges, anchorBeat, buffer.duration, tempo) - anchorBeat;
                            loopSlotAudio.set(slot.id, { kind: 'loop', bufferId: layerId, cacheHold, playing: null });
                            updateLoopSlot(slot.id, (current) => ({
                                ...current,
                                state: 'stopped',
                                audioBufferId: layerId,
                                lengthBeats,
                                layers: [
                                    {
                                        id: layerId,
                                        layerIndex: 0,
                                        recordedAt: new Date().toISOString(),
                                        muted: false,
                                        volume: 1,
                                    },
                                ],
                            }));
                        } catch (error) {
                            cacheHold.release();
                            failCapture(error);
                            return;
                        }
                        triggerSlot(slot.id);
                    })
                    .catch(failCapture);
            } catch (error) {
                reportCaptureFailure(error);
            }
        }
);

function reportCaptureFailure(error: unknown): void {
    logger.error(new Error('Loop Station first-pass capture failed', { cause: error }));
    notifyUser('The loop could not record a complete pass. Check the audio input and record again.', 'error');
}
