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

import {
    recordingMetaFileName,
    recordingPcmFileName,
    type RecordingStartRecoveryMetadata,
} from '../../models/RecordingRecovery';
import { isRecordingSampleCount, readRecordingPublication } from '../../models/RecordingRingProtocol';
import { MAX_MONO_FLOAT32_RIFF_SAMPLES } from '../../models/RecordingWavLimits';
import { AudioEngineToken } from '../../stores/audioEngineToken';
import { audioRecordingStore } from '../../stores/audioRecordingStore';

import { acquireRecordingTakeLock } from './acquireRecordingTakeLock';
import { acquireSharedMediaStream } from './acquireSharedMediaStream';
import { cleanupNodesForRecordingSession } from './cleanupNodesForRecordingSession';
import { cleanupRecordingNode } from './cleanupRecordingNode';
import { clearRecordingStopFlushTimer } from './clearRecordingStopFlushTimer';
import { createPartialTempFileFinalizer } from './createPartialTempFileFinalizer';
import { readPartialRecordingPcm } from './readPartialRecordingPcm';
import { readRecordingPcm } from './readRecordingPcm';
import {
    activeSessions,
    recordingLifecycleState,
    recordingTempFilesBeingRead,
    SAB_BYTES,
    type RecordingPartialReason,
    type RecordingSession,
    type RecordingTerminalCallback,
} from './recordingSession';
import { releaseSharedMediaStream } from './releaseSharedMediaStream';
import { settleRecordingSession } from './settleRecordingSession';
import { sweepAbandonedRecordingTempFilesOnce } from './sweepAbandonedRecordingTempFiles';
import { terminateRecordingWorker } from './terminateRecordingWorker';
import { waitForRecordingSessions } from './waitForRecordingSessions';
import { writeRecordingTakeMetadata } from './writeRecordingTakeMetadata';

export { audioRecordingStore };
export type { AudioRecordingState } from '../../stores/audioRecordingStore';

type CaptureClockObserver = ((
    readStart: () =>
        | { status: 'pending' | 'retry' | 'unavailable' }
        | { status: 'captured'; contextSeconds: number; capturedThroughContextSeconds: number }
) => void) & {
    readonly hasBrowserStopClock?: () => boolean;
    readonly recoveryMetadata?: RecordingStartRecoveryMetadata;
};

type StartAudioRecording = (
    trackId: string,
    onTerminal: RecordingTerminalCallback,
    inputId?: string | null,
    onCaptureClock?: CaptureClockObserver
) => Promise<boolean>;

