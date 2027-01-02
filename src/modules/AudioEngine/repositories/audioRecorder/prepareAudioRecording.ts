import { RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';

import { type AudioInputChannelMode } from '../../models/AudioInputSelection';
import { recordingPcmFileName } from '../../models/RecordingRecovery';
import { AudioEngineToken } from '../../stores/audioEngineToken';

import { acquireRecordingTakeLock } from './acquireRecordingTakeLock';
import { acquireSharedMediaStream } from './acquireSharedMediaStream';
import {
    preparedSessions,
    recordingLifecycleState,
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

type WorkerPrepMessage =
    { type: 'ready' } | { type: 'partial'; reason?: string; message?: string } | { type: 'error'; message: string };

function isPreparedSessionOwned(prepared: PreparedRecordingSession, trackId: string): boolean {
    const inMap = preparedSessions.get(trackId) === prepared;
    const claimedInCurrentGeneration =
        prepared.claimed === true && prepared.claimedStartGeneration === recordingLifecycleState.startGeneration;
    return (inMap || claimedInCurrentGeneration) && prepared.status !== 'cancelled';
}

function createPreparedSessionRecord(input: {
    trackId: string;
    inputKey: string;
    sampleRate: number;
    graphReadyResolvers: PromiseWithResolvers<PreparedRecordingSession | null>;
    readyResolvers: PromiseWithResolvers<PreparedRecordingSession | null>;
}): PreparedRecordingSession {
    const { trackId, inputKey, sampleRate, graphReadyResolvers, readyResolvers } = input;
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
        captureSampleRate: sampleRate,
        channelCount: 1,
        takeId: null,
        tempFile: null,
        releaseTakeLock: null,
        armedStartFrame: null,
        workerReady: false,
        graphReadyPromise: graphReadyResolvers.promise,
        readyPromise: readyResolvers.promise,
        error: null,
        claimed: false,
        resolveGraphReady: (session) => {
            prepared.resolveGraphReady = undefined;
            graphReadyResolvers.resolve(session);
        },
        resolveReady: (session) => {
            prepared.resolveReady = undefined;
            readyResolvers.resolve(session);
        },
    };
    return prepared;
}

function initializePreparedAudioGraph(input: {
    prepared: PreparedRecordingSession;
    ctx: AudioContext;
    mediaStream: MediaStream;
    channelMode: AudioInputChannelMode;
    trackStopPrefix: boolean;
}): { sab: SharedArrayBuffer; recordingNode: AudioWorkletNode; captureChannelCount: 1 | 2 } {
    const { prepared, ctx, mediaStream, channelMode, trackStopPrefix } = input;
    const { captureChannelCount, nodeChannelCount, inputChannel } = resolveRecordingCaptureFormat(
        channelMode,
        mediaStream
    );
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
    if (trackStopPrefix) {
        workletInit.trackStopPrefix = true;
    }
    recordingNode.port.postMessage(workletInit);
    sourceNode.connect(recordingNode);
    return { sab, recordingNode, captureChannelCount };
}

function failPreparedSession(
    prepared: PreparedRecordingSession,
    trackId: string,
    err: Error,
    log: typeof logger
): void {
    log.error(err);
    prepared.error = err;
    prepared.status = 'failed';
    if (preparedSessions.get(trackId) === prepared) {
        preparedSessions.delete(trackId);
    }
    retirePreparedRecordingSession(prepared);
}

function handlePreparedWorkerReady(
    prepared: PreparedRecordingSession,
    trackId: string,
    recordingNode: AudioWorkletNode,
    recordingWorker: Worker
): void {
    if (prepared.handedOff || !isPreparedSessionOwned(prepared, trackId)) {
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
        return;
    }
    prepared.status = 'ready';
}

function awaitPreparedWorkerReady(input: {
    prepared: PreparedRecordingSession;
    trackId: string;
    recordingNode: AudioWorkletNode;
    sab: SharedArrayBuffer;
    sampleRate: number;
    tempFile: string;
    captureChannelCount: 1 | 2;
    onGraphReady: () => void;
    log: typeof logger;
}): Promise<void> {
    const { prepared, trackId, recordingNode, sab, sampleRate, tempFile, captureChannelCount, onGraphReady, log } =
        input;
    const recordingWorker = new Worker(new URL('../../workers/recordingWorker.ts', import.meta.url), {
        type: 'module',
    });
    prepared.recordingWorker = recordingWorker;

    const workerReady = Promise.withResolvers<void>();
    function prepOnMessage(event: MessageEvent): void {
        if (prepared.handedOff) {
            if (recordingWorker.onmessage && recordingWorker.onmessage !== prepOnMessage) {
                recordingWorker.onmessage(event);
            }
            return;
        }
        const msg = event.data as WorkerPrepMessage;
        if (msg.type === 'ready') {
            handlePreparedWorkerReady(prepared, trackId, recordingNode, recordingWorker);
            workerReady.resolve();
            return;
        }
        const detail = msg.type === 'partial' ? (msg.message ?? msg.reason ?? 'partial write') : msg.message;
        const err = new Error(`Recording worker ${msg.type} on track ${trackId}: ${detail}`);
        if (!prepared.workerReady) {
            workerReady.reject(err);
            return;
        }
        failPreparedSession(prepared, trackId, err, log);
    }
    function prepOnError(event: ErrorEvent): void {
        if (prepared.handedOff) {
            if (recordingWorker.onerror && recordingWorker.onerror !== prepOnError) {
                recordingWorker.onerror(event);
            }
            return;
        }
        const err = new Error(`Recording worker crashed on track ${trackId}`, { cause: event });
        if (!prepared.workerReady) {
            workerReady.reject(err);
            return;
        }
        failPreparedSession(prepared, trackId, err, log);
    }
    recordingWorker.onmessage = prepOnMessage;
    recordingWorker.onerror = prepOnError;
    recordingWorker.postMessage({ type: 'init', sab, sampleRate, tempFile, channelCount: captureChannelCount });
    onGraphReady();
    return workerReady.promise;
}

function handlePreparedSetupFailure(input: {
    prepared: PreparedRecordingSession;
    trackId: string;
    error: unknown;
    graphReadyResolvers: PromiseWithResolvers<PreparedRecordingSession | null>;
    readyResolvers: PromiseWithResolvers<PreparedRecordingSession | null>;
}): void {
    const { prepared, trackId, error, graphReadyResolvers, readyResolvers } = input;
    if (prepared.handedOff) {
        return;
    }
    if (!isPreparedSessionOwned(prepared, trackId)) {
        retirePreparedRecordingSession(prepared);
        return;
    }
    const failure = error instanceof Error ? error : new Error(String(error));
    prepared.error = failure;
    prepared.status = 'failed';
    if (preparedSessions.get(trackId) === prepared) {
        preparedSessions.delete(trackId);
    }
    prepared.resolveGraphReady = undefined;
    prepared.resolveReady = undefined;
    retirePreparedRecordingSession(prepared);
    graphReadyResolvers.reject(failure);
    readyResolvers.reject(failure);
}

async function runPreparedAudioSetup(input: {
    prepared: PreparedRecordingSession;
    trackId: string;
    ctx: AudioContext;
    audioConstraints: MediaTrackConstraints;
    channelMode: AudioInputChannelMode;
    trackStopPrefix: boolean;
    graphReadyResolvers: PromiseWithResolvers<PreparedRecordingSession | null>;
    readyResolvers: PromiseWithResolvers<PreparedRecordingSession | null>;
    log: typeof logger;
}): Promise<void> {
    const {
        prepared,
        trackId,
        ctx,
        audioConstraints,
        channelMode,
        trackStopPrefix,
        graphReadyResolvers,
        readyResolvers,
        log,
    } = input;
    try {
        const mediaStream = await acquireSharedMediaStream(audioConstraints);
        if (!isPreparedSessionOwned(prepared, trackId)) {
            releaseSharedMediaStream(mediaStream);
            retirePreparedRecordingSession(prepared);
            return;
        }
        prepared.mediaStream = mediaStream;

        const { sab, recordingNode, captureChannelCount } = initializePreparedAudioGraph({
            prepared,
            ctx,
            mediaStream,
            channelMode,
            trackStopPrefix,
        });

        const takeId = crypto.randomUUID();
        const tempFile = recordingPcmFileName(takeId);
        prepared.takeId = takeId;
        prepared.tempFile = tempFile;

        const releaseTakeLock = await acquireRecordingTakeLock(takeId);
        if (!isPreparedSessionOwned(prepared, trackId)) {
            await releaseTakeLock().catch((releaseError: unknown) => {
                log.debug('Failed to release prepared recording take lock after cancellation', releaseError);
            });
            retirePreparedRecordingSession(prepared);
            return;
        }
        prepared.releaseTakeLock = releaseTakeLock;

        await awaitPreparedWorkerReady({
            prepared,
            trackId,
            recordingNode,
            sab,
            sampleRate: ctx.sampleRate,
            tempFile,
            captureChannelCount,
            onGraphReady: () => {
                prepared.resolveGraphReady = undefined;
                graphReadyResolvers.resolve(prepared);
            },
            log,
        });
        if (prepared.handedOff) {
            return;
        }
        if (!isPreparedSessionOwned(prepared, trackId)) {
            retirePreparedRecordingSession(prepared);
            return;
        }
        prepared.resolveReady = undefined;
        readyResolvers.resolve(prepared);
    } catch (error) {
        handlePreparedSetupFailure({ prepared, trackId, error, graphReadyResolvers, readyResolvers });
    }
}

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

            const graphReadyResolvers = Promise.withResolvers<PreparedRecordingSession | null>();
            void graphReadyResolvers.promise.catch((error: unknown) => {
                logger.debug('Prepared audio recording graph setup failed before promotion', error);
            });
            const readyResolvers = Promise.withResolvers<PreparedRecordingSession | null>();
            const prepared = createPreparedSessionRecord({
                trackId,
                inputKey,
                sampleRate: audioEngine.context.sampleRate,
                graphReadyResolvers,
                readyResolvers,
            });
            preparedSessions.set(trackId, prepared);

            void runPreparedAudioSetup({
                prepared,
                trackId,
                ctx: audioEngine.context,
                audioConstraints,
                channelMode,
                trackStopPrefix: options?.trackStopPrefix === true,
                graphReadyResolvers,
                readyResolvers,
                log: logger,
            });

            return prepared.readyPromise.then((session) => session !== null);
        }
);
