import { RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { logger } from '#/infra/logger/appLogger';
import { runAllEffects } from '#/utils/runEffects';

import { parseAudioInputSelection, type AudioInputChannelMode } from '../../models/AudioInputSelection';
import {
    recordingMetaFileName,
    recordingPcmFileName,
    type RecordingStartRecoveryMetadata,
} from '../../models/RecordingRecovery';
import { readRecordingPublication } from '../../models/RecordingRingProtocol';

import { acquireRecordingTakeLock } from './acquireRecordingTakeLock';
import { acquireSharedMediaStream } from './acquireSharedMediaStream';
import { armLoopCaptureRecorder } from './armLoopCaptureRecorder';
import { cleanupNodesForRecordingSession } from './cleanupNodesForRecordingSession';
import { liveLoopRecordingTempFiles } from './loopRecordingTempFiles';
import { SAB_BYTES, STOP_FLUSH_TIMEOUT_MS, type RecordingPartialReason } from './recordingSession';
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
type CaptureFrame = { sampleZeroContextFrame: number; sampleRate: number; inputLatencySeconds?: number | null };
type Terminal =
    | ({
          kind: 'completed';
          buffer: AudioBuffer;
          inputLatencySeconds: number | null;
          /** Quanta the recorder dated past a stale worklet `currentFrame` instead of abandoning the take. */
          correctedQuanta: number;
      } & CaptureFrame)
    | {
          kind: 'partial';
          buffer: AudioBuffer;
          sampleZeroContextFrame: number | null;
          sampleRate: number;
          frameCount: number;
          reason: RecordingPartialReason;
          detail: string;
          inputLatencySeconds: number | null;
          correctedQuanta: number;
          finalizeTempFile: (outcome: 'committed' | 'preserve-for-recovery') => Promise<void>;
      }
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
    onFlushTimeout?: () => void;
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
        if (result.kind === 'partial') {
            if (result.sampleZeroContextFrame !== null) {
                session.firstFrame.resolve({
                    sampleZeroContextFrame: result.sampleZeroContextFrame,
                    sampleRate: result.sampleRate,
                    inputLatencySeconds: result.inputLatencySeconds,
                });
            } else {
                session.firstFrame.reject(new Error(result.detail));
            }
        } else if (result.kind !== 'completed') {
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
        () => {
            if (session.onFlushTimeout) {
                session.onFlushTimeout();
                return;
            }
            session.fail('The recorder did not finish the pass in time.');
        },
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

function publishFirstFrame(
    session: CaptureSession,
    { sampleZeroContextFrame, sampleRate, inputLatencySeconds }: CaptureFrame
): void {
    clearInterval(session.firstFramePoll);
    session.firstFrame.resolve({ sampleZeroContextFrame, sampleRate, inputLatencySeconds });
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
            publishFirstFrame(session, { ...frame, inputLatencySeconds: format.inputLatencySeconds });
        }
    }, FRAME_POLL_MS);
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
    stream: MediaStream,
    channelMode: AudioInputChannelMode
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
    let channelCount: 1 | 2;
    let nodeChannelCount: 1 | 2;
    let inputChannel: 0 | 1;
    let channelCountMode: ChannelCountMode;
    if (channelMode === 'mono-1') {
        channelCount = 1;
        nodeChannelCount = 1;
        inputChannel = 0;
        channelCountMode = 'explicit';
    } else if (channelMode === 'mono-2') {
        channelCount = 1;
        nodeChannelCount = 2;
        inputChannel = 1;
        channelCountMode = 'explicit';
    } else {
        channelCount = settings.channelCount === 1 ? 1 : 2;
        nodeChannelCount = channelCount;
        inputChannel = 0;
        channelCountMode = 'clamped-max';
    }
    inputTrack.addEventListener('ended', session.inputEnded);
    const sab = new SharedArrayBuffer(SAB_BYTES);
    const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
    const source = context.createMediaStreamSource(stream);
    session.resources.sourceNode = source;
    const node = new AudioWorkletNode(context, 'recording-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: nodeChannelCount,
        channelCountMode,
        channelInterpretation: 'discrete',
    });
    session.resources.recordingNode = node;
    node.port.postMessage(
        inputChannel === 1 ? { type: 'init', sab, channelCount, inputChannel: 1 } : { type: 'init', sab, channelCount }
    );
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
    const { deviceId, channelMode } = parseAudioInputSelection(inputId);
    const stream = await acquireSharedMediaStream(inputConstraints(deviceId));
    if (!isOpening() || context !== engine.context) {
        releaseSharedMediaStream(stream);
        if (isOpening()) {
            session.fail('The audio engine changed while opening the input.');
        }
        return;
    }
    resources.mediaStream = stream;
    const { node, sab, control, channelCount, inputLatencySeconds } = createCapturePipeline(
        session,
        context,
        stream,
        channelMode
    );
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
    const format = { control, channelCount, inputLatencySeconds };
    armLoopCaptureRecorder({
        session,
        worker,
        node,
        format,
        beginCapturingFrames: () => beginCapturingFrames(session, worker, node, format),
        publishFirstFrame: (frame) => publishFirstFrame(session, frame),
        retireCaptureNodes,
    });
    session.deadline = setTimeout(
        () => session.fail('The selected input did not supply its first PCM frame.'),
        STOP_FLUSH_TIMEOUT_MS
    );
    worker.postMessage({ type: 'init', sab, sampleRate: context.sampleRate, tempFile, channelCount });

    function isOpening(): boolean {
        return session.status === 'opening';
    }
}
