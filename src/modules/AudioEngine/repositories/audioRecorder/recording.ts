/**
 * Audio recording — start/stop microphone recording via AudioWorklet + SAB.
 *
 * Replaces the deprecated ScriptProcessorNode pipeline:
 *
 *   OLD: ScriptProcessorNode on the main thread → copies every 4096-sample block
 *        into a growing rawChunks array → concatenates on stop (UI freeze).
 *
 *   NEW: AudioWorkletNode ('recording-processor') writes 128-sample blocks into
 *        a SharedArrayBuffer ring on the audio thread (zero IPC, zero allocs).
 *        A background OPFS Worker drains the ring to a temp file every 50 ms,
 *        keeping main-thread memory flat during capture. On stop the main thread
 *        fills the playback AudioBuffer from the finalized PCM in windows.
 *
 * The processor must be registered in createWebAudioEngine.initialize() before
 * the first call to startAudioRecording.
 */

import { RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';

import { recordingMetaFileName, recordingPcmFileName } from '../../models/RecordingRecovery';
import { AudioEngineToken } from '../../stores/audioEngineToken';
import { audioRecordingStore } from '../../stores/audioRecordingStore';

import { acquireRecordingTakeLock } from './acquireRecordingTakeLock';
import { acquireSharedMediaStream } from './acquireSharedMediaStream';
import { cleanupRecordingNode } from './cleanupRecordingNode';
import { promotePreparedRecordingSession } from './promotePreparedRecordingSession';
import {
    activeSessions,
    preparedSessions,
    recordingLifecycleState,
    SAB_BYTES,
    type RecordingSession,
    type RecordingTerminalCallback,
} from './recordingSession';
import { releasePreparedAudioRecording } from './releasePreparedAudioRecording';
import { releaseSharedMediaStream } from './releaseSharedMediaStream';
import { resolveRecordingCaptureFormat } from './resolveRecordingCaptureFormat';
import { resolveRecordingInputSpec } from './resolveRecordingInputSpec';
import { sweepAbandonedRecordingTempFilesOnce } from './sweepAbandonedRecordingTempFiles';
import { waitForRecordingSessions } from './waitForRecordingSessions';
import {
    wireRecordingSessionHandlers,
    type RecordingCaptureClockObserver,
} from './wireRecordingSessionHandlers';
import { writeRecordingTakeMetadata } from './writeRecordingTakeMetadata';

export { audioRecordingStore };
export type { AudioRecordingState } from '../../stores/audioRecordingStore';

type StartAudioRecording = (
    trackId: string,
    onTerminal: RecordingTerminalCallback,
    inputId?: string | null,
    onCaptureClock?: RecordingCaptureClockObserver
) => Promise<boolean>;

export const startAudioRecording: StartAudioRecording = inject({ audioEngine: AudioEngineToken, logger })(
    ({ audioEngine, logger }) =>
        async function startAudioRecording(
            trackId: string,
            onTerminal: RecordingTerminalCallback,
            inputId: string | null = null,
            onCaptureClock?: RecordingCaptureClockObserver
        ): Promise<boolean> {
            // One-time maintenance on the repository's first use: temp files a
            // crashed previous run left behind have no session to settle them.
            sweepAbandonedRecordingTempFilesOnce();
            const startGeneration = recordingLifecycleState.startGeneration;
            let mediaStream: MediaStream | null = null;
            let sourceNode: MediaStreamAudioSourceNode | null = null;
            let recordingNode: AudioWorkletNode | null = null;
            let recordingWorker: Worker | null = null;
            let registeredSession: RecordingSession | null = null;
            let releaseTakeLock: (() => Promise<void>) | null = null;
            let takeId: string | null = null;
            let metadataWritten = false;
            try {
                const currentSession = activeSessions.get(trackId);
                if (currentSession?.status === 'stopping') {
                    await waitForRecordingSessions(new Set([trackId]));
                    if (startGeneration !== recordingLifecycleState.startGeneration) {
                        return false;
                    }
                }
                if (activeSessions.has(trackId)) {
                    logger.warn(`[startAudioRecording] Track ${trackId} is already recording.`);
                    return false;
                }

                const hasBrowserStopClock = onCaptureClock?.hasBrowserStopClock;
                const { inputKey, audioConstraints, channelMode } = resolveRecordingInputSpec(
                    inputId,
                    hasBrowserStopClock ? { trackStopPrefix: true } : undefined
                );

                const candidatePrepared = preparedSessions.get(trackId);
                if (candidatePrepared) {
                    const isHealthyMatch =
                        candidatePrepared.inputKey === inputKey &&
                        (candidatePrepared.status === 'preparing' ||
                            candidatePrepared.status === 'ready' ||
                            candidatePrepared.status === 'armed');
                    if (!isHealthyMatch) {
                        releasePreparedAudioRecording(trackId);
                    } else {
                        return await promotePreparedRecordingSession({
                            candidatePrepared,
                            trackId,
                            startGeneration,
                            onTerminal,
                            onCaptureClock,
                            ctx: audioEngine.context,
                            hasBrowserStopClock,
                            log: logger,
                        });
                    }
                }

                mediaStream = await acquireSharedMediaStream(audioConstraints);
                if (startGeneration !== recordingLifecycleState.startGeneration || activeSessions.has(trackId)) {
                    releaseSharedMediaStream(mediaStream);
                    mediaStream = null;
                    return false;
                }
                const { captureChannelCount, nodeChannelCount, inputChannel } = resolveRecordingCaptureFormat(
                    channelMode,
                    mediaStream
                );
                const ctx = audioEngine.context;
                sourceNode = ctx.createMediaStreamSource(mediaStream);

                // Capture only: the session source feeds the recording worklet
                // and never the audible strip. Listening edges belong to the
                // input-monitoring repository, which respects the track's
                // monitoring mode; connecting here would monitor Off tracks
                // and double On tracks (issue #3688).

                const sab = new SharedArrayBuffer(SAB_BYTES);
                recordingNode = new AudioWorkletNode(ctx, 'recording-processor', {
                    numberOfInputs: 1,
                    numberOfOutputs: 0,
                    channelCount: nodeChannelCount,
                    channelCountMode: 'explicit',
                    channelInterpretation: 'discrete',
                });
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
                if (hasBrowserStopClock) {
                    workletInit.trackStopPrefix = true;
                }
                recordingNode.port.postMessage(workletInit);
                sourceNode.connect(recordingNode);

                // The main thread mints the take id and temp file name: settlement
                // must be able to remove the entry on every path, including a
                // worker crash that arrives before the worker has said anything.
                takeId = crypto.randomUUID();
                const tempFile = recordingPcmFileName(takeId);
                releaseTakeLock = await acquireRecordingTakeLock(takeId);
                if (startGeneration !== recordingLifecycleState.startGeneration || activeSessions.has(trackId)) {
                    await releaseTakeLock();
                    releaseTakeLock = null;
                    recordingNode.disconnect();
                    sourceNode.disconnect();
                    releaseSharedMediaStream(mediaStream);
                    mediaStream = null;
                    return false;
                }
                const recoveryMetadata = onCaptureClock?.recoveryMetadata;
                if (recoveryMetadata) {
                    await writeRecordingTakeMetadata({
                        version: 1,
                        takeId,
                        tempFile,
                        projectId: recoveryMetadata.projectId,
                        trackId,
                        trackName: recoveryMetadata.trackName,
                        startBeat: recoveryMetadata.startBeat,
                        sampleRate: ctx.sampleRate,
                        channelCount: captureChannelCount,
                        latencySeconds: recoveryMetadata.latencySeconds,
                        startedAtMs: recoveryMetadata.startedAtMs ?? Date.now(),
                        source: 'arrangement',
                    });
                    metadataWritten = true;
                    if (startGeneration !== recordingLifecycleState.startGeneration || activeSessions.has(trackId)) {
                        await cleanupAbortedRecoveryMetadata(takeId, releaseTakeLock);
                        metadataWritten = false;
                        releaseTakeLock = null;
                        recordingNode.disconnect();
                        sourceNode.disconnect();
                        releaseSharedMediaStream(mediaStream);
                        mediaStream = null;
                        return false;
                    }
                }

                recordingWorker = new Worker(new URL('../../workers/recordingWorker.ts', import.meta.url), {
                    type: 'module',
                });
                const readyRecordingNode = recordingNode;
                const readyRecordingWorker = recordingWorker;

                const session: RecordingSession = {
                    trackId,
                    mediaStream,
                    sourceNode,
                    recordingNode: readyRecordingNode,
                    recordingWorker: readyRecordingWorker,
                    captureSampleRate: ctx.sampleRate,
                    channelCount: captureChannelCount,
                    status: 'starting',
                    onTerminal,
                    stopFlushTimer: null,
                    producerStopFrameCount: null,
                    tempFile,
                    releaseTakeLock,
                };
                if (hasBrowserStopClock) {
                    session.manualStop = { context: ctx, hasBrowserClock: hasBrowserStopClock };
                }
                registeredSession = session;
                activeSessions.set(trackId, session);
                const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
                wireRecordingSessionHandlers({
                    trackId,
                    session,
                    readyRecordingNode,
                    readyRecordingWorker,
                    control,
                    ctx,
                    onCaptureClock,
                    log: logger,
                });

                recordingWorker.postMessage({
                    type: 'init',
                    sab,
                    sampleRate: ctx.sampleRate,
                    tempFile,
                    channelCount: captureChannelCount,
                });

                return true;
            } catch (error) {
                const sessionWasRegistered =
                    registeredSession !== null && activeSessions.get(trackId) === registeredSession;
                if (registeredSession) {
                    registeredSession.onTerminal = null;
                    cleanupRecordingNode({ expectedSession: registeredSession, trackId });
                }
                if (!sessionWasRegistered && mediaStream) {
                    recordingWorker?.terminate();
                    recordingNode?.disconnect();
                    sourceNode?.disconnect();
                    releaseSharedMediaStream(mediaStream);
                }
                if (!sessionWasRegistered) {
                    await cleanupFailedStart({ takeId, metadataWritten, releaseTakeLock });
                }
                throw new Error(`Failed to start recording on track ${trackId}`, { cause: error });
            }
        }
);

function isNotFoundError(error: unknown): boolean {
    if (error instanceof Error) {
        return error.name === 'NotFoundError';
    }
    if (typeof error === 'object' && error !== null) {
        return Reflect.get(error, 'name') === 'NotFoundError';
    }
    return false;
}

async function cleanupFailedStart(input: {
    takeId: string | null;
    metadataWritten: boolean;
    releaseTakeLock: (() => Promise<void>) | null;
}): Promise<void> {
    const { takeId, metadataWritten, releaseTakeLock } = input;
    if (!releaseTakeLock) {
        return;
    }
    if (metadataWritten && takeId !== null) {
        await cleanupAbortedRecoveryMetadata(takeId, releaseTakeLock);
        return;
    }
    await releaseTakeLock().catch((releaseError: unknown) => {
        logger.debug('Failed to release recording take lock after start failure', releaseError);
    });
}

async function cleanupAbortedRecoveryMetadata(takeId: string, releaseTakeLock: () => Promise<void>): Promise<void> {
    const storage: Partial<StorageManager> | undefined =
        typeof navigator === 'undefined' ? undefined : navigator.storage;
    try {
        if (storage && typeof storage.getDirectory === 'function') {
            const root = await storage.getDirectory();
            await root.removeEntry(recordingMetaFileName(takeId));
        }
    } catch (error: unknown) {
        if (!isNotFoundError(error)) {
            logger.debug(`Aborted recording metadata for ${takeId} could not be removed`, error);
        }
    } finally {
        await releaseTakeLock().catch((releaseError: unknown) => {
            logger.debug('Failed to release recording take lock after aborted start', releaseError);
        });
    }
}
