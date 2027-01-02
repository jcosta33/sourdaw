import { logger } from '#/infra/logger/appLogger';

import { readRecordingPublication } from '../../models/RecordingRingProtocol';
import { MAX_MONO_FLOAT32_RIFF_SAMPLES } from '../../models/RecordingWavLimits';

import { deliverPartialLoopCapture } from './deliverPartialLoopCapture';
import { readRecordingPcm } from './readRecordingPcm';
import { type RecordingPartialReason, type RecordingSession } from './recordingSession';

import type { cleanupNodesForRecordingSession } from './cleanupNodesForRecordingSession';

type CaptureFrame = { sampleZeroContextFrame: number; sampleRate: number; inputLatencySeconds?: number | null };
type StoppedCapture = CaptureFrame & { sampleCount: number; correctedQuanta: number };
type CaptureNodes = Parameters<typeof cleanupNodesForRecordingSession>[0];
type CaptureResources = CaptureNodes &
    Pick<RecordingSession, 'tempFile' | 'releaseTakeLock'> & {
        worker: Worker | null;
    };

type PartialTerminal = {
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
};

type CompletedTerminal = CaptureFrame & {
    kind: 'completed';
    buffer: AudioBuffer;
    inputLatencySeconds: number | null;
    correctedQuanta: number;
};

type WorkerReply =
    | { type: 'ready' }
    | {
          type: 'finalized';
          frameCount?: unknown;
          channelCount?: unknown;
          sampleZeroContextFrame?: unknown;
          sampleRate?: unknown;
      }
    | {
          type: 'partial';
          frameCount?: unknown;
          channelCount?: unknown;
          sampleZeroContextFrame?: unknown;
          sampleRate?: unknown;
          reason?: unknown;
          message?: unknown;
          headerPatched?: unknown;
      }
    | { type: 'error'; message: string };

type LoopRecorderSession = {
    context: AudioContext;
    resources: CaptureResources;
    status: 'opening' | 'starting' | 'recording' | 'stopping' | 'settled';
    startFrame: number | undefined;
    endFrame: number | undefined;
    deadline: ReturnType<typeof setTimeout> | undefined;
    firstFramePoll: ReturnType<typeof setInterval> | undefined;
    inputTrack: MediaStreamTrack | undefined;
    settle: (result: CompletedTerminal | PartialTerminal) => void;
    fail: (reason: string, cause?: unknown) => void;
    inputEnded: () => void;
    onFlushTimeout?: () => void;
};

type RecorderFormat = {
    control: Int32Array;
    channelCount: 1 | 2;
    inputLatencySeconds: number | null;
};

function readCaptureFrame(
    publication: ReturnType<typeof readRecordingPublication>,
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

function matchesCaptureWindow(session: LoopRecorderSession, capture: StoppedCapture, channelCount: 1 | 2): boolean {
    const { startFrame, endFrame } = session;
    const { sampleZeroContextFrame, sampleCount } = capture;
    if (startFrame !== undefined && sampleZeroContextFrame !== startFrame) {
        return false;
    }
    if (endFrame === undefined) {
        return startFrame === undefined;
    }
    const prefixFrames = endFrame - sampleZeroContextFrame;
    return prefixFrames > 0 && sampleCount / channelCount >= prefixFrames;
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
    session: LoopRecorderSession,
    { sampleZeroContextFrame, sampleRate, sampleCount, correctedQuanta }: StoppedCapture,
    { channelCount, inputLatencySeconds }: RecorderFormat
): Promise<void> {
    const frameCount = sampleCount / channelCount;
    const prefixFrames = session.endFrame === undefined ? frameCount : session.endFrame - sampleZeroContextFrame;
    function ownsSession(): boolean {
        return session.status === 'stopping';
    }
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
}

function retireLoopCaptureRuntime(session: LoopRecorderSession, retireNodes: (resources: CaptureNodes) => void): void {
    clearTimeout(session.deadline);
    clearInterval(session.firstFramePoll);
    session.inputTrack?.removeEventListener('ended', session.inputEnded);
    session.resources.worker?.terminate();
    session.resources.worker = null;
    retireNodes(session.resources);
}

function bindWorkletStopListener(input: {
    session: LoopRecorderSession;
    worker: Worker;
    node: AudioWorkletNode;
    format: RecorderFormat;
    publishFirstFrame: (frame: CaptureFrame) => void;
    retireCaptureNodes: (resources: CaptureNodes) => void;
    getStopped: () => StoppedCapture | null;
    setStopped: (capture: StoppedCapture) => void;
}): void {
    const { session, worker, node, format, publishFirstFrame, retireCaptureNodes, getStopped, setStopped } = input;
    node.port.onmessage = ({ data }: MessageEvent<{ type: string; publishedSampleCount?: number }>) => {
        if (data.type !== 'stopped' || session.status !== 'stopping' || getStopped() !== null) {
            return;
        }
        const publication = readRecordingPublication(format.control);
        if (publication.status === 'protocol-error') {
            return;
        }
        const captured = readCaptureFrame(publication, session.context.sampleRate, format.channelCount);
        if (
            captured === null ||
            captured.sampleCount !== data.publishedSampleCount ||
            !matchesCaptureWindow(session, captured, format.channelCount)
        ) {
            session.fail('No complete PCM was captured, or its frame count changed.');
            return;
        }
        setStopped(captured);
        publishFirstFrame({ ...captured, inputLatencySeconds: format.inputLatencySeconds });
        worker.postMessage({ type: 'stop', expectedFinalSampleCount: captured.sampleCount });
        session.inputTrack?.removeEventListener('ended', session.inputEnded);
        retireCaptureNodes(session.resources);
    };
}

function bindWorkerMessageListener(input: {
    session: LoopRecorderSession;
    worker: Worker;
    format: RecorderFormat;
    beginCapturingFrames: () => void;
    getStopped: () => StoppedCapture | null;
    isReading: () => boolean;
    setReading: () => void;
    recoverPartial: (source: { kind: 'worker'; reply: Extract<WorkerReply, { type: 'partial' }> }) => void;
}): void {
    const { session, worker, format, beginCapturingFrames, getStopped, isReading, setReading, recoverPartial } = input;
    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
        if (data.type === 'error') {
            session.fail(data.message);
            return;
        }
        if (data.type === 'partial') {
            recoverPartial({ kind: 'worker', reply: data });
            return;
        }
        if (data.type === 'ready' && session.status === 'starting') {
            beginCapturingFrames();
            return;
        }
        const stopped = getStopped();
        if (data.type !== 'finalized' || session.status !== 'stopping' || stopped === null || isReading()) {
            return;
        }
        if (!matchesFinalizedTake(data, stopped, format.channelCount)) {
            session.fail('The finalized recording did not match its capture clock or PCM format.');
            return;
        }
        setReading();
        void readFinalizedTake(session, stopped, format).catch((error: unknown) =>
            session.fail('Could not read the recorded PCM.', error)
        );
    };
}

