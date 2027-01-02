import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { logger } from '#/infra/logger/appLogger';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { parseRecordingTempId, recordingLockName, recordingMetaFileName } from '../../../models/RecordingRecovery';
import {
    publishInvalidRecordingInput,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../../../models/RecordingRingProtocol';
import { WAV_HEADER_BYTES } from '../../../models/RecordingWavLimits';
import { audioRecordingStore } from '../../../stores/audioRecordingStore';
import { cleanupNodesForRecordingSession } from '../cleanupNodesForRecordingSession';
import { startAudioRecording } from '../recording';
import { activeSessions, sharedStreamState, type RecordingResult } from '../recordingSession';
import { stopAudioRecording } from '../stopAudioRecording';
import { terminateRecordingWorker } from '../terminateRecordingWorker';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        warn: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
    },
}));

const audioEngine = {
    context: {
        sampleRate: 48000,
        createMediaStreamSource: vi.fn(),
        createBuffer: vi.fn(),
        decodeAudioData: vi.fn(),
    },
    ensureTrackStrip: vi.fn(() => ({
        gainNode: { connect: vi.fn() },
    })),
} as unknown as AudioEngine;

beforeEach(() => {
    fillAudioEngineToken(audioEngine);
});

class FakeWorker {
    static last: FakeWorker | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    postMessage = vi.fn();
    terminate = vi.fn();
    constructor() {
        FakeWorker.last = this;
    }
    emit(data: unknown): void {
        this.onmessage?.({ data });
    }
}

class FakeAudioWorkletNode {
    static last: FakeAudioWorkletNode | null = null;
    port: {
        postMessage: ReturnType<typeof vi.fn>;
        onmessage: ((event: { data: unknown }) => void) | null;
    } = { postMessage: vi.fn(), onmessage: null };
    connect = vi.fn();
    disconnect = vi.fn();
    constructor() {
        FakeAudioWorkletNode.last = this;
    }
    emit(data: unknown): void {
        this.port.onmessage?.({ data });
    }
}

function make_media_stream_source(disconnect: () => void = vi.fn()): MediaStreamAudioSourceNode {
    return {
        context: {} as BaseAudioContext,
        numberOfInputs: 0,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: 'max',
        channelInterpretation: 'speakers',
        connect: vi.fn(),
        disconnect,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(() => true),
        mediaStream: {} as MediaStream,
    };
}

function make_audio_buffer(frameCount: number, sampleRate: number, channelCount: 1 | 2 = 1): AudioBuffer {
    const channels = Array.from({ length: channelCount }, () => new Float32Array(frameCount));
    return {
        duration: frameCount / sampleRate,
        length: frameCount,
        numberOfChannels: channelCount,
        sampleRate,
        getChannelData: (channel = 0) => channels[channel]!,
        copyFromChannel: (destination, channel = 0, offset = 0) =>
            destination.set(channels[channel]!.subarray(offset, offset + destination.length)),
        copyToChannel: (source, channel = 0, offset = 0) => channels[channel]!.set(source, offset),
    };
}

/** The temp file name the session minted and handed to the worker in `init`. */
function session_temp_file(worker: FakeWorker): string {
    const init = worker.postMessage.mock.calls
        .map((call) => call[0])
        .find(
            (message): message is { type: 'init'; tempFile: string } =>
                typeof message === 'object' && message !== null && (message as { type?: string }).type === 'init'
        );
    if (!init) {
        throw new Error('Expected the recording worker init message');
    }
    return init.tempFile;
}

const MAX_PCM_READ_BYTES = 256 * 1024;
const FRAMES_PER_READ = MAX_PCM_READ_BYTES / Float32Array.BYTES_PER_ELEMENT;

function writeFloat32WavHeader(target: Uint8Array, frameCount: number, channelCount: 1 | 2, sampleRate: number): void {
    const view = new DataView(target.buffer, target.byteOffset, WAV_HEADER_BYTES);
    const frameBytes = channelCount * Float32Array.BYTES_PER_ELEMENT;
    const dataBytes = frameCount * frameBytes;
    view.setUint32(0, 0x52494646, false); // "RIFF"
    view.setUint32(4, WAV_HEADER_BYTES - 8 + dataBytes, true);
    view.setUint32(8, 0x57415645, false); // "WAVE"
    view.setUint32(12, 0x666d7420, false); // "fmt "
    view.setUint32(16, 18, true);
    view.setUint16(20, 3, true); // IEEE float
    view.setUint16(22, channelCount, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * frameBytes, true);
    view.setUint16(32, frameBytes, true);
    view.setUint16(34, 32, true);
    view.setUint16(36, 0, true); // cbSize
    view.setUint32(38, 0x66616374, false); // "fact"
    view.setUint32(42, 4, true);
    view.setUint32(46, frameCount, true);
    view.setUint32(50, 0x64617461, false); // "data"
    view.setUint32(54, dataBytes, true);
}

function mock_recording_storage(pcm = Float32Array.of(0.25, -0.5), channelCount: 1 | 2 = 1) {
    const bytes = new Uint8Array(WAV_HEADER_BYTES + pcm.byteLength);
    writeFloat32WavHeader(bytes, pcm.length / channelCount, channelCount, 48000);
    bytes.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), WAV_HEADER_BYTES);
    const read = vi.fn((start: number, end: number) => Promise.resolve(bytes.buffer.slice(start, end)));
    const slice = vi.fn((start: number, end: number) => {
        const isHeaderRead = start === 0 && end === WAV_HEADER_BYTES;
        const isPcmRead = start >= WAV_HEADER_BYTES && end - start <= MAX_PCM_READ_BYTES && end <= bytes.length;
        if (!isHeaderRead && !isPcmRead) {
            throw new Error(`Read exceeded the permitted PCM window: ${start}..${end}`);
        }
        return { arrayBuffer: () => read(start, end) };
    });
    const snapshot = {
        size: bytes.length,
        slice,
        arrayBuffer: vi.fn(() => Promise.reject(new Error('Unexpected whole recording read'))),
    };
    const getFile = vi.fn().mockResolvedValue(snapshot);
    const getFileHandle = vi.fn().mockResolvedValue({ getFile });
    const removeEntry = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, 'storage', {
        configurable: true,
        value: { getDirectory: vi.fn().mockResolvedValue({ getFileHandle, removeEntry }) },
    });
    return { getFileHandle, getFile, snapshot, slice, read, removeEntry };
}

