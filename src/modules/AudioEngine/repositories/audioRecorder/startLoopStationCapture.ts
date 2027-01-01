import { RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { logger } from '#/infra/logger/appLogger';
import { runAllEffects } from '#/utils/runEffects';

import {
    recordingMetaFileName,
    recordingPcmFileName,
    type RecordingStartRecoveryMetadata,
} from '../../models/RecordingRecovery';
import { readRecordingPublication } from '../../models/RecordingRingProtocol';
import { MAX_MONO_FLOAT32_RIFF_SAMPLES } from '../../models/RecordingWavLimits';

import { acquireRecordingTakeLock } from './acquireRecordingTakeLock';
import { acquireSharedMediaStream } from './acquireSharedMediaStream';
import { cleanupNodesForRecordingSession } from './cleanupNodesForRecordingSession';
import { liveLoopRecordingTempFiles } from './loopRecordingTempFiles';
import { readRecordingPcm } from './readRecordingPcm';
import { SAB_BYTES, STOP_FLUSH_TIMEOUT_MS } from './recordingSession';
import { releaseSharedMediaStream } from './releaseSharedMediaStream';
import { removeRecordingTempFile } from './removeRecordingTempFile';
import { sweepAbandonedRecordingTempFilesOnce } from './sweepAbandonedRecordingTempFiles';
import { writeRecordingTakeMetadata } from './writeRecordingTakeMetadata';

import type { AudioEngine } from '../../models/AudioEngineState';
import type { OverdubCaptureRing } from '../../models/LoopStationOverdubPages';
import type { RecordingPublication } from '../../models/RecordingRingProtocol';

type LoopCaptureInput = {
    slotId: string;
    trackId: string;
    inputId: string | null;
    startFrame?: number;
    prepareLivePreview?: (capture: OverdubCaptureRing) => Promise<void>;
    recoveryMetadata?: RecordingStartRecoveryMetadata;
};
type CaptureFrame = { sampleZeroContextFrame: number; sampleRate: number };
type Terminal =
    | ({
          kind: 'completed';
          buffer: AudioBuffer;
          inputLatencySeconds: number | null;
          /** Quanta the recorder dated past a stale worklet `currentFrame` instead of abandoning the take. */
          correctedQuanta: number;
      } & CaptureFrame)
    | { kind: 'failed'; reason: string }
    | { kind: 'cancelled' };
type CaptureHandle = {
    firstFrame: Promise<CaptureFrame>;
    terminal: Promise<Terminal>;
    stop: (endFrame?: number) => void;
    dispose: () => void;
};

type CaptureNodes = Parameters<typeof cleanupNodesForRecordingSession>[0];
type CaptureResources = CaptureNodes & {
    worker: Worker | null;
    tempFile: string | null;
    releaseTakeLock: (() => Promise<void>) | null;
};
type CaptureStatus = 'opening' | 'starting' | 'recording' | 'stopping' | 'settled';
type WorkerReply =
    | { type: 'ready' }
    | {
          type: 'finalized';
          frameCount?: unknown;
          channelCount?: unknown;
          sampleZeroContextFrame?: unknown;
          sampleRate?: unknown;
      }
    | { type: 'error'; message: string };

type StoppedCapture = CaptureFrame & { sampleCount: number; correctedQuanta: number };
type CaptureEngine = Pick<AudioEngine, 'context' | 'isAudioAvailable' | 'resume'>;
type CaptureSession = {
    context: AudioContext;
    resources: CaptureResources;
    status: CaptureStatus;
    startFrame: number | undefined;
    endFrame: number | undefined;
    deadline: ReturnType<typeof setTimeout> | undefined;
    firstFramePoll: ReturnType<typeof setInterval> | undefined;
    inputTrack: MediaStreamTrack | undefined;
    firstFrame: PromiseWithResolvers<CaptureFrame>;
    terminal: Promise<Terminal>;
    settle: (result: Terminal) => void;
    fail: (reason: string, cause?: unknown) => void;
    inputEnded: () => void;
};
type RecorderFormat = {
    control: Int32Array;
    channelCount: 1 | 2;
    inputLatencySeconds: number | null;
};
const FRAME_POLL_MS = 16;

function inputConstraints(inputId: string | null): MediaTrackConstraints {
    const constraints: MediaTrackConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
    };
    if (inputId) {
        constraints.deviceId = { exact: inputId };
    }
    return constraints;
}

