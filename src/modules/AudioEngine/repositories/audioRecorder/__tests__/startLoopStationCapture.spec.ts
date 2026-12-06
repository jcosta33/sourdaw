import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    publishInvalidRecordingInput,
    RECORDING_RING_CONTROL_INTS,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../../../models/RecordingRingProtocol';
import { audioEngine } from '../../createWebAudioEngine';
import { liveLoopRecordingTempFiles } from '../loopRecordingTempFiles';
import { startAudioRecording } from '../recording';
import { activeSessions, sharedStreamState, STOP_FLUSH_TIMEOUT_MS } from '../recordingSession';
import { startLoopStationCapture } from '../startLoopStationCapture';
import { stopAudioRecording } from '../stopAudioRecording';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock('../../createWebAudioEngine', () => ({
    audioEngine: {
        isAudioAvailable: () => true,
        resume: vi.fn().mockResolvedValue(undefined),
        context: {
            sampleRate: 48000,
            decodeAudioData: vi.fn(),
            createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
        },
    },
}));

class RecorderPort {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage = vi.fn<(data: { type: string; sab?: SharedArrayBuffer }) => void>();
    close = vi.fn();

    emit(data: unknown): void {
        this.onmessage?.({ data });
    }

    readControl(): Int32Array {
        const sab = this.postMessage.mock.calls.find(([message]) => message.type === 'init')?.[0].sab;
        if (!sab) throw new Error('No working capture ring was installed');
        return new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
    }

    publish(frame: number, sampleCount: number): void {
        const control = this.readControl();
        storeRecordingSampleZeroContextFrame(control, frame);
        storeRecordingSampleCount(control, sampleCount);
    }
}

class RecorderNode {
    port = new RecorderPort();
    disconnect = vi.fn();
    onprocessorerror = null;

    constructor(
        _context: BaseAudioContext,
        _name: string,
        readonly options?: AudioWorkletNodeOptions
    ) {
        nodes.push(this);
    }
}

class RecorderWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage = vi.fn();
    terminate = vi.fn();

    constructor() {
        workers.push(this);
    }

    emit(data: unknown): void {
        this.onmessage?.({ data });
    }
}

const nodes: RecorderNode[] = [];
const workers: RecorderWorker[] = [];
const removeEntry = vi.fn<(name: string) => Promise<void>>();
const getUserMedia = vi.fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>();

function makeStream(channelCount?: number) {
    const track = Object.assign(new EventTarget(), {
        stop: vi.fn(),
        readyState: 'live',
        getSettings: () => ({ channelCount, latency: 0.004 }),
    });
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
    return { stream, track };
}

function completedWav(channelCount: number, sampleCount: number): ArrayBuffer {
    const wav = new ArrayBuffer(44 + sampleCount * Float32Array.BYTES_PER_ELEMENT);
    new DataView(wav).setUint16(22, channelCount, true);
    return wav;
}

function complete(index: number, frame: number, sampleCount: number, channelCount: number): void {
    nodes[index]!.port.emit({ type: 'stopped', publishedSampleCount: sampleCount });
    workers[index]!.emit({
        type: 'wav',
        sampleZeroContextFrame: frame,
        sampleRate: 48000,
        buffer: completedWav(channelCount, sampleCount),
    });
}

function startSlot(slotId: string, inputId = 'microphone') {
    const handle = startLoopStationCapture({ slotId, trackId: 'same-track', inputId }, audioEngine);
    void handle.firstFrame.catch(() => undefined);
    return handle;
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    nodes.length = 0;
    workers.length = 0;
    vi.stubGlobal('AudioWorkletNode', RecorderNode);
    vi.stubGlobal('Worker', RecorderWorker);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: { getDirectory: () => Promise.resolve({ removeEntry }) },
    });
    removeEntry.mockResolvedValue(undefined);
    vi.mocked(audioEngine.context.decodeAudioData).mockImplementation((pcm) => {
        const channels = new DataView(pcm).getUint16(22, true);
        const frames = (pcm.byteLength - 44) / (Float32Array.BYTES_PER_ELEMENT * channels);
        return Promise.resolve({ length: frames, numberOfChannels: channels, sampleRate: 48000 } as AudioBuffer);
    });
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    activeSessions.clear();
    liveLoopRecordingTempFiles.clear();
    sharedStreamState.streams.clear();
    sharedStreamState.pendingRequests.clear();
    sharedStreamState.streamUsage.clear();
});