export const startAudioRecording: StartAudioRecording = inject({ audioEngine: AudioEngineToken, logger })(
    ({ audioEngine, logger }) =>
        async function startAudioRecording(
            trackId: string,
            onTerminal: RecordingTerminalCallback,
            inputId: string | null = null,
            onCaptureClock?: CaptureClockObserver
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

                const audioConstraints: MediaTrackConstraints = {
                    echoCancellation: false,
                    noiseSuppression: false,
                    autoGainControl: false,
                };
                if (inputId) {
                    audioConstraints.deviceId = { exact: inputId };
                }

                mediaStream = await acquireSharedMediaStream(audioConstraints);
                if (startGeneration !== recordingLifecycleState.startGeneration || activeSessions.has(trackId)) {
                    releaseSharedMediaStream(mediaStream);
                    mediaStream = null;
                    return false;
                }
                const hasBrowserStopClock = onCaptureClock?.hasBrowserStopClock;
                const ctx = audioEngine.context;
                sourceNode = ctx.createMediaStreamSource(mediaStream);

                // Capture only: the session source feeds the recording worklet
                // and never the audible strip. Listening edges belong to the
                // input-monitoring repository, which respects the track's
                // monitoring mode; connecting here would monitor Off tracks
                // and double On tracks (issue #3688).

                // ── SAB ring ─────────────────────────────────────────────────────────
                const sab = new SharedArrayBuffer(SAB_BYTES);

                // ── AudioWorkletNode (recording-processor) ───────────────────────────
                recordingNode = new AudioWorkletNode(ctx, 'recording-processor', {
                    numberOfInputs: 1,
                    numberOfOutputs: 0,
                    channelCount: 1,
                    channelCountMode: 'explicit',
                    channelInterpretation: 'discrete',
                });
                recordingNode.port.postMessage(
                    hasBrowserStopClock ? { type: 'init', sab, trackStopPrefix: true } : { type: 'init', sab }
                );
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
                        channelCount: 1,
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

                // ── OPFS Worker ──────────────────────────────────────────────────────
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
                onCaptureClock?.(() => {
                    if (activeSessions.get(trackId) !== session) {
                        return { status: 'unavailable' };
                    }
                    const publication = readRecordingPublication(control);
                    if (publication.status === 'retry') {
                        return { status: 'retry' };
                    }
                    if (publication.status !== 'stable') {
                        return { status: 'unavailable' };
                    }
                    if (publication.sampleZeroContextFrame === null) {
                        return { status: 'pending' };
                    }
                    return {
                        status: 'captured',
                        contextSeconds: publication.sampleZeroContextFrame / session.captureSampleRate,
                        capturedThroughContextSeconds:
                            (publication.sampleZeroContextFrame + publication.sampleCount) / session.captureSampleRate,
                    };
                });

                readyRecordingNode.port.onmessage = ({ data }: MessageEvent): void => {
                    const msg = data as {
                        type?: string;
                        publishedSampleCount?: number;
                        prefixEndFrame?: unknown;
                        prefixFrameCount?: unknown;
                        sampleZeroContextFrame?: unknown;
                    };
                    if (
                        msg.type !== 'stopped' ||
                        activeSessions.get(trackId) !== session ||
                        session.status !== 'stopping' ||
                        session.producerStopFrameCount !== null
                    ) {
                        return;
                    }
                    const { publishedSampleCount } = msg;
                    if (typeof publishedSampleCount !== 'number' || !isRecordingSampleCount(publishedSampleCount)) {
                        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
                        return;
                    }
                    const manualStop = session.manualStop;
                    const publication = readRecordingPublication(control);
                    if (publication.status === 'protocol-error') {
                        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
                        return;
                    }
                    if (manualStop?.requestedFrame !== undefined) {
                        if (!recordStopPrefix(manualStop, msg, publication, publishedSampleCount)) {
                            settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
                            return;
                        }
                    }
                    session.producerStopFrameCount = publishedSampleCount;
                    if (publication.status === 'stable' && publication.correctedQuanta > 0) {
                        logger.info(
                            `Recording on track ${trackId} dated ${publication.correctedQuanta} render quanta past a stale worklet currentFrame`
                        );
                    }
                    readyRecordingWorker.postMessage({ type: 'stop', expectedFinalSampleCount: publishedSampleCount });
                    cleanupNodesForRecordingSession(session);
                };

                // Wire up the PCM-complete handler before sending 'start'.
                recordingWorker.onmessage = ({ data }: MessageEvent): void => {
                    const msg = data as
                        | { type: 'ready' }
                        | ({ type: 'finalized' } & FinalizedRecordingReceipt)
                        | ({ type: 'partial' } & PartialRecordingReceipt)
                        | { type: 'error'; message: string };

                    if (msg.type === 'ready') {
                        if (activeSessions.get(trackId) !== session || session.status !== 'starting') {
                            return;
                        }
                        // Both sides are initialised — begin capture.
                        session.status = 'recording';
                        readyRecordingNode.port.postMessage({ type: 'start' });
                        readyRecordingWorker.postMessage({ type: 'start' });
                        audioRecordingStore.set({ ...audioRecordingStore.value!, isRecording: true });
                    } else if (msg.type === 'finalized') {
                        void readAndDeliver(session, msg, ctx);
                    } else if (msg.type === 'partial') {
                        void readAndDeliverPartialFromWorker(session, { rawReceipt: msg, control }, ctx);
                    } else {
                        logger.error(new Error(`Recording worker error on track ${trackId}: ${msg.message}`));
                        // Settlement owns the temp file's removal — the session
                        // carries the name minted at start, so no payload echo
                        // is needed.
                        settleRecordingSession(session, { kind: 'failed', reason: 'worker-error' });
                    }
                };

                recordingWorker.onerror = (event): void => {
                    logger.error(new Error(`Recording worker crashed on track ${trackId}`, { cause: event }));
                    recoverPartialRecordingFromDisk(session, control, ctx, 'worker-crash');
                };

                session.onFlushTimeout = () => {
                    recoverPartialRecordingFromDisk(session, control, ctx, 'flush-timeout');
                };

                recordingWorker.postMessage({ type: 'init', sab, sampleRate: ctx.sampleRate, tempFile });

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
                // Every genuine start failure rejects, even one a stop raced:
                // the start generation also moves on a punch-out, a seek or a
                // repair, so it cannot say the musician stopped. The caller
                // decides whether to tell the musician, and logs it.
                throw new Error(`Failed to start recording on track ${trackId}`, { cause: error });
            }
        }
);