/** Wire worklet/worker listeners and partial-recovery handlers for a Loop Station capture. */
export function armLoopCaptureRecorder(input: {
    session: LoopRecorderSession;
    worker: Worker;
    node: AudioWorkletNode;
    format: RecorderFormat;
    beginCapturingFrames: () => void;
    publishFirstFrame: (frame: CaptureFrame) => void;
    retireCaptureNodes: (resources: CaptureNodes) => void;
}): void {
    const { session, worker, node, format, beginCapturingFrames, publishFirstFrame, retireCaptureNodes } = input;
    let stopped: StoppedCapture | null = null;
    let reading = false;
    function isStillActive(): boolean {
        return session.status === 'recording' || session.status === 'stopping';
    }

    function recoverPartial(
        source:
            | { kind: 'worker'; reply: Extract<WorkerReply, { type: 'partial' }> }
            | { kind: 'crash' | 'flush-timeout'; fallbackMessage: string }
    ): void {
        if (!isStillActive() || reading) {
            if (source.kind !== 'worker' && session.status !== 'settled') {
                session.fail(source.fallbackMessage);
            }
            return;
        }
        reading = true;
        void deliverPartialLoopCapture({
            context: session.context,
            resources: session.resources,
            control: format.control,
            channelCount: format.channelCount,
            inputLatencySeconds: format.inputLatencySeconds,
            startFrame: session.startFrame,
            endFrame: session.endFrame,
            stoppedSampleCount: stopped?.sampleCount ?? null,
            isStillActive,
            retireRuntime: () => retireLoopCaptureRuntime(session, retireCaptureNodes),
            settlePartial: (terminal) => session.settle(terminal),
            fail: session.fail,
            source,
        });
    }

    session.onFlushTimeout = () =>
        recoverPartial({ kind: 'flush-timeout', fallbackMessage: 'The recorder did not finish the pass in time.' });
    bindWorkletStopListener({
        session,
        worker,
        node,
        format,
        publishFirstFrame,
        retireCaptureNodes,
        getStopped: () => stopped,
        setStopped: (capture) => {
            stopped = capture;
        },
    });
    bindWorkerMessageListener({
        session,
        worker,
        format,
        beginCapturingFrames,
        getStopped: () => stopped,
        isReading: () => reading,
        setReading: () => {
            reading = true;
        },
        recoverPartial,
    });
    worker.onerror = (event) => {
        logger.debug('Loop Station recording worker crashed', event);
        recoverPartial({ kind: 'crash', fallbackMessage: 'The recording worker stopped unexpectedly.' });
    };
    node.onprocessorerror = (event) => session.fail('The audio capture processor stopped unexpectedly.', event);
}