describe('startLoopStationCapture', () => {
    it('stops exactly one of two slot sessions and leaves an arrangement take on the same track independent', async () => {
        const mono = makeStream(1);
        const stereo = makeStream(2);
        getUserMedia.mockResolvedValueOnce(mono.stream).mockResolvedValueOnce(stereo.stream);
        const arrangementTerminal = vi.fn();
        expect(await startAudioRecording('same-track', arrangementTerminal, 'microphone')).toBe(true);
        const a = startSlot('slot-a');
        const b = startSlot('slot-b');
        await vi.advanceTimersByTimeAsync(0);
        expect(getUserMedia.mock.calls.map(([{ audio }]) => audio)).toEqual([
            expect.objectContaining({ deviceId: { exact: 'microphone' } }),
            expect.objectContaining({ deviceId: { exact: 'microphone' }, channelCount: { ideal: 2 } }),
        ]);
        expect(getUserMedia.mock.calls[0]?.[0].audio).not.toHaveProperty('channelCount');
        expect(nodes.map(({ options }) => options?.channelCount)).toEqual([1, 2, 2]);
        for (const worker of workers) worker.emit({ type: 'ready' });
        nodes[0]!.port.publish(100, 4);
        nodes[1]!.port.publish(200, 12);
        nodes[2]!.port.publish(300, 16);
        await vi.advanceTimersByTimeAsync(16);
        await expect(a.firstFrame).resolves.toEqual({ sampleZeroContextFrame: 200, sampleRate: 48000 });
        await expect(b.firstFrame).resolves.toEqual({ sampleZeroContextFrame: 300, sampleRate: 48000 });

        a.stop();
        expect(nodes[1]!.port.postMessage).toHaveBeenLastCalledWith({ type: 'stop' });
        expect(nodes[0]!.port.postMessage).not.toHaveBeenCalledWith({ type: 'stop' });
        expect(nodes[2]!.port.postMessage).not.toHaveBeenCalledWith({ type: 'stop' });
        complete(1, 200, 12, 2);
        await expect(a.terminal).resolves.toMatchObject({
            kind: 'completed',
            buffer: { length: 6, numberOfChannels: 2 },
            inputLatencySeconds: 0.004,
        });
        expect(nodes[1]!.port.close).toHaveBeenCalledTimes(1);
        expect(workers[1]!.postMessage).toHaveBeenLastCalledWith({ type: 'stop', expectedFinalSampleCount: 12 });
        expect(workers[1]!.terminate).toHaveBeenCalledTimes(1);
        expect(stereo.track.stop).not.toHaveBeenCalled();
        expect(mono.track.stop).not.toHaveBeenCalled();

        const arrangementStopped = stopAudioRecording();
        expect(nodes[0]!.port.postMessage).toHaveBeenLastCalledWith({ type: 'stop' });
        expect(nodes[2]!.port.postMessage).not.toHaveBeenCalledWith({ type: 'stop' });
        complete(0, 100, 4, 1);
        await arrangementStopped;
        expect(arrangementTerminal).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                kind: 'completed',
                buffer: expect.objectContaining({ length: 4, numberOfChannels: 1 }),
            })
        );
        expect(workers[0]!.terminate).toHaveBeenCalledTimes(1);
        expect(workers[2]!.terminate).not.toHaveBeenCalled();
        expect(mono.track.stop).toHaveBeenCalledTimes(1);
        expect(stereo.track.stop).not.toHaveBeenCalled();

        b.stop();
        complete(2, 300, 16, 2);
        await expect(b.terminal).resolves.toMatchObject({
            kind: 'completed',
            buffer: { length: 8, numberOfChannels: 2 },
        });
        expect(stereo.track.stop).toHaveBeenCalledTimes(1);
        expect(liveLoopRecordingTempFiles.size).toBe(0);
        expect(removeEntry).toHaveBeenCalledTimes(3);
    });

    it('disposes a pending grant without opening or stopping a successor on that same input', async () => {
        const grant = Promise.withResolvers<MediaStream>();
        const stereo = makeStream(2);
        getUserMedia.mockReturnValueOnce(grant.promise);
        const old = startSlot('slot');
        await vi.advanceTimersByTimeAsync(0);
        old.dispose();
        await expect(old.terminal).resolves.toEqual({ kind: 'cancelled' });
        const successor = startSlot('slot');
        await vi.advanceTimersByTimeAsync(0);
        grant.resolve(stereo.stream);
        await vi.advanceTimersByTimeAsync(0);
        expect(getUserMedia).toHaveBeenCalledTimes(1);
        expect(workers).toHaveLength(1);
        expect(stereo.track.stop).not.toHaveBeenCalled();
        old.stop();
        old.dispose();
        expect(workers[0]!.terminate).not.toHaveBeenCalled();
        successor.dispose();
        expect(workers[0]!.terminate).toHaveBeenCalledTimes(1);
        expect(stereo.track.stop).toHaveBeenCalledTimes(1);
    });

    it('keeps the stop deadline when a first block exists before the first-frame poll', async () => {
        const stereo = makeStream(2);
        getUserMedia.mockResolvedValueOnce(stereo.stream);
        const slot = startSlot('slot');
        await vi.advanceTimersByTimeAsync(0);
        workers[0]!.emit({ type: 'ready' });
        nodes[0]!.port.publish(200, 12);
        slot.stop();
        await vi.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS);

        await expect(slot.terminal).resolves.toMatchObject({ kind: 'failed', reason: expect.stringMatching(/time/) });
        expect(workers[0]!.terminate).toHaveBeenCalledTimes(1);
        expect(nodes[0]!.port.close).toHaveBeenCalledTimes(1);
        expect(stereo.track.stop).toHaveBeenCalledTimes(1);
    });

    it('retires a timed-out decode once and ignores its late buffer', async () => {
        const decode = Promise.withResolvers<AudioBuffer>();
        const stereo = makeStream(2);
        vi.mocked(audioEngine.context.decodeAudioData).mockReturnValueOnce(decode.promise);
        getUserMedia.mockResolvedValueOnce(stereo.stream);
        const slot = startSlot('slot');
        await vi.advanceTimersByTimeAsync(0);
        workers[0]!.emit({ type: 'ready' });
        nodes[0]!.port.publish(100, 8);
        slot.stop();
        complete(0, 100, 8, 2);
        expect(audioEngine.context.decodeAudioData).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS);
        await expect(slot.terminal).resolves.toMatchObject({ kind: 'failed' });

        decode.resolve({ length: 4, numberOfChannels: 2, sampleRate: 48000 } as AudioBuffer);
        await vi.advanceTimersByTimeAsync(0);
        await expect(slot.terminal).resolves.toMatchObject({ kind: 'failed' });
        expect(workers[0]!.terminate).toHaveBeenCalledTimes(1);
        expect(removeEntry).toHaveBeenCalledTimes(1);
    });

    it('does not upmix a grant whose channel count is unknown', async () => {
        const undefinedChannels = makeStream();
        getUserMedia.mockResolvedValueOnce(undefinedChannels.stream);
        const slot = startSlot('slot');
        await vi.advanceTimersByTimeAsync(0);
        expect(nodes[0]!.options).toMatchObject({
            channelCount: 2,
            channelCountMode: 'clamped-max',
            channelInterpretation: 'discrete',
        });
        workers[0]!.emit({ type: 'ready' });
        publishInvalidRecordingInput(nodes[0]!.port.readControl());
        slot.stop();
        nodes[0]!.port.emit({ type: 'stopped', publishedSampleCount: 0 });
        expect(workers[0]!.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'stop' }));
        expect(workers[0]!.terminate).not.toHaveBeenCalled();

        const reason = 'Recording ring protocol became invalid; take abandoned';
        workers[0]!.emit({ type: 'error', message: reason });
        await expect(slot.terminal).resolves.toEqual({ kind: 'failed', reason });
        await expect(slot.firstFrame).rejects.toThrow(reason);
        expect(nodes[0]!.port.close).toHaveBeenCalledTimes(1);
        expect(workers[0]!.terminate).toHaveBeenCalledTimes(1);
        expect(audioEngine.context.decodeAudioData).not.toHaveBeenCalled();
    });
});