// ── Helpers ───────────────────────────────────────────────────────────────────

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

function recordStopPrefix(
    manualStop: NonNullable<RecordingSession['manualStop']>,
    msg: { prefixEndFrame?: unknown; prefixFrameCount?: unknown; sampleZeroContextFrame?: unknown },
    publication: ReturnType<typeof readRecordingPublication>,
    publishedSampleCount: number
): boolean {
    const { prefixEndFrame, prefixFrameCount, sampleZeroContextFrame } = msg;
    const requestedFrame = manualStop.requestedFrame;
    if (
        requestedFrame === undefined ||
        publication.status !== 'stable' ||
        publication.sampleCount !== publishedSampleCount ||
        prefixEndFrame !== requestedFrame ||
        typeof prefixFrameCount !== 'number' ||
        !isRecordingSampleCount(prefixFrameCount) ||
        prefixFrameCount > publishedSampleCount ||
        sampleZeroContextFrame !== publication.sampleZeroContextFrame ||
        prefixFrameCount > Math.max(0, requestedFrame - (publication.sampleZeroContextFrame ?? requestedFrame))
    ) {
        return false;
    }
    manualStop.prefix = { frameCount: prefixFrameCount, sampleZeroContextFrame: publication.sampleZeroContextFrame };
    return true;
}

type FinalizedRecordingReceipt = {
    frameCount?: unknown;
    channelCount?: unknown;
    sampleZeroContextFrame?: unknown;
    sampleRate?: unknown;
};

type FinalizedRecording = {
    frameCount: number;
    channelCount: 1;
    sampleZeroContextFrame: number;
    sampleRate: number;
};

function isFinalizedRecording(
    receipt: FinalizedRecordingReceipt,
    session: RecordingSession
): receipt is FinalizedRecording {
    const { frameCount, sampleZeroContextFrame, sampleRate } = receipt;
    return (
        typeof frameCount === 'number' &&
        frameCount === session.producerStopFrameCount &&
        receipt.channelCount === 1 &&
        frameCount <= MAX_MONO_FLOAT32_RIFF_SAMPLES &&
        typeof sampleZeroContextFrame === 'number' &&
        isRecordingSampleCount(sampleZeroContextFrame) &&
        Number.isInteger(sampleRate) &&
        sampleRate === session.captureSampleRate &&
        session.captureSampleRate > 0
    );
}

async function readAndDeliver(
    session: RecordingSession,
    receipt: FinalizedRecordingReceipt,
    ctx: AudioContext
): Promise<void> {
    const { trackId, tempFile, producerStopFrameCount } = session;
    function ownsSession(): boolean {
        return activeSessions.get(trackId) === session && session.status === 'stopping' && session.onTerminal !== null;
    }
    if (
        !ownsSession() ||
        producerStopFrameCount === null ||
        tempFile === null ||
        recordingTempFilesBeingRead.has(tempFile)
    ) {
        return;
    }

    clearRecordingStopFlushTimer(session);
    if (receipt.frameCount === 0 && producerStopFrameCount === 0) {
        settleRecordingSession(session, { kind: 'failed', reason: 'empty-wav' });
        return;
    }
    const prefix = session.manualStop?.prefix;
    if (
        !isFinalizedRecording(receipt, session) ||
        (prefix && receipt.sampleZeroContextFrame !== prefix.sampleZeroContextFrame)
    ) {
        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
        return;
    }

    await deliverValidatedRecording(session, { receipt, prefix }, ctx, ownsSession);
}

async function deliverValidatedRecording(
    session: RecordingSession,
    { receipt, prefix }: { receipt: FinalizedRecording; prefix: NonNullable<RecordingSession['manualStop']>['prefix'] },
    ctx: AudioContext,
    ownsSession: () => boolean
): Promise<void> {
    const { trackId } = session;
    try {
        const buffer = await readRecordingPcm(
            session,
            { ...receipt, prefixFrames: prefix?.frameCount },
            ctx,
            ownsSession
        );
        if (!ownsSession()) {
            return;
        }
        if (buffer) {
            const { sampleZeroContextFrame, sampleRate } = receipt;
            settleRecordingSession(session, { kind: 'completed', buffer, sampleZeroContextFrame, sampleRate });
        } else if (prefix?.frameCount === 0) {
            settleRecordingSession(session, { kind: 'failed', reason: 'empty-wav' });
        }
    } catch (error) {
        if (ownsSession()) {
            logger.error(new Error(`Failed to read recorded PCM for track ${trackId}`, { cause: error }));
            settleRecordingSession(session, { kind: 'failed', reason: 'pcm-read-failed' });
        }
    }
}