function readInputLatency(settings: MediaTrackSettings): number | null {
    // Some browser bindings leave this advertised Media Capture setting absent.
    const latency: unknown = Reflect.get(settings, 'latency');
    return typeof latency === 'number' && Number.isFinite(latency) && latency >= 0 ? latency : null;
}

function retireResources(resources: CaptureResources): void {
    runAllEffects([
        () => resources.worker?.terminate(),
        () => retireCaptureNodes(resources),
        () => {
            const { tempFile } = resources;
            if (tempFile !== null) {
                removeRecordingTempFile(resources);
                liveLoopRecordingTempFiles.delete(tempFile);
            } else if (resources.releaseTakeLock) {
                const release = resources.releaseTakeLock;
                resources.releaseTakeLock = null;
                void release().catch((error: unknown) =>
                    logger.debug('Failed to release Loop Station take lock', error)
                );
            }
        },
    ]);
}

function retireCaptureNodes(resources: CaptureNodes): void {
    const { recordingNode } = resources;
    if (recordingNode) {
        recordingNode.onprocessorerror = null;
        recordingNode.port.close();
    }
    cleanupNodesForRecordingSession(resources);
}

/** A capture's Stop and disposal stay bound to its own stream lease, worklet and worker. */
export function startLoopStationCapture(input: LoopCaptureInput, engine: CaptureEngine): CaptureHandle {
    sweepAbandonedRecordingTempFilesOnce();
    const session = createCaptureSession(input, engine.context);
    void openCapture(session, engine, input).catch((error: unknown) =>
        session.fail('Could not open the selected audio input.', error)
    );
    return {
        firstFrame: session.firstFrame.promise,
        terminal: session.terminal,
        stop: (endFrame) => stopCapture(session, endFrame),
        dispose: () => session.settle({ kind: 'cancelled' }),
    };
}

function createCaptureSession(
    { slotId, trackId, startFrame }: LoopCaptureInput,
    context: AudioContext
): CaptureSession {
    const terminal = Promise.withResolvers<Terminal>();
    const session: CaptureSession = {
        context,
        resources: {
            mediaStream: null,
            sourceNode: null,
            recordingNode: null,
            worker: null,
            tempFile: null,
            releaseTakeLock: null,
        },
        status: 'opening',
        startFrame,
        endFrame: undefined,
        deadline: undefined,
        firstFramePoll: undefined,
        inputTrack: undefined,
        firstFrame: Promise.withResolvers<CaptureFrame>(),
        terminal: terminal.promise,
        settle,
        fail,
        inputEnded,
    };
    return session;

    function settle(result: Terminal): void {
        if (session.status === 'settled') {
            return;
        }
        session.status = 'settled';
        clearTimeout(session.deadline);
        clearInterval(session.firstFramePoll);
        session.inputTrack?.removeEventListener('ended', inputEnded);
        if (result.kind !== 'completed') {
            session.firstFrame.reject(new Error(result.kind === 'failed' ? result.reason : 'Loop recording cancelled'));
        }
        try {
            retireResources(session.resources);
        } catch (error) {
            logger.error(new Error(`Failed to retire Loop Station capture ${slotId}`, { cause: error }));
        }
        terminal.resolve(result);
    }

    function fail(reason: string, cause?: unknown): void {
        if (session.status !== 'settled') {
            logger.warn(new Error(`Loop Station capture ${slotId} on track ${trackId}: ${reason}`, { cause }));
            settle({ kind: 'failed', reason });
        }
    }

    function inputEnded(): void {
        fail('The audio input stopped before recording finished.');
    }
}

