import { RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';

import { recordingPcmFileName } from '../../models/RecordingRecovery';
import { AudioEngineToken } from '../../stores/audioEngineToken';

import { acquireRecordingTakeLock } from './acquireRecordingTakeLock';
import { acquireSharedMediaStream } from './acquireSharedMediaStream';
import {
    preparedSessions,
    SAB_BYTES,
    type PreparedRecordingSession,
} from './recordingSession';
import { releasePreparedAudioRecording } from './releasePreparedAudioRecording';
import { releaseSharedMediaStream } from './releaseSharedMediaStream';
import { resolveRecordingCaptureFormat } from './resolveRecordingCaptureFormat';
import { resolveRecordingInputSpec } from './resolveRecordingInputSpec';
import { retirePreparedRecordingSession } from './retirePreparedRecordingSession';
import { sweepAbandonedRecordingTempFilesOnce } from './sweepAbandonedRecordingTempFiles';

type PrepareAudioRecording = (
    trackId: string,
    inputId?: string | null,
    options?: { trackStopPrefix?: true }
) => Promise<boolean>;

type WorkerPrepMessage = { type: 'ready' } | { type: 'error'; message: string };

export const prepareAudioRecording: PrepareAudioRecording = inject({ audioEngine: AudioEngineToken, logger })(
    ({ audioEngine, logger }) =>
        function prepareAudioRecording(
            trackId: string,
            inputId: string | null = null,
            options?: { trackStopPrefix?: true }
        ): Promise<boolean> {
            sweepAbandonedRecordingTempFilesOnce();
            const { inputKey, audioConstraints, channelMode } = resolveRecordingInputSpec(inputId, options);
            const existing = preparedSessions.get(trackId);
            if (existing) {
                if (
                    existing.inputKey === inputKey &&
                    (existing.status === 'preparing' || existing.status === 'ready' || existing.status === 'armed')
                ) {
                    return existing.readyPromise.then((session) => session !== null);
                }
                releasePreparedAudioRecording(trackId);
            }

            const readyResolvers = Promise.withResolvers<PreparedRecordingSession | null>();
            const prepared: PreparedRecordingSession = {
                trackId,
                inputKey,
                status: 'preparing',
                mediaStream: null,
                sourceNode: null,
                recordingNode: null,
                recordingWorker: null,
                sab: null,
                control: null,
                captureSampleRate: audioEngine.context.sampleRate,
                channelCount: 1,
                takeId: null,
                tempFile: null,
                releaseTakeLock: null,
                armedStartFrame: null,
                workerReady: false,
                readyPromise: readyResolvers.promise,
                error: null,
                claimed: false,
                resolveReady: (session) => {
                    prepared.resolveReady = undefined;
                    readyResolvers.resolve(session);
                },
            };
            preparedSessions.set(trackId, prepared);

            function isStillOwned(): boolean {
                return (
                    (preparedSessions.get(trackId) === prepared || prepared.claimed === true) &&
                    prepared.status !== 'cancelled'
                );
            }

            void (async () => {
                try {
                    const mediaStream = await acquireSharedMediaStream(audioConstraints);
                    if (!isStillOwned()) {
                        releaseSharedMediaStream(mediaStream);
                        retirePreparedRecordingSession(prepared);
                        return;
                    }
                    prepared.mediaStream = mediaStream;

                    const { captureChannelCount, nodeChannelCount, inputChannel } = resolveRecordingCaptureFormat(
                        channelMode,
                        mediaStream
                    );
                    const ctx = audioEngine.context;
                    prepared.captureSampleRate = ctx.sampleRate;
                    prepared.channelCount = captureChannelCount;

                    const sourceNode = ctx.createMediaStreamSource(mediaStream);
                    prepared.sourceNode = sourceNode;

                    const sab = new SharedArrayBuffer(SAB_BYTES);
                    prepared.sab = sab;
                    prepared.control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);

                    const recordingNode = new AudioWorkletNode(ctx, 'recording-processor', {
                        numberOfInputs: 1,
                        numberOfOutputs: 0,
                        channelCount: nodeChannelCount,
                        channelCountMode: 'explicit',
                        channelInterpretation: 'discrete',
                    });
                    prepared.recordingNode = recordingNode;

                    const workletInit: {
                        type: 'init';
                        sab: SharedArrayBuffer;
                        channelCount: 1 | 2;
                        inputChannel?: 1;
                        trackStopPrefix?: true;
                    } = {
                        type: 'init',
                        sab,
                        channelCount: captureChannelCount,
                    };
                    if (inputChannel === 1) {
                        workletInit.inputChannel = 1;
                    }
                    if (options?.trackStopPrefix) {
                        workletInit.trackStopPrefix = true;
                    }
                    recordingNode.port.postMessage(workletInit);
                    sourceNode.connect(recordingNode);

                    const takeId = crypto.randomUUID();
                    const tempFile = recordingPcmFileName(takeId);
                    prepared.takeId = takeId;
                    prepared.tempFile = tempFile;

                    const releaseTakeLock = await acquireRecordingTakeLock(takeId);
                    if (!isStillOwned()) {
                        await releaseTakeLock().catch((releaseError: unknown) => {
                            logger.debug('Failed to release prepared recording take lock after cancellation', releaseError);
                        });
                        retirePreparedRecordingSession(prepared);
                        return;
                    }
                    prepared.releaseTakeLock = releaseTakeLock;

                    const recordingWorker = new Worker(new URL('../../workers/recordingWorker.ts', import.meta.url), {
                        type: 'module',
                    });
                    prepared.recordingWorker = recordingWorker;

                    const workerReady = Promise.withResolvers<void>();
                    recordingWorker.onmessage = ({ data }: MessageEvent): void => {
                        const msg = data as WorkerPrepMessage;
                        if (msg.type === 'ready') {
                            if (!isStillOwned()) {
                                workerReady.resolve();
                                return;
                            }
                            prepared.workerReady = true;
                            if (prepared.armedStartFrame !== null) {
                                prepared.status = 'armed';
                                recordingNode.port.postMessage({
                                    type: 'start',
                                    startFrame: prepared.armedStartFrame,
                                    allowLateStart: true,
                                });
                                recordingWorker.postMessage({ type: 'start' });
                            } else {
                                prepared.status = 'ready';
                            }
                            workerReady.resolve();
                            return;
                        }
                        if (msg.type === 'error') {
                            const err = new Error(`Recording worker error on track ${trackId}: ${msg.message}`);
                            if (!prepared.workerReady) {
                                workerReady.reject(err);
                                return;
                            }
                            logger.error(err);
                            prepared.error = err;
                            prepared.status = 'failed';
                            if (preparedSessions.get(trackId) === prepared) {
                                preparedSessions.delete(trackId);
                            }
                            retirePreparedRecordingSession(prepared);
                        }
                    };
                    recordingWorker.onerror = (event): void => {
                        const err = new Error(`Recording worker crashed on track ${trackId}`, { cause: event });
                        if (!prepared.workerReady) {
                            workerReady.reject(err);
                            return;
                        }
                        logger.error(err);
                        prepared.error = err;
                        prepared.status = 'failed';
                        if (preparedSessions.get(trackId) === prepared) {
                            preparedSessions.delete(trackId);
                        }
                        retirePreparedRecordingSession(prepared);
                    };

                    recordingWorker.postMessage({
                        type: 'init',
                        sab,
                        sampleRate: ctx.sampleRate,
                        tempFile,
                        channelCount: captureChannelCount,
                    });

                    await workerReady.promise;
                    if (!isStillOwned()) {
                        retirePreparedRecordingSession(prepared);
                        return;
                    }
                    prepared.resolveReady = undefined;
                    readyResolvers.resolve(prepared);
                } catch (error) {
                    if (!isStillOwned()) {
                        retirePreparedRecordingSession(prepared);
                        return;
                    }
                    const failure = error instanceof Error ? error : new Error(String(error));
                    prepared.error = failure;
                    prepared.status = 'failed';
                    if (preparedSessions.get(trackId) === prepared) {
                        preparedSessions.delete(trackId);
                    }
                    retirePreparedRecordingSession(prepared);
                    prepared.resolveReady = undefined;
                    readyResolvers.reject(failure);
                }
            })();

            return prepared.readyPromise.then((session) => session !== null);
        }
);