type PartialRecordingReceipt = {
    frameCount?: unknown;
    channelCount?: unknown;
    sampleZeroContextFrame?: unknown;
    sampleRate?: unknown;
    reason?: unknown;
    message?: unknown;
    headerPatched?: unknown;
};

type ValidatedPartialReceipt = {
    frameCount: number;
    sampleZeroContextFrame: number;
    sampleRate: number;
    reason: RecordingPartialReason;
    detail?: string;
    headerPatched: boolean;
};

function isWorkerPartialReason(reason: unknown): reason is 'storage-write-failed' | 'ring-overrun' | 'worker-error' {
    return reason === 'storage-write-failed' || reason === 'ring-overrun' || reason === 'worker-error';
}

function isPositivePartialFrameCount(value: unknown): value is number {
    return (
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value <= MAX_MONO_FLOAT32_RIFF_SAMPLES
    );
}

function hasValidPartialAudioFormat(
    channelCount: unknown,
    sampleRate: unknown,
    captureSampleRate: number
): sampleRate is number {
    return (
        channelCount === 1 &&
        typeof sampleRate === 'number' &&
        Number.isInteger(sampleRate) &&
        sampleRate === captureSampleRate &&
        captureSampleRate > 0
    );
}

function validatePartialReceipt(
    receipt: PartialRecordingReceipt,
    session: RecordingSession
): ValidatedPartialReceipt | null {
    const { frameCount, channelCount, sampleZeroContextFrame, sampleRate, reason, message, headerPatched } = receipt;
    if (
        !isPositivePartialFrameCount(frameCount) ||
        !hasValidPartialAudioFormat(channelCount, sampleRate, session.captureSampleRate)
    ) {
        return null;
    }
    if (
        typeof sampleZeroContextFrame !== 'number' ||
        !isRecordingSampleCount(sampleZeroContextFrame) ||
        !isWorkerPartialReason(reason)
    ) {
        return null;
    }
    return {
        frameCount,
        sampleZeroContextFrame,
        sampleRate,
        reason,
        detail: typeof message === 'string' ? message : undefined,
        headerPatched: headerPatched === true,
    };
}

function resolvePartialPrefixFrames(
    session: RecordingSession,
    sampleZeroContextFrame: number | null
): number | undefined {
    const prefix = session.manualStop?.prefix;
    if (prefix !== undefined) {
        return prefix.frameCount;
    }
    const requestedFrame = session.manualStop?.requestedFrame;
    if (requestedFrame !== undefined && sampleZeroContextFrame !== null) {
        return Math.max(0, requestedFrame - sampleZeroContextFrame);
    }
    return undefined;
}

async function decodeAndSettlePartialFromWorker(
    session: RecordingSession,
    { receipt, prefixFrames }: { receipt: ValidatedPartialReceipt; prefixFrames: number | undefined },
    ctx: AudioContext,
    ownsSession: () => boolean
): Promise<void> {
    try {
        const decoded = await readPartialRecordingPcm(
            session,
            {
                sampleRate: receipt.sampleRate,
                channelCount: 1,
                expectedFrameCount: receipt.frameCount,
                prefixFrames,
                headerPatched: receipt.headerPatched,
            },
            ctx,
            ownsSession
        );
        if (!ownsSession()) {
            return;
        }
        if (decoded && decoded.frameCount > 0) {
            const finalizeTempFile = createPartialTempFileFinalizer(session);
            settleRecordingSession(session, {
                kind: 'partial',
                buffer: decoded.buffer,
                sampleZeroContextFrame: receipt.sampleZeroContextFrame,
                sampleRate: receipt.sampleRate,
                frameCount: decoded.frameCount,
                reason: receipt.reason,
                detail: receipt.detail,
                finalizeTempFile,
            });
            return;
        }
        settleRecordingSession(session, {
            kind: 'failed',
            reason: receipt.reason === 'worker-error' ? 'worker-error' : 'pcm-read-failed',
        });
    } catch (error) {
        if (ownsSession()) {
            logger.error(
                new Error(`Failed to read partial recorded PCM for track ${session.trackId}`, { cause: error })
            );
            settleRecordingSession(session, { kind: 'failed', reason: 'pcm-read-failed' });
        }
    }
}