function stopCapture(session: CaptureSession, endFrame?: number): void {
    if (session.status === 'opening' || session.status === 'starting') {
        session.fail('The audio input did not produce a complete recording.');
        return;
    }
    if (session.status !== 'recording') {
        return;
    }
    if (!validFinishFrame(session.startFrame, endFrame)) {
        session.fail('The selected Finish boundary is outside the recording interval.');
        return;
    }
    session.status = 'stopping';
    session.endFrame = endFrame;
    clearInterval(session.firstFramePoll);
    clearTimeout(session.deadline);
    session.deadline = setTimeout(
        () => session.fail('The recorder did not finish the pass in time.'),
        millisecondsUntilFrame(session.context, endFrame) + STOP_FLUSH_TIMEOUT_MS
    );
    session.resources.recordingNode?.port.postMessage(
        endFrame === undefined ? { type: 'stop' } : { type: 'stop', endFrame }
    );
}

function validFinishFrame(startFrame: number | undefined, endFrame: number | undefined): boolean {
    if (endFrame === undefined) {
        return startFrame === undefined;
    }
    return Number.isSafeInteger(endFrame) && endFrame > (startFrame ?? -1);
}

function millisecondsUntilFrame(context: AudioContext, frame: number | undefined): number {
    return frame === undefined ? 0 : Math.max(0, (frame / context.sampleRate - context.currentTime) * 1000);
}

function readCaptureFrame(
    publication: RecordingPublication,
    sampleRate: number,
    channelCount: 1 | 2
): StoppedCapture | null {
    if (
        publication.status !== 'stable' ||
        publication.sampleZeroContextFrame === null ||
        publication.sampleCount % channelCount !== 0
    ) {
        return null;
    }
    return {
        sampleZeroContextFrame: publication.sampleZeroContextFrame,
        sampleRate,
        sampleCount: publication.sampleCount,
        correctedQuanta: publication.correctedQuanta,
    };
}

function publishFirstFrame(session: CaptureSession, { sampleZeroContextFrame, sampleRate }: CaptureFrame): void {
    clearInterval(session.firstFramePoll);
    session.firstFrame.resolve({ sampleZeroContextFrame, sampleRate });
}

function beginCapturingFrames(
    session: CaptureSession,
    worker: Worker,
    node: AudioWorkletNode,
    format: RecorderFormat
): void {
    const { context, startFrame } = session;
    if (startFrame !== undefined) {
        if (!Number.isSafeInteger(startFrame) || startFrame < Math.round(context.currentTime * context.sampleRate)) {
            session.fail('The audio input was not ready by the selected Record boundary.');
            return;
        }
        clearTimeout(session.deadline);
        session.deadline = setTimeout(
            () => session.fail('The selected input did not supply PCM at the Record boundary.'),
            millisecondsUntilFrame(context, startFrame) + STOP_FLUSH_TIMEOUT_MS
        );
    }
    session.status = 'recording';
    node.port.postMessage(startFrame === undefined ? { type: 'start' } : { type: 'start', startFrame });
    worker.postMessage({ type: 'start' });
    session.firstFramePoll = setInterval(() => {
        if (session.status !== 'recording') {
            return;
        }
        const frame = readCaptureFrame(
            readRecordingPublication(format.control),
            session.context.sampleRate,
            format.channelCount
        );
        if (frame) {
            clearTimeout(session.deadline);
            publishFirstFrame(session, frame);
        }
    }, FRAME_POLL_MS);
}

function matchesFinalizedTake(
    data: Extract<WorkerReply, { type: 'finalized' }>,
    capture: StoppedCapture,
    channelCount: 1 | 2
): boolean {
    return (
        data.sampleZeroContextFrame === capture.sampleZeroContextFrame &&
        data.sampleRate === capture.sampleRate &&
        data.channelCount === channelCount &&
        data.frameCount === capture.sampleCount / channelCount &&
        capture.sampleCount <= MAX_MONO_FLOAT32_RIFF_SAMPLES
    );
}

async function readFinalizedTake(
    session: CaptureSession,
    { sampleZeroContextFrame, sampleRate, sampleCount, correctedQuanta }: StoppedCapture,
    { channelCount, inputLatencySeconds }: RecorderFormat
): Promise<void> {
    const frameCount = sampleCount / channelCount;
    const prefixFrames = session.endFrame === undefined ? frameCount : session.endFrame - sampleZeroContextFrame;
    const buffer = await readRecordingPcm(
        session.resources,
        { frameCount, sampleRate, channelCount, prefixFrames },
        session.context,
        ownsSession
    );
    if (buffer && ownsSession()) {
        if (correctedQuanta > 0) {
            logger.info(
                `Loop Station capture dated ${correctedQuanta} render quanta past a stale worklet currentFrame`
            );
        }
        session.settle({
            kind: 'completed',
            buffer,
            sampleZeroContextFrame,
            sampleRate,
            inputLatencySeconds,
            correctedQuanta,
        });
    }

    function ownsSession(): boolean {
        return session.status === 'stopping';
    }
}

