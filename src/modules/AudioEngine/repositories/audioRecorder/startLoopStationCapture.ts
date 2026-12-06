import { logger } from '#/infra/logger/appLogger';
import { runAllEffects } from '#/utils/runEffects';

import { readRecordingPublication, RECORDING_RING_CONTROL_INTS } from '../../models/RecordingRingProtocol';
import type { audioEngine } from '../createWebAudioEngine';

import { acquireSharedMediaStream } from './acquireSharedMediaStream';
import { cleanupNodesForRecordingSession } from './cleanupNodesForRecordingSession';
import { liveLoopRecordingTempFiles } from './loopRecordingTempFiles';
import { SAB_BYTES, STOP_FLUSH_TIMEOUT_MS } from './recordingSession';
import { releaseSharedMediaStream } from './releaseSharedMediaStream';
import { removeRecordingTempFile } from './removeRecordingTempFile';
import { sweepAbandonedRecordingTempFilesOnce } from './sweepAbandonedRecordingTempFiles';

type LoopCaptureInput = { slotId: string; trackId: string; inputId: string | null };
type CaptureFrame = { sampleZeroContextFrame: number; sampleRate: number };
type Terminal =
    | ({ kind: 'completed'; buffer: AudioBuffer; inputLatencySeconds: number | null } & CaptureFrame)
    | { kind: 'failed'; reason: string }
    | { kind: 'cancelled' };
type CaptureHandle = {
    firstFrame: Promise<CaptureFrame>;
    terminal: Promise<Terminal>;
    stop: () => void;
    dispose: () => void;
};

type CaptureNodes = Parameters<typeof cleanupNodesForRecordingSession>[0];
type CaptureResources = CaptureNodes & { worker: Worker | null; tempFile: string | null };
type CaptureStatus = 'opening' | 'starting' | 'recording' | 'stopping' | 'settled';
type WorkerReply =
    | { type: 'ready' }
    | { type: 'wav'; buffer: ArrayBuffer; sampleZeroContextFrame: number | null; sampleRate: number }
    | { type: 'error'; message: string };

type StoppedCapture = CaptureFrame & { sampleCount: number };
const WAV_HEADER_BYTES = 44;
const FRAME_POLL_MS = 16;