async function readAndDeliverPartialFromWorker(
    session: RecordingSession,
    { rawReceipt, control }: { rawReceipt: PartialRecordingReceipt; control: Int32Array },
    ctx: AudioContext
): Promise<void> {
    const { trackId } = session;
    function ownsSession(): boolean {
        return activeSessions.get(trackId) === session && session.onTerminal !== null;
    }
    if (!ownsSession() || session.settlingPartial) {
        return;
    }
    session.settlingPartial = true;
    terminateRecordingWorker(session);
    cleanupNodesForRecordingSession(session);
    if (readRecordingPublication(control).status === 'protocol-error') {
        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
        return;
    }

    const receipt = validatePartialReceipt(rawReceipt, session);
    const prefix = session.manualStop?.prefix;
    if (!receipt || (prefix && receipt.sampleZeroContextFrame !== prefix.sampleZeroContextFrame)) {
        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
        return;
    }
    const prefixFrames = resolvePartialPrefixFrames(session, receipt.sampleZeroContextFrame);
    if (prefixFrames === 0) {
        settleRecordingSession(session, { kind: 'failed', reason: 'empty-wav' });
        return;
    }
    await decodeAndSettlePartialFromWorker(session, { receipt, prefixFrames }, ctx, ownsSession);
}

function hasNoCapturedSamplesForRecovery(
    session: RecordingSession,
    publication: ReturnType<typeof readRecordingPublication>,
    prefixFrames: number | undefined
): boolean {
    const { tempFile } = session;
    if (session.status === 'starting' || tempFile === null || recordingTempFilesBeingRead.has(tempFile)) {
        return true;
    }
    if (prefixFrames === 0) {
        return true;
    }
    return publication.status === 'stable' && publication.sampleCount === 0 && session.producerStopFrameCount === null;
}

function recoverPartialRecordingFromDisk(
    session: RecordingSession,
    control: Int32Array,
    ctx: AudioContext,
    reason: 'worker-crash' | 'flush-timeout'
): void {
    const { trackId } = session;
    function ownsSession(): boolean {
        return activeSessions.get(trackId) === session && session.onTerminal !== null;
    }
    if (!ownsSession() || session.settlingPartial) {
        return;
    }

    const publication = readRecordingPublication(control);
    if (publication.status === 'protocol-error') {
        settleRecordingSession(session, { kind: 'failed', reason });
        return;
    }
    const sampleZeroContextFrame = publication.status === 'stable' ? publication.sampleZeroContextFrame : null;
    const prefixFrames = resolvePartialPrefixFrames(session, sampleZeroContextFrame);
    if (hasNoCapturedSamplesForRecovery(session, publication, prefixFrames)) {
        settleRecordingSession(session, { kind: 'failed', reason });
        return;
    }

    session.settlingPartial = true;
    terminateRecordingWorker(session);
    cleanupNodesForRecordingSession(session);

    void readPartialRecordingPcm(
        session,
        {
            sampleRate: session.captureSampleRate,
            channelCount: 1,
            expectedFrameCount: session.producerStopFrameCount ?? undefined,
            prefixFrames,
            headerPatched: false,
        },
        ctx,
        ownsSession
    )
        .then((decoded) => {
            if (!ownsSession()) {
                return;
            }
            if (decoded && decoded.frameCount > 0) {
                const finalizeTempFile = createPartialTempFileFinalizer(session);
                settleRecordingSession(session, {
                    kind: 'partial',
                    buffer: decoded.buffer,
                    sampleZeroContextFrame,
                    sampleRate: session.captureSampleRate,
                    frameCount: decoded.frameCount,
                    reason,
                    finalizeTempFile,
                });
                return;
            }
            settleRecordingSession(session, { kind: 'failed', reason });
        })
        .catch((error: unknown) => {
            if (ownsSession()) {
                logger.debug(`Partial recording recovery failed on track ${trackId} (${reason})`, error);
                settleRecordingSession(session, { kind: 'failed', reason });
            }
        });
}