function matchesCaptureWindow(session: CaptureSession, capture: StoppedCapture, channelCount: 1 | 2): boolean {
    const { startFrame, endFrame } = session;
    const { sampleZeroContextFrame, sampleCount } = capture;
    if (startFrame !== undefined && sampleZeroContextFrame !== startFrame) {
        return false;
    }
    if (endFrame === undefined) {
        return startFrame === undefined;
    }
    const prefixFrames = endFrame - sampleZeroContextFrame;
    // A delayed command may acknowledge a longer take. Only its requested complete prefix is retained.
    return prefixFrames > 0 && sampleCount / channelCount >= prefixFrames;
}

function armRecorder(session: CaptureSession, worker: Worker, node: AudioWorkletNode, format: RecorderFormat): void {
    let stopped: StoppedCapture | null = null;
    let reading = false;

    node.port.onmessage = ({ data }: MessageEvent<{ type: string; publishedSampleCount?: number }>) => {
        if (data.type !== 'stopped' || session.status !== 'stopping' || stopped !== null) {
            return;
        }
        const publication = readRecordingPublication(format.control);
        if (publication.status === 'protocol-error') {
            // Keep the worker draining so it can retire the invalid take through its existing error path.
            return;
        }
        stopped = readCaptureFrame(publication, session.context.sampleRate, format.channelCount);
        if (
            stopped === null ||
            stopped.sampleCount !== data.publishedSampleCount ||
            !matchesCaptureWindow(session, stopped, format.channelCount)
        ) {
            session.fail('No complete PCM was captured, or its frame count changed.');
            return;
        }
        publishFirstFrame(session, stopped);
        worker.postMessage({ type: 'stop', expectedFinalSampleCount: stopped.sampleCount });
        session.inputTrack?.removeEventListener('ended', session.inputEnded);
        retireCaptureNodes(session.resources);
    };

    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
        if (data.type === 'error') {
            session.fail(data.message);
            return;
        }
        if (data.type === 'ready' && session.status === 'starting') {
            beginCapturingFrames(session, worker, node, format);
            return;
        }
        if (data.type !== 'finalized' || session.status !== 'stopping' || stopped === null || reading) {
            return;
        }
        if (!matchesFinalizedTake(data, stopped, format.channelCount)) {
            session.fail('The finalized recording did not match its capture clock or PCM format.');
            return;
        }
        reading = true;
        void readFinalizedTake(session, stopped, format).catch((error: unknown) =>
            session.fail('Could not read the recorded PCM.', error)
        );
    };
    worker.onerror = (event) => session.fail('The recording worker stopped unexpectedly.', event);
    node.onprocessorerror = (event) => session.fail('The audio capture processor stopped unexpectedly.', event);
}

async function prepareLoopTakeRecovery(input: {
    session: CaptureSession;
    trackId: string;
    sampleRate: number;
    channelCount: 1 | 2;
    recoveryMetadata?: RecordingStartRecoveryMetadata;
    isOpening: () => boolean;
}): Promise<string | null> {
    const { session, trackId, sampleRate, channelCount, recoveryMetadata, isOpening } = input;
    const takeId = crypto.randomUUID();
    const tempFile = recordingPcmFileName(takeId);
    const releaseTakeLock = await acquireRecordingTakeLock(takeId);
    if (!isOpening()) {
        await releaseTakeLock().catch((error: unknown) => {
            logger.debug('Failed to release Loop Station take lock after cancelled open', error);
        });
        return null;
    }
    session.resources.releaseTakeLock = releaseTakeLock;
    liveLoopRecordingTempFiles.add(tempFile);
    session.resources.tempFile = tempFile;

    if (recoveryMetadata) {
        await writeRecordingTakeMetadata({
            version: 1,
            takeId,
            tempFile,
            projectId: recoveryMetadata.projectId,
            trackId,
            trackName: recoveryMetadata.trackName,
            startBeat: recoveryMetadata.startBeat,
            sampleRate,
            channelCount,
            latencySeconds: recoveryMetadata.latencySeconds,
            startedAtMs: recoveryMetadata.startedAtMs ?? Date.now(),
            source: 'loopStation',
        });
        if (!isOpening()) {
            const storage: Partial<StorageManager> | undefined =
                typeof navigator === 'undefined' ? undefined : navigator.storage;
            if (storage && typeof storage.getDirectory === 'function') {
                await storage
                    .getDirectory()
                    .then((root) => root.removeEntry(recordingMetaFileName(takeId)))
                    .catch((error: unknown) => {
                        logger.debug('Failed to remove Loop Station metadata after cancelled open', error);
                    });
            }
            return null;
        }
    }
    return tempFile;
}