function finalized(frameCount: number, sampleZeroContextFrame: number | null = 23) {
    return { type: 'finalized', channelCount: 1, frameCount, sampleZeroContextFrame, sampleRate: 48000 };
}

function paired_meta_file(tempFile: string): string {
    const takeId = parseRecordingTempId(tempFile);
    if (takeId === null) {
        throw new Error(`Expected rec-tmp-*.pcm temp file, got ${tempFile}`);
    }
    return recordingMetaFileName(takeId);
}

describe('stopAudioRecording', () => {
    let media_track_stop: ReturnType<typeof vi.fn>;
    let source_disconnect: Mock<() => void>;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        FakeWorker.last = null;
        FakeAudioWorkletNode.last = null;
        media_track_stop = vi.fn();
        source_disconnect = vi.fn<() => void>();
        audioRecordingStore.set({ isRecording: false, micPermissionGranted: false });
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            value: {
                getUserMedia: vi.fn().mockResolvedValue({
                    getTracks: () => [{ stop: media_track_stop }],
                    getAudioTracks: () => [{ getSettings: () => ({ channelCount: 1 }) }],
                }),
            },
            configurable: true,
        });
        vi.mocked(audioEngine.context.createMediaStreamSource).mockReturnValue(
            make_media_stream_source(source_disconnect)
        );
        vi.mocked(audioEngine.context.decodeAudioData).mockReset();
        vi.mocked(audioEngine.context.decodeAudioData).mockRejectedValue(new Error('Unexpected recording decode'));
        vi.mocked(audioEngine.context.createBuffer).mockReset();
        vi.mocked(audioEngine.context.createBuffer).mockImplementation((channels, frames, rate) =>
            make_audio_buffer(frames, rate, channels === 2 ? 2 : 1)
        );
        mock_recording_storage();
        vi.stubGlobal('SharedArrayBuffer', ArrayBuffer);
        vi.stubGlobal('Worker', FakeWorker);
        vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
        vi.stubGlobal('URL', class {});
    });

    afterEach(async () => {
        const stopped = stopAudioRecording();
        vi.advanceTimersByTime(5_000);
        await stopped;
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    async function startAndArm(
        trackId: string,
        onTerminal: Parameters<typeof startAudioRecording>[1] = vi.fn(),
        hasBrowserStopClock?: () => boolean
    ): Promise<{
        worker: FakeWorker;
        worklet: FakeAudioWorkletNode;
    }> {
        const observer = hasBrowserStopClock ? Object.assign(() => {}, { hasBrowserStopClock }) : undefined;
        await expect(startAudioRecording(trackId, onTerminal, undefined, observer)).resolves.toBe(true);
        await Promise.resolve();
        await Promise.resolve();
        const worker = FakeWorker.last;
        const worklet = FakeAudioWorkletNode.last;
        if (!worker || !worklet) {
            throw new Error('recording test doubles were not created');
        }
        worker.emit({ type: 'ready' });
        return { worker, worklet };
    }

    it.each([
        { mismatch: 'request frame', producer: { prefixEndFrame: 25 }, workerZero: 23 },
        { mismatch: 'missing gap history', producer: { prefixFrameCount: null }, workerZero: 23 },
        { mismatch: 'impossible prefix length', producer: { prefixFrameCount: 2 }, workerZero: 23 },
        { mismatch: 'producer sample zero', producer: { sampleZeroContextFrame: 22 }, workerZero: 23 },
        { mismatch: 'worker sample zero', producer: {}, workerZero: 22 },
    ])('refuses a manual Stop receipt with $mismatch', async ({ producer, workerZero }) => {
        const onTerminal = vi.fn();
        const { worker, worklet } = await startAndArm('manual-stop', onTerminal, () => true);
        const init = worklet.port.postMessage.mock.calls[0]?.[0] as { sab: SharedArrayBuffer };
        const control = new Int32Array(init.sab, 0, RECORDING_RING_CONTROL_INTS);
        storeRecordingSampleZeroContextFrame(control, 23);
        storeRecordingSampleCount(control, 2);
        const stopped = stopAudioRecording({ context: audioEngine.context, contextSeconds: 24 / 48000 });
        expect(worklet.port.postMessage).toHaveBeenLastCalledWith({ type: 'stop', prefixEndFrame: 24 });
        worklet.emit({
            type: 'stopped',
            prefixEndFrame: 24,
            publishedSampleCount: 2,
            prefixFrameCount: 1,
            sampleZeroContextFrame: 23,
            ...producer,
        });
        const expectedMessage = workerZero !== 23 ? { type: 'stop', expectedFinalSampleCount: 2 } : { type: 'start' };
        expect(worker.postMessage).toHaveBeenLastCalledWith(expectedMessage);
        if (workerZero !== 23) {
            worker.emit(finalized(2, workerZero));
        }
        await stopped;
        expect(onTerminal).toHaveBeenCalledExactlyOnceWith({ kind: 'failed', reason: 'invalid-capture-metadata' });
        expect(audioEngine.context.createBuffer).not.toHaveBeenCalled();
    });

    it('rejects without a terminal callback when setup fails after session registration', async () => {
        class InitFailWorker extends FakeWorker {
            override postMessage = vi.fn(() => {
                throw new Error('worker init failed');
            });
        }
        vi.stubGlobal('Worker', InitFailWorker);
        const onTerminal = vi.fn();

        await expect(startAudioRecording('track-init-fail', onTerminal)).rejects.toMatchObject({
            cause: new Error('worker init failed'),
        });

        expect(onTerminal).not.toHaveBeenCalled();
        expect(activeSessions.get('track-init-fail')).toBeUndefined();
        expect(audioRecordingStore.value?.isRecording).toBe(false);
        expect(FakeWorker.last?.terminate).toHaveBeenCalledOnce();
        expect(source_disconnect).toHaveBeenCalledOnce();
        expect(media_track_stop).toHaveBeenCalledOnce();
    });

    it('waits for the captured producer stop acknowledgment before draining and releasing nodes', async () => {
        const { worker, worklet } = await startAndArm('track-stop');
        expect(audioRecordingStore.value?.isRecording).toBe(true);

        // Left in flight: the worker never delivers here, so the afterEach flush timeout settles the stop.
        void stopAudioRecording();

        expect(worklet.port.postMessage).toHaveBeenCalledWith({ type: 'stop' });
        expect(worker.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'stop' }));
        expect(worklet.disconnect).not.toHaveBeenCalled();
        expect(source_disconnect).not.toHaveBeenCalled();
        expect(media_track_stop).not.toHaveBeenCalled();

        worklet.emit({ type: 'stopped', publishedSampleCount: 256 });

        expect(worker.postMessage).toHaveBeenCalledWith({ type: 'stop', expectedFinalSampleCount: 256 });
        expect(worklet.disconnect).toHaveBeenCalledTimes(1);
        expect(source_disconnect).toHaveBeenCalledTimes(1);
        expect(media_track_stop).toHaveBeenCalledTimes(1);
        expect(audioRecordingStore.value?.isRecording).toBe(false);
    });

    it('resolves Stop after bounded sequential reads fill the exact capture PCM and final tail', async () => {
        const pcm = Float32Array.from(
            { length: 2 * FRAMES_PER_READ + 137 },
            (_, index) => Math.imul(index + 1, 0x9e37_79b1) / 0x8000_0000
        );
        const { getFileHandle, getFile, snapshot, slice, read, removeEntry } = mock_recording_storage(pcm);
        const firstRead = Promise.withResolvers<ArrayBuffer>();
        const defaultRead = read.getMockImplementation()!;
        read.mockImplementation((start: number, end: number) =>
            start === WAV_HEADER_BYTES ? firstRead.promise : defaultRead(start, end)
        );
        const deliveryOrder: string[] = [];
        const onTerminal = vi.fn((_result: RecordingResult) => {
            deliveryOrder.push('callback');
        });
        const { worker, worklet } = await startAndArm('track-flush', onTerminal);
        const stopping = stopAudioRecording().then(() => deliveryOrder.push('settled'));

        worklet.emit({ type: 'stopped', publishedSampleCount: pcm.length });
        expect(worklet.disconnect).toHaveBeenCalledOnce();
        expect(source_disconnect).toHaveBeenCalledOnce();
        expect(media_track_stop).toHaveBeenCalledOnce();
        const zeroFrame = 0x1_0000_0000 + 5;
        worker.emit(finalized(pcm.length, zeroFrame));
        await vi.waitFor(() =>
            expect(read).toHaveBeenCalledWith(WAV_HEADER_BYTES, WAV_HEADER_BYTES + MAX_PCM_READ_BYTES)
        );
        expect(removeEntry).not.toHaveBeenCalled();
        expect(deliveryOrder).toEqual([]);
        vi.advanceTimersByTime(5_000);
        expect(onTerminal).not.toHaveBeenCalled();

        firstRead.resolve(pcm.slice(0, FRAMES_PER_READ).buffer);
        await stopping;

        expect(getFileHandle.mock.calls).toEqual([[session_temp_file(worker)]]);
        expect(getFile).toHaveBeenCalledOnce();
        expect(slice.mock.calls).toEqual([
            [0, WAV_HEADER_BYTES],
            [WAV_HEADER_BYTES, WAV_HEADER_BYTES + MAX_PCM_READ_BYTES],
            [WAV_HEADER_BYTES + MAX_PCM_READ_BYTES, WAV_HEADER_BYTES + 2 * MAX_PCM_READ_BYTES],
            [WAV_HEADER_BYTES + 2 * MAX_PCM_READ_BYTES, WAV_HEADER_BYTES + pcm.byteLength],
        ]);
        expect(read.mock.calls).toEqual(slice.mock.calls);
        expect(snapshot.arrayBuffer).not.toHaveBeenCalled();
        expect(audioEngine.context.decodeAudioData).not.toHaveBeenCalled();
        expect(audioEngine.context.createBuffer).toHaveBeenCalledWith(1, pcm.length, 48000);
        expect(deliveryOrder).toEqual(['callback', 'settled']);
        expect(onTerminal).toHaveBeenCalledOnce();
        const result = onTerminal.mock.calls[0]?.[0];
        if (result?.kind !== 'completed') {
            throw new Error('Expected completed capture');
        }
        expect(result.sampleZeroContextFrame).toBe(zeroFrame);
        expect(result.sampleRate).toBe(48000);
        expect(result.buffer.length).toBe(pcm.length);
        expect(result.buffer.sampleRate).toBe(48000);
        expect(result.buffer.numberOfChannels).toBe(1);
        expect(new Uint8Array(result.buffer.getChannelData(0).buffer)).toEqual(new Uint8Array(pcm.buffer));
        expect(activeSessions.get('track-flush')).toBeUndefined();
        expect(worker.terminate).toHaveBeenCalledOnce();
        const flushTempFile = session_temp_file(worker);
        await vi.waitFor(() =>
            expect(removeEntry.mock.calls).toEqual([[flushTempFile], [paired_meta_file(flushTempFile)]])
        );
    });

    it('ignores finalized receipts before both Stop and the producer acknowledgment', async () => {
        const { getFile } = mock_recording_storage();
        const onTerminal = vi.fn();
        const { worker, worklet } = await startAndArm('track-early-finalized', onTerminal);
        worker.emit(finalized(2));

        const stopping = stopAudioRecording();
        worker.emit(finalized(2));
        expect(getFile).not.toHaveBeenCalled();
        expect(onTerminal).not.toHaveBeenCalled();
        expect(worker.terminate).not.toHaveBeenCalled();
        worklet.emit({ type: 'stopped', publishedSampleCount: 2 });
        worker.emit(finalized(2));

        await stopping;
        expect(getFile).toHaveBeenCalledOnce();
        expect(onTerminal).toHaveBeenCalledOnce();
        expect(onTerminal).toHaveBeenCalledWith(expect.objectContaining({ kind: 'completed' }));
    });

    it('ignores a late ready event after stop has become terminal', async () => {
        const onTerminal = vi.fn();
        await expect(startAudioRecording('track-late-ready', onTerminal)).resolves.toBe(true);
        const worker = FakeWorker.last;
        const worklet = FakeAudioWorkletNode.last;
        if (!worker || !worklet) {
            throw new Error('Expected recording test doubles');
        }

        const stopping = stopAudioRecording();
        worker.emit({ type: 'ready' });

        expect(worklet.port.postMessage).not.toHaveBeenCalledWith({ type: 'start' });
        expect(worker.postMessage).not.toHaveBeenCalledWith({ type: 'start' });
        expect(audioRecordingStore.value?.isRecording).toBe(false);

        worklet.emit({ type: 'stopped', publishedSampleCount: 0 });
        expect(worker.postMessage).toHaveBeenCalledWith({ type: 'stop', expectedFinalSampleCount: 0 });
        worker.emit(finalized(0, null));
        await stopping;

        expect(onTerminal).toHaveBeenCalledOnce();
        expect(onTerminal).toHaveBeenCalledWith({ kind: 'failed', reason: 'empty-wav' });
    });

    it('terminates the worker when its recording session fails', async () => {
        const { removeEntry } = mock_recording_storage();
        const onTerminal = vi.fn();
        await expect(startAudioRecording('track-worker-error', onTerminal)).resolves.toBe(true);
        const worker = FakeWorker.last;
        if (!worker) {
            throw new Error('Expected recording worker');
        }
        const tempFile = session_temp_file(worker);

        worker.onerror?.({});
        await Promise.resolve();
        await Promise.resolve();

        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(onTerminal).toHaveBeenCalledOnce();
        expect(onTerminal).toHaveBeenCalledWith({ kind: 'failed', reason: 'worker-crash' });
        // A crash carries no message payload, so the session's own name is
        // what settlement removes.
        expect(removeEntry).toHaveBeenCalledWith(tempFile);
    });

    it('removes the session temp file when the take settles empty', async () => {
        vi.stubGlobal('crypto', { randomUUID: () => 'failure-first-take' });
        const { removeEntry } = mock_recording_storage();
        const onTerminal = vi.fn();
        const { worker, worklet } = await startAndArm('track-empty-take', onTerminal);

        const stopping = stopAudioRecording();
        worklet.emit({ type: 'stopped', publishedSampleCount: 0 });
        worker.emit(finalized(0, null));
        await stopping;
        await Promise.resolve();
        await Promise.resolve();

        expect(onTerminal).toHaveBeenCalledWith({ kind: 'failed', reason: 'empty-wav' });
        expect(removeEntry).toHaveBeenCalledWith('rec-tmp-failure-first-take.pcm');
    });

    it('removes the session temp file when the worker abandons an integrity-failed take', async () => {
        const { removeEntry } = mock_recording_storage();
        const onTerminal = vi.fn();
        const { worker } = await startAndArm('track-worker-integrity-error', onTerminal);
        const tempFile = session_temp_file(worker);

        worker.emit({ type: 'error', message: 'Recording ring overrun' });
        await Promise.resolve();
        await Promise.resolve();

        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(onTerminal).toHaveBeenCalledOnce();
        expect(onTerminal).toHaveBeenCalledWith({ kind: 'failed', reason: 'worker-error' });
        expect(removeEntry).toHaveBeenCalledWith(tempFile);
    });

    it('tears down the captured session when the producer never acknowledges stop', async () => {
        const onTerminal = vi.fn();
        const { worker, worklet } = await startAndArm('track-stall', onTerminal);

        const stopped = stopAudioRecording();
        expect(worker.terminate).not.toHaveBeenCalled();
        vi.advanceTimersByTime(5_000);
        await stopped;

        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(worklet.disconnect).toHaveBeenCalledOnce();
        expect(source_disconnect).toHaveBeenCalledOnce();
        expect(media_track_stop).toHaveBeenCalledOnce();
        expect(onTerminal).toHaveBeenCalledOnce();
        expect(onTerminal).toHaveBeenCalledWith({ kind: 'failed', reason: 'flush-timeout' });

        const restart = await startAndArm('track-stall');
        expect(restart.worker).toBeInstanceOf(FakeWorker);
    });

    it('keeps the original flush deadline after ACK and sends the final worker stop only once', async () => {
        const { worker, worklet } = await startAndArm('track-ok');

        const stopped = stopAudioRecording();
        vi.advanceTimersByTime(4_000);
        worklet.emit({ type: 'stopped', publishedSampleCount: 128 });
        worklet.emit({ type: 'stopped', publishedSampleCount: 256 });

        expect(worker.postMessage).toHaveBeenCalledTimes(3);
        expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'stop', expectedFinalSampleCount: 128 });
        vi.advanceTimersByTime(999);
        expect(worker.terminate).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(worker.terminate).toHaveBeenCalledOnce();
        await stopped;
    });

    it('does not force-terminate when the worker flushes within the acknowledgment deadline', async () => {
        const { worker, worklet } = await startAndArm('track-flush-ok');

        const stopped = stopAudioRecording();
        worklet.emit({ type: 'stopped', publishedSampleCount: 0 });
        worker.emit(finalized(0, null));
        await Promise.resolve();

        const calls_after_flush = worker.terminate.mock.calls.length;
        vi.advanceTimersByTime(5_000);
        expect(worker.terminate.mock.calls.length).toBe(calls_after_flush);
        await stopped;
    });

    it.each([
        ['missing frame', { sampleRate: 48000 }],
        ['mismatched channel count', { channelCount: 2, sampleZeroContextFrame: 23, sampleRate: 48000 }],
        ['negative frame', { sampleZeroContextFrame: -1, sampleRate: 48000 }],
        ['mismatched sample rate', { sampleZeroContextFrame: 23, sampleRate: 44100 }],
        ['non-numeric sample rate', { sampleZeroContextFrame: 23, sampleRate: '48000' }],
        ['understated frame count', { frameCount: 1, sampleZeroContextFrame: 23, sampleRate: 48000 }],
        ['false empty take', { frameCount: 0, sampleZeroContextFrame: null, sampleRate: 48000 }],
    ])('rejects finalized delivery with %s metadata before opening the backing', async (_label, metadata) => {
        const { removeEntry, getFile } = mock_recording_storage();
        const onTerminal = vi.fn();
        const { worker, worklet } = await startAndArm(`track-invalid-metadata-${String(_label)}`, onTerminal);
        const tempFile = session_temp_file(worker);

        const stopping = stopAudioRecording();
        worklet.emit({ type: 'stopped', publishedSampleCount: 2 });
        worker.emit({ type: 'finalized', channelCount: 1, frameCount: 2, ...metadata });
        await stopping;
        await Promise.resolve();
        await Promise.resolve();

        expect(getFile).not.toHaveBeenCalled();
        expect(onTerminal).toHaveBeenCalledOnce();
        expect(onTerminal).toHaveBeenCalledWith({ kind: 'failed', reason: 'invalid-capture-metadata' });
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(removeEntry).toHaveBeenCalledWith(tempFile);
    });

    it.each(['truncated snapshot', 'truncated window', 'failed read', 'failed copy'] as const)(
        'retires the entire take on %s without delivering partial PCM',
        async (failure) => {
            const pcm = new Float32Array(FRAMES_PER_READ + 2).fill(0.25);
            const { removeEntry, snapshot, read } = mock_recording_storage(pcm);
            if (failure === 'truncated snapshot') {
                snapshot.size -= Float32Array.BYTES_PER_ELEMENT;
            }
            if (failure === 'truncated window') {
                let pcmRead = 0;
                const defaultRead = read.getMockImplementation()!;
                read.mockImplementation((start: number, end: number) => {
                    if (start < WAV_HEADER_BYTES) {
                        return defaultRead(start, end);
                    }
                    pcmRead += 1;
                    if (pcmRead === 2) {
                        return Promise.resolve(Float32Array.of(0.25).buffer);
                    }
                    return Promise.resolve(pcm.slice(0, FRAMES_PER_READ).buffer);
                });
            }
            if (failure === 'failed read') {
                let pcmRead = 0;
                const defaultRead = read.getMockImplementation()!;
                read.mockImplementation((start: number, end: number) => {
                    if (start < WAV_HEADER_BYTES) {
                        return defaultRead(start, end);
                    }
                    pcmRead += 1;
                    if (pcmRead === 2) {
                        return Promise.reject(new Error('Backing read failed'));
                    }
                    return Promise.resolve(pcm.slice(0, FRAMES_PER_READ).buffer);
                });
            }
            if (failure === 'failed copy') {
                const buffer = make_audio_buffer(pcm.length, 48000);
                const copy = buffer.copyToChannel;
                vi.spyOn(buffer, 'copyToChannel')
                    .mockImplementationOnce(copy)
                    .mockImplementationOnce(() => {
                        throw new Error('PCM copy failed');
                    });
                vi.mocked(audioEngine.context.createBuffer).mockReturnValueOnce(buffer);
            }
            const onTerminal = vi.fn();
            const { worker, worklet } = await startAndArm('track-read-failed', onTerminal);

            const stopping = stopAudioRecording();
            worklet.emit({ type: 'stopped', publishedSampleCount: pcm.length });
            worker.emit(finalized(pcm.length));
            await stopping;

            const pcmReads = read.mock.calls.filter(([start]) => start >= WAV_HEADER_BYTES);
            expect(pcmReads).toHaveLength(failure === 'truncated snapshot' ? 0 : 2);
            expect(onTerminal).toHaveBeenCalledOnce();
            expect(onTerminal).toHaveBeenCalledWith({ kind: 'failed', reason: 'pcm-read-failed' });
            expect(worker.terminate).toHaveBeenCalledOnce();
            expect(activeSessions.get('track-read-failed')).toBeUndefined();
            expect(audioRecordingStore.value?.isRecording).toBe(false);
            const failedTempFile = session_temp_file(worker);
            await vi.waitFor(() =>
                expect(removeEntry.mock.calls).toEqual([[failedTempFile], [paired_meta_file(failedTempFile)]])
            );
        }
    );

    it('cleans up and resolves stop when the terminal callback throws', async () => {
        const callbackError = new Error('consumer failed');
        const onTerminal = vi.fn(() => {
            throw callbackError;
        });
        const { worker, worklet } = await startAndArm('track-callback-error', onTerminal);

        const stopping = stopAudioRecording();
        worklet.emit({ type: 'stopped', publishedSampleCount: 2 });
        worker.emit(finalized(2, 0));
        await stopping;

        expect(onTerminal).toHaveBeenCalledOnce();
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(activeSessions.get('track-callback-error')).toBeUndefined();
        expect(audioRecordingStore.value?.isRecording).toBe(false);
        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ cause: callbackError }));
    });

    it('ignores a queued stale acknowledgment after the same track has a replacement session', async () => {
        const original = await startAndArm('track-stale-ack');
        const originalSession = activeSessions.get('track-stale-ack');
        if (!originalSession) {
            throw new Error('Expected original recording session');
        }
        const stopped = stopAudioRecording();
        const queuedOriginalAck = original.worklet.port.onmessage;
        const originalMessageCount = original.worker.postMessage.mock.calls.length;
        vi.advanceTimersByTime(5_000);

        const replacement = await startAndArm('track-stale-ack');
        queuedOriginalAck?.({ data: { type: 'stopped', publishedSampleCount: 42 } });

        expect(original.worker.postMessage).toHaveBeenCalledTimes(originalMessageCount);
        expect(originalSession.producerStopFrameCount).toBeNull();
        expect(replacement.worker.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'stop' }));
        expect(replacement.worker.terminate).not.toHaveBeenCalled();
        expect(replacement.worklet.disconnect).not.toHaveBeenCalled();
        expect(activeSessions.get('track-stale-ack')).not.toBe(originalSession);
        expect(audioRecordingStore.value?.isRecording).toBe(true);
        await stopped;
    });

    it('retains a cancelled take through its pending read and leaves a same-track successor alone', async () => {
        const pcm = new Float32Array(FRAMES_PER_READ + 2).fill(0.5);
        const { getFileHandle, read, removeEntry } = mock_recording_storage(pcm);
        const firstRead = Promise.withResolvers<ArrayBuffer>();
        const defaultRead = read.getMockImplementation()!;
        read.mockImplementation((start: number, end: number) =>
            start === WAV_HEADER_BYTES ? firstRead.promise : defaultRead(start, end)
        );
        const originalTerminal = vi.fn();
        const original = await startAndArm('track-stale-read', originalTerminal);
        const tempFile = session_temp_file(original.worker);

        const originalStopping = stopAudioRecording();
        original.worklet.emit({ type: 'stopped', publishedSampleCount: pcm.length });
        original.worker.emit(finalized(pcm.length));
        await vi.waitFor(() =>
            expect(read).toHaveBeenCalledWith(WAV_HEADER_BYTES, WAV_HEADER_BYTES + MAX_PCM_READ_BYTES)
        );

        original.worker.emit(finalized(1));
        expect(originalTerminal).not.toHaveBeenCalled();
        original.worker.onerror?.({});
        await originalStopping;
        expect(originalTerminal).toHaveBeenCalledOnce();
        expect(originalTerminal).toHaveBeenCalledWith({ kind: 'failed', reason: 'worker-crash' });
        expect(removeEntry).not.toHaveBeenCalled();

        const successorTerminal = vi.fn();
        const successor = await startAndArm('track-stale-read', successorTerminal);
        const successorSession = activeSessions.get('track-stale-read');
        expect(session_temp_file(successor.worker)).not.toBe(tempFile);
        original.worker.emit(finalized(pcm.length));
        firstRead.resolve(pcm.slice(0, FRAMES_PER_READ).buffer);
        await vi.waitFor(() => expect(removeEntry.mock.calls).toEqual([[tempFile], [paired_meta_file(tempFile)]]));

        expect(getFileHandle.mock.calls).toEqual([[tempFile]]);
        expect(read.mock.calls.filter(([start]) => start >= WAV_HEADER_BYTES)).toHaveLength(1);
        expect(originalTerminal).toHaveBeenCalledOnce();
        expect(successorTerminal).not.toHaveBeenCalled();
        expect(activeSessions.get('track-stale-read')).toBe(successorSession);
        expect(audioRecordingStore.value?.isRecording).toBe(true);
        expect(original.worker.terminate).toHaveBeenCalledOnce();
        expect(original.worklet.disconnect).toHaveBeenCalledOnce();
        expect(source_disconnect).toHaveBeenCalledOnce();
        expect(media_track_stop).toHaveBeenCalledOnce();
        expect(successor.worker.terminate).not.toHaveBeenCalled();
        expect(successor.worklet.disconnect).not.toHaveBeenCalled();
    });

    it('does not let a stale captured timeout tear down a same-track successor', async () => {
        await startAndArm('track-stale-timer');
        // Left in flight: the original session is replaced below, so this stop settles only with the successor.
        void stopAudioRecording();
        const originalSession = activeSessions.get('track-stale-timer');
        if (!originalSession) {
            throw new Error('Expected original recording session');
        }

        // A normal cleanup clears this timer. This deliberately preserves a
        // stale timer while replacing the map entry to prove its identity
        // guard cannot clean the successor's worker, nodes, or recording flag.
        activeSessions.delete('track-stale-timer');
        const successor = await startAndArm('track-stale-timer');
        vi.advanceTimersByTime(5_000);

        expect(successor.worker.terminate).not.toHaveBeenCalled();
        expect(successor.worklet.disconnect).not.toHaveBeenCalled();
        expect(activeSessions.get('track-stale-timer')).not.toBe(originalSession);
        expect(audioRecordingStore.value?.isRecording).toBe(true);

        terminateRecordingWorker(originalSession);
        cleanupNodesForRecordingSession(originalSession);
    });

    it('stops each of two distinct streams exactly once when both sessions end', async () => {
        const firstTrackStop = vi.fn();
        const secondTrackStop = vi.fn();
        const firstStream = { getTracks: () => [{ stop: firstTrackStop }] } as unknown as MediaStream;
        const secondStream = { getTracks: () => [{ stop: secondTrackStop }] } as unknown as MediaStream;
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia)
            .mockResolvedValueOnce(firstStream)
            .mockResolvedValueOnce(secondStream);

        await expect(startAudioRecording('track-distinct-a', vi.fn())).resolves.toBe(true);
        const firstWorklet = FakeAudioWorkletNode.last;
        if (!firstWorklet) {
            throw new Error('Expected first recording worklet');
        }
        // Decouple the cached pointer from the still-owned first stream — the
        // ownership shape concurrent pre-fix acquisition left behind, where a
        // global count stopped only whichever stream the pointer held last.
        sharedStreamState.streams.clear();
        await expect(startAudioRecording('track-distinct-b', vi.fn())).resolves.toBe(true);
        const secondWorklet = FakeAudioWorkletNode.last;
        if (!secondWorklet) {
            throw new Error('Expected second recording worklet');
        }

        expect(globalThis.navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);

        // Left in flight: the workers never deliver here, so the afterEach flush timeout settles the stop.
        void stopAudioRecording();
        firstWorklet.emit({ type: 'stopped', publishedSampleCount: 0 });
        secondWorklet.emit({ type: 'stopped', publishedSampleCount: 0 });

        expect(firstTrackStop).toHaveBeenCalledTimes(1);
        expect(secondTrackStop).toHaveBeenCalledTimes(1);
    });

    it.each(['storage-write-failed', 'ring-overrun'] as const)(
        'delivers partial PCM on %s and retains OPFS files until finalizeTempFile decides',
        async (reason) => {
            const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
            const lockManager = createControlledLockManager();
            Object.defineProperty(navigator, 'locks', { configurable: true, value: lockManager.locks });
            try {
                const pcm = Float32Array.of(0.125, -0.25, 0.5, -0.75);
                const { removeEntry } = mock_recording_storage(pcm);
                const onTerminal = vi.fn();
                const { worker } = await startAndArm('track-partial-worker', onTerminal);
                const tempFile = session_temp_file(worker);
                const metaFile = paired_meta_file(tempFile);
                const takeId = parseRecordingTempId(tempFile)!;

                worker.emit({
                    type: 'partial',
                    frameCount: pcm.length,
                    channelCount: 1,
                    sampleZeroContextFrame: 40,
                    sampleRate: 48000,
                    reason,
                    message: 'stopped early',
                    headerPatched: true,
                });

                await vi.waitFor(() => expect(onTerminal).toHaveBeenCalledOnce());
                const result = onTerminal.mock.calls[0]?.[0] as RecordingResult;
                if (result.kind !== 'partial') {
                    throw new Error(`Expected partial result, got ${result.kind}`);
                }
                expect(result.reason).toBe(reason);
                expect(result.frameCount).toBe(4);
                expect(result.sampleZeroContextFrame).toBe(40);
                expect(Array.from(result.buffer.getChannelData(0))).toEqual(Array.from(pcm));
                expect(removeEntry).not.toHaveBeenCalled();

                // Lock stays held until finalizeTempFile settles.
                expect(
                    await lockManager.locks.request(recordingLockName(takeId), { ifAvailable: true }, (l) => Boolean(l))
                ).toBe(false);

                await result.finalizeTempFile('committed');
                expect(removeEntry.mock.calls).toEqual([[tempFile], [metaFile]]);
                expect(
                    await lockManager.locks.request(recordingLockName(takeId), { ifAvailable: true }, (l) => Boolean(l))
                ).toBe(true);
            } finally {
                if (originalLocks) {
                    Object.defineProperty(navigator, 'locks', originalLocks);
                } else {
                    Reflect.deleteProperty(navigator, 'locks');
                }
            }
        }
    );

    it('preserves OPFS files while releasing the Web Lock when finalizeTempFile receives preserve-for-recovery', async () => {
        const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
        const lockManager = createControlledLockManager();
        Object.defineProperty(navigator, 'locks', { configurable: true, value: lockManager.locks });
        try {
            const pcm = Float32Array.of(0.25, -0.5, 0.75);
            const { removeEntry } = mock_recording_storage(pcm);
            const onTerminal = vi.fn();
            const { worker } = await startAndArm('track-partial-preserve', onTerminal);
            const tempFile = session_temp_file(worker);
            const takeId = parseRecordingTempId(tempFile)!;

            worker.emit({
                type: 'partial',
                frameCount: pcm.length,
                channelCount: 1,
                sampleZeroContextFrame: 100,
                sampleRate: 48000,
                reason: 'storage-write-failed',
                message: 'disk full',
                headerPatched: false,
            });

            await vi.waitFor(() => expect(onTerminal).toHaveBeenCalledOnce());
            const result = onTerminal.mock.calls[0]?.[0] as RecordingResult;
            if (result.kind !== 'partial') {
                throw new Error(`Expected partial result, got ${result.kind}`);
            }

            await result.finalizeTempFile('preserve-for-recovery');
            expect(removeEntry).not.toHaveBeenCalled();
            expect(
                await lockManager.locks.request(recordingLockName(takeId), { ifAvailable: true }, (l) => Boolean(l))
            ).toBe(true);
        } finally {
            if (originalLocks) {
                Object.defineProperty(navigator, 'locks', originalLocks);
            } else {
                Reflect.deleteProperty(navigator, 'locks');
            }
        }
    });

    it('recovers flushed OPFS frames on worker crash and flush timeout', async () => {
        const pcm = Float32Array.of(0.25, -0.5, 0.125);
        mock_recording_storage(pcm);

        const crashTerminal = vi.fn();
        const crashed = await startAndArm('track-crash-flushed', crashTerminal);
        const crashInit = crashed.worklet.port.postMessage.mock.calls[0]?.[0] as { sab: SharedArrayBuffer };
        const crashControl = new Int32Array(crashInit.sab, 0, RECORDING_RING_CONTROL_INTS);
        storeRecordingSampleZeroContextFrame(crashControl, 55);
        storeRecordingSampleCount(crashControl, 3);
        crashed.worker.onerror?.({});

        await vi.waitFor(() => expect(crashTerminal).toHaveBeenCalledOnce());
        expect(crashTerminal.mock.calls[0]?.[0]).toMatchObject({
            kind: 'partial',
            reason: 'worker-crash',
            sampleZeroContextFrame: 55,
            frameCount: 3,
        });

        const timeoutTerminal = vi.fn();
        const timedOut = await startAndArm('track-timeout-flushed', timeoutTerminal);
        const timeoutInit = timedOut.worklet.port.postMessage.mock.calls[0]?.[0] as { sab: SharedArrayBuffer };
        const timeoutControl = new Int32Array(timeoutInit.sab, 0, RECORDING_RING_CONTROL_INTS);
        storeRecordingSampleZeroContextFrame(timeoutControl, 77);
        storeRecordingSampleCount(timeoutControl, 3);
        const stopping = stopAudioRecording();
        await vi.advanceTimersByTimeAsync(5_000);
        await stopping;

        expect(timeoutTerminal).toHaveBeenCalledOnce();
        expect(timeoutTerminal.mock.calls[0]?.[0]).toMatchObject({
            kind: 'partial',
            reason: 'flush-timeout',
            sampleZeroContextFrame: 77,
            frameCount: 3,
        });
    });

    it('settles failed instead of partial when control ring reports protocol-error on crash or timeout', async () => {
        const pcm = Float32Array.of(0.25, -0.5, 0.125);
        mock_recording_storage(pcm);

        const crashTerminal = vi.fn();
        const crashed = await startAndArm('track-protocol-error-crash', crashTerminal);
        const crashInit = crashed.worklet.port.postMessage.mock.calls[0]?.[0] as { sab: SharedArrayBuffer };
        const crashControl = new Int32Array(crashInit.sab, 0, RECORDING_RING_CONTROL_INTS);
        publishInvalidRecordingInput(crashControl);
        crashed.worker.onerror?.({});

        expect(crashTerminal).toHaveBeenCalledExactlyOnceWith({ kind: 'failed', reason: 'worker-crash' });

        const timeoutTerminal = vi.fn();
        const timedOut = await startAndArm('track-protocol-error-timeout', timeoutTerminal);
        const timeoutInit = timedOut.worklet.port.postMessage.mock.calls[0]?.[0] as { sab: SharedArrayBuffer };
        const timeoutControl = new Int32Array(timeoutInit.sab, 0, RECORDING_RING_CONTROL_INTS);
        publishInvalidRecordingInput(timeoutControl);
        const stopping = stopAudioRecording();
        await vi.advanceTimersByTimeAsync(5_000);
        await stopping;

        expect(timeoutTerminal).toHaveBeenCalledExactlyOnceWith({ kind: 'failed', reason: 'flush-timeout' });
    });

    it('delivers stereo PCM with right-only signal intact and supports stereo manual Stop prefix', async () => {
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia).mockResolvedValue({
            getTracks: () => [{ stop: media_track_stop }],
            getAudioTracks: () => [{ getSettings: () => ({ channelCount: 2 }) }],
        } as unknown as MediaStream);
        const interleaved = Float32Array.of(0, 0.25, 0, -0.5, 0, 0.75);
        mock_recording_storage(interleaved, 2);

        const onStereo = vi.fn();
        const full = await startAndArm('track-stereo-full', onStereo);
        const stoppingFull = stopAudioRecording();
        full.worklet.emit({ type: 'stopped', publishedSampleCount: 6 });
        expect(full.worker.postMessage).toHaveBeenLastCalledWith({ type: 'stop', expectedFinalSampleCount: 6 });
        full.worker.emit({
            type: 'finalized',
            channelCount: 2,
            frameCount: 3,
            sampleZeroContextFrame: 10,
            sampleRate: 48000,
        });
        await stoppingFull;

        const fullResult = onStereo.mock.calls[0]?.[0] as RecordingResult;
        if (fullResult?.kind !== 'completed') {
            throw new Error(`Expected completed stereo result, got ${fullResult?.kind}`);
        }
        expect(fullResult.buffer.numberOfChannels).toBe(2);
        expect(fullResult.buffer.length).toBe(3);
        expect(Array.from(fullResult.buffer.getChannelData(0))).toEqual([0, 0, 0]);
        expect(Array.from(fullResult.buffer.getChannelData(1))).toEqual([0.25, -0.5, 0.75]);

        const onPrefix = vi.fn();
        const manual = await startAndArm('track-stereo-prefix', onPrefix, () => true);
        const init = manual.worklet.port.postMessage.mock.calls[0]?.[0] as { sab: SharedArrayBuffer };
        const control = new Int32Array(init.sab, 0, RECORDING_RING_CONTROL_INTS);
        storeRecordingSampleZeroContextFrame(control, 20);
        storeRecordingSampleCount(control, 6);
        const stoppingPrefix = stopAudioRecording({ context: audioEngine.context, contextSeconds: 22 / 48000 });
        manual.worklet.emit({
            type: 'stopped',
            prefixEndFrame: 22,
            publishedSampleCount: 6,
            prefixFrameCount: 2,
            sampleZeroContextFrame: 20,
        });
        manual.worker.emit({
            type: 'finalized',
            channelCount: 2,
            frameCount: 3,
            sampleZeroContextFrame: 20,
            sampleRate: 48000,
        });
        await stoppingPrefix;

        const prefixResult = onPrefix.mock.calls[0]?.[0] as RecordingResult;
        if (prefixResult?.kind !== 'completed') {
            throw new Error(`Expected completed stereo prefix result, got ${prefixResult?.kind}`);
        }
        expect(prefixResult.buffer.numberOfChannels).toBe(2);
        expect(prefixResult.buffer.length).toBe(2);
        expect(Array.from(prefixResult.buffer.getChannelData(0))).toEqual([0, 0]);
        expect(Array.from(prefixResult.buffer.getChannelData(1))).toEqual([0.25, -0.5]);
    });

    it('delivers stereo partial worker receipts and recovers stereo OPFS frames on crash or timeout', async () => {
        vi.mocked(globalThis.navigator.mediaDevices.getUserMedia).mockResolvedValue({
            getTracks: () => [{ stop: media_track_stop }],
            getAudioTracks: () => [{ getSettings: () => ({ channelCount: 2 }) }],
        } as unknown as MediaStream);
        const interleaved = Float32Array.of(0, 0.25, 0, -0.5, 0, 0.75);
        mock_recording_storage(interleaved, 2);

        const partialTerminal = vi.fn();
        const partial = await startAndArm('track-stereo-partial', partialTerminal);
        partial.worker.emit({
            type: 'partial',
            frameCount: 3,
            channelCount: 2,
            sampleZeroContextFrame: 40,
            sampleRate: 48000,
            reason: 'ring-overrun',
            message: 'ring overrun',
            headerPatched: true,
        });
        await vi.waitFor(() => expect(partialTerminal).toHaveBeenCalledOnce());
        const partialResult = partialTerminal.mock.calls[0]?.[0] as RecordingResult;
        if (partialResult?.kind !== 'partial') {
            throw new Error(`Expected partial stereo result, got ${partialResult?.kind}`);
        }
        expect(partialResult.buffer.numberOfChannels).toBe(2);
        expect(Array.from(partialResult.buffer.getChannelData(0))).toEqual([0, 0, 0]);
        expect(Array.from(partialResult.buffer.getChannelData(1))).toEqual([0.25, -0.5, 0.75]);
        await partialResult.finalizeTempFile('committed');

        const crashTerminal = vi.fn();
        const crashed = await startAndArm('track-stereo-crash', crashTerminal);
        const crashInit = crashed.worklet.port.postMessage.mock.calls[0]?.[0] as { sab: SharedArrayBuffer };
        const crashControl = new Int32Array(crashInit.sab, 0, RECORDING_RING_CONTROL_INTS);
        storeRecordingSampleZeroContextFrame(crashControl, 60);
        storeRecordingSampleCount(crashControl, 6);
        crashed.worker.onerror?.({});

        await vi.waitFor(() => expect(crashTerminal).toHaveBeenCalledOnce());
        const crashResult = crashTerminal.mock.calls[0]?.[0] as RecordingResult;
        if (crashResult?.kind !== 'partial') {
            throw new Error(`Expected crash recovery stereo result, got ${crashResult?.kind}`);
        }
        expect(crashResult.reason).toBe('worker-crash');
        expect(crashResult.buffer.numberOfChannels).toBe(2);
        expect(Array.from(crashResult.buffer.getChannelData(0))).toEqual([0, 0, 0]);
        expect(Array.from(crashResult.buffer.getChannelData(1))).toEqual([0.25, -0.5, 0.75]);
        await crashResult.finalizeTempFile('committed');
    });
});