function inputConstraints(inputId: string | null): MediaTrackConstraints {
    return {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
        ...(inputId ? { deviceId: { exact: inputId } } : {}),
    };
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

async function decodeResidentPass(
    context: AudioContext,
    wav: ArrayBuffer,
    stopped: StoppedCapture,
    channelCount: 1 | 2
): Promise<AudioBuffer> {
    const frames = stopped.sampleCount / channelCount;
    if (wav.byteLength !== WAV_HEADER_BYTES + stopped.sampleCount * Float32Array.BYTES_PER_ELEMENT) {
        throw new Error('The finalized loop PCM had an unexpected size.');
    }
    const buffer = await context.decodeAudioData(wav);
    if (
        buffer.length !== frames ||
        buffer.numberOfChannels !== channelCount ||
        buffer.sampleRate !== stopped.sampleRate
    ) {
        throw new Error('The finalized loop PCM had an unexpected frame or channel format.');
    }
    return buffer;
}

/** A capture's Stop and disposal stay bound to its own stream lease, worklet and worker. */
export function startLoopStationCapture(
    { slotId, trackId, inputId }: LoopCaptureInput,
    engine: Pick<typeof audioEngine, 'context' | 'isAudioAvailable' | 'resume'>
): CaptureHandle {
    sweepAbandonedRecordingTempFilesOnce();
    const firstFrame = Promise.withResolvers<CaptureFrame>();
    const terminal = Promise.withResolvers<Terminal>();
    const resources: CaptureResources = {
        mediaStream: null,
        sourceNode: null,
        recordingNode: null,
        worker: null,
        tempFile: null,
    };
    const context = engine.context;
    let status: CaptureStatus = 'opening';
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let firstFramePoll: ReturnType<typeof setInterval> | undefined;
    let inputTrack: MediaStreamTrack | undefined;

    function settle(result: Terminal): void {
        if (status === 'settled') return;
        status = 'settled';
        clearTimeout(deadline);
        clearInterval(firstFramePoll);
        inputTrack?.removeEventListener('ended', inputEnded);
        if (result.kind !== 'completed') {
            firstFrame.reject(new Error(result.kind === 'failed' ? result.reason : 'Loop recording cancelled'));
        }
        try {
            retireResources(resources);
        } catch (error) {
            logger.error(new Error(`Failed to retire Loop Station capture ${slotId}`, { cause: error }));
        }
        terminal.resolve(result);
    }

    function fail(reason: string, cause?: unknown): void {
        if (status !== 'settled') {
            logger.warn(new Error(`Loop Station capture ${slotId} on track ${trackId}: ${reason}`, { cause }));
            settle({ kind: 'failed', reason });
        }
    }

    function inputEnded(): void {
        fail('The audio input stopped before recording finished.');
    }

    function stop(): void {
        if (status === 'opening' || status === 'starting') {
            fail('The audio input did not produce a complete recording.');
            return;
        }
        if (status !== 'recording') return;
        status = 'stopping';
        clearInterval(firstFramePoll);
        clearTimeout(deadline);
        deadline = setTimeout(() => fail('The recorder did not finish the pass in time.'), STOP_FLUSH_TIMEOUT_MS);
        resources.recordingNode?.port.postMessage({ type: 'stop' });
    }

    function armRecorder(
        worker: Worker,
        node: AudioWorkletNode,
        control: Int32Array,
        channelCount: 1 | 2,
        inputLatencySeconds: number | null
    ): void {
        let stopped: StoppedCapture | null = null;
        let decoding = false;

        function readFrame(publication = readRecordingPublication(control)): StoppedCapture | null {
            if (
                publication.status !== 'stable' ||
                publication.sampleZeroContextFrame === null ||
                publication.sampleCount % channelCount !== 0
            ) {
                return null;
            }
            return {
                sampleZeroContextFrame: publication.sampleZeroContextFrame,
                sampleRate: context.sampleRate,
                sampleCount: publication.sampleCount,
            };
        }

        function publishFirstFrame({ sampleZeroContextFrame, sampleRate }: CaptureFrame): void {
            clearInterval(firstFramePoll);
            firstFrame.resolve({ sampleZeroContextFrame, sampleRate });
        }

        node.port.onmessage = ({ data }: MessageEvent<{ type: string; publishedSampleCount?: number }>) => {
            if (data.type !== 'stopped' || status !== 'stopping' || stopped !== null) return;
            const publication = readRecordingPublication(control);
            if (publication.status === 'protocol-error') {
                // Keep the worker draining so it can retire the invalid take through its existing error path.
                return;
            }
            stopped = readFrame(publication);
            if (stopped === null || stopped.sampleCount !== data.publishedSampleCount) {
                fail('No complete PCM was captured, or its frame count changed.');
                return;
            }
            publishFirstFrame(stopped);
            worker.postMessage({ type: 'stop', expectedFinalSampleCount: stopped.sampleCount });
            inputTrack?.removeEventListener('ended', inputEnded);
            retireCaptureNodes(resources);
        };

        worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
            if (data.type === 'error') {
                fail(data.message);
                return;
            }
            if (data.type === 'ready' && status === 'starting') {
                status = 'recording';
                node.port.postMessage({ type: 'start' });
                worker.postMessage({ type: 'start' });
                firstFramePoll = setInterval(() => {
                    if (status !== 'recording') return;
                    const frame = readFrame();
                    if (frame) {
                        clearTimeout(deadline);
                        publishFirstFrame(frame);
                    }
                }, FRAME_POLL_MS);
                return;
            }
            if (data.type !== 'wav' || status !== 'stopping' || stopped === null || decoding) return;
            const { sampleZeroContextFrame, sampleRate } = stopped;
            if (
                data.sampleZeroContextFrame !== sampleZeroContextFrame ||
                data.sampleRate !== sampleRate ||
                !(data.buffer instanceof ArrayBuffer)
            ) {
                fail('The finalized recording did not match its capture clock.');
                return;
            }
            decoding = true;
            void decodeResidentPass(context, data.buffer, stopped, channelCount)
                .then((buffer) =>
                    settle({ kind: 'completed', buffer, sampleZeroContextFrame, sampleRate, inputLatencySeconds })
                )
                .catch((error: unknown) => fail('Could not read the recorded PCM.', error));
        };
        worker.onerror = (event) => fail('The recording worker stopped unexpectedly.', event);
        node.onprocessorerror = (event) => fail('The audio capture processor stopped unexpectedly.', event);
    }

    async function open(): Promise<void> {
        if (!engine.isAudioAvailable()) {
            throw new Error('The Web Audio engine is unavailable.');
        }
        await engine.resume();
        if (status !== 'opening') return;
        const stream = await acquireSharedMediaStream(inputConstraints(inputId));
        if (status !== 'opening' || context !== engine.context) {
            releaseSharedMediaStream(stream);
            if (status === 'opening') fail('The audio engine changed while opening the input.');
            return;
        }
        resources.mediaStream = stream;
        inputTrack = stream.getAudioTracks()[0];
        if (!inputTrack || inputTrack.readyState !== 'live')
            throw new Error('The selected input did not offer a live audio track.');
        const settings = inputTrack.getSettings();
        const channelCount = settings.channelCount === 1 ? 1 : 2;
        inputTrack.addEventListener('ended', inputEnded);
        const sab = new SharedArrayBuffer(SAB_BYTES);
        const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
        const source = context.createMediaStreamSource(stream);
        resources.sourceNode = source;
        const node = new AudioWorkletNode(context, 'recording-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 0,
            channelCount,
            channelCountMode: 'clamped-max',
            channelInterpretation: 'discrete',
        });
        resources.recordingNode = node;
        node.port.postMessage({ type: 'init', sab, channelCount });
        source.connect(node);
        const tempFile = `rec-tmp-${crypto.randomUUID()}.pcm`;
        liveLoopRecordingTempFiles.add(tempFile);
        resources.tempFile = tempFile;
        const worker = new Worker(new URL('../../workers/recordingWorker.ts', import.meta.url), { type: 'module' });
        resources.worker = worker;
        status = 'starting';
        armRecorder(worker, node, control, channelCount, readInputLatency(settings));
        deadline = setTimeout(
            () => fail('The selected input did not supply its first PCM frame.'),
            STOP_FLUSH_TIMEOUT_MS
        );
        worker.postMessage({ type: 'init', sab, sampleRate: context.sampleRate, tempFile, channelCount });
    }

    void open().catch((error: unknown) => fail('Could not open the selected audio input.', error));
    return {
        firstFrame: firstFrame.promise,
        terminal: terminal.promise,
        stop,
        dispose: () => settle({ kind: 'cancelled' }),
    };
}