function createCapturePipeline(
    session: CaptureSession,
    context: AudioContext,
    stream: MediaStream
): {
    node: AudioWorkletNode;
    sab: SharedArrayBuffer;
    control: Int32Array;
    channelCount: 1 | 2;
    inputLatencySeconds: number | null;
} {
    const inputTrack = stream.getAudioTracks().at(0);
    session.inputTrack = inputTrack;
    if (!inputTrack || inputTrack.readyState !== 'live') {
        throw new Error('The selected input did not offer a live audio track.');
    }
    const settings = inputTrack.getSettings();
    const channelCount = settings.channelCount === 1 ? 1 : 2;
    inputTrack.addEventListener('ended', session.inputEnded);
    const sab = new SharedArrayBuffer(SAB_BYTES);
    const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
    const source = context.createMediaStreamSource(stream);
    session.resources.sourceNode = source;
    const node = new AudioWorkletNode(context, 'recording-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount,
        channelCountMode: 'clamped-max',
        channelInterpretation: 'discrete',
    });
    session.resources.recordingNode = node;
    node.port.postMessage({ type: 'init', sab, channelCount });
    source.connect(node);
    return { node, sab, control, channelCount, inputLatencySeconds: readInputLatency(settings) };
}

async function openCapture(
    session: CaptureSession,
    engine: CaptureEngine,
    { trackId, inputId, prepareLivePreview, recoveryMetadata }: LoopCaptureInput
): Promise<void> {
    const { context, resources } = session;
    if (!engine.isAudioAvailable()) {
        throw new Error('The Web Audio engine is unavailable.');
    }
    await engine.resume();
    if (!isOpening()) {
        return;
    }
    const stream = await acquireSharedMediaStream(inputConstraints(inputId));
    if (!isOpening() || context !== engine.context) {
        releaseSharedMediaStream(stream);
        if (isOpening()) {
            session.fail('The audio engine changed while opening the input.');
        }
        return;
    }
    resources.mediaStream = stream;
    const { node, sab, control, channelCount, inputLatencySeconds } = createCapturePipeline(session, context, stream);
    if (prepareLivePreview) {
        await prepareLivePreview({ sab, channelCount, inputLatencySeconds });
        if (!isOpening()) {
            return;
        }
        if (context !== engine.context) {
            session.fail('The audio engine changed while preparing the live overdub.');
            return;
        }
    }
    const tempFile = await prepareLoopTakeRecovery({
        session,
        trackId,
        sampleRate: context.sampleRate,
        channelCount,
        recoveryMetadata,
        isOpening,
    });
    if (tempFile === null) {
        return;
    }
    if (context !== engine.context) {
        session.fail('The audio engine changed while preparing recording storage.');
        return;
    }
    const worker = new Worker(new URL('../../workers/recordingWorker.ts', import.meta.url), { type: 'module' });
    resources.worker = worker;
    session.status = 'starting';
    armRecorder(session, worker, node, { control, channelCount, inputLatencySeconds });
    session.deadline = setTimeout(
        () => session.fail('The selected input did not supply its first PCM frame.'),
        STOP_FLUSH_TIMEOUT_MS
    );
    worker.postMessage({ type: 'init', sab, sampleRate: context.sampleRate, tempFile, channelCount });

    function isOpening(): boolean {
        return session.status === 'opening';
    }
}
