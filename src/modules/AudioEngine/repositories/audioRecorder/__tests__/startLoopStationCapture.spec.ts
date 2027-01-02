import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { parseRecordingTempId, recordingLockName, recordingMetaFileName } from '../../../models/RecordingRecovery';
import {
    publishInvalidRecordingInput,
    storeRecordingCorrectedQuanta,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../../../models/RecordingRingProtocol';
import { WAV_HEADER_BYTES } from '../../../models/RecordingWavLimits';
import { liveLoopRecordingTempFiles } from '../loopRecordingTempFiles';
import { startAudioRecording } from '../recording';
import {
    activeSessions,
    recordingTempFilesBeingRead,
    sharedStreamState,
    STOP_FLUSH_TIMEOUT_MS,
} from '../recordingSession';
import { startLoopStationCapture } from '../startLoopStationCapture';
import { stopAudioRecording } from '../stopAudioRecording';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const audioEngine = {
    isAudioAvailable: () => true,
    resume: vi.fn().mockResolvedValue(undefined),
    context: {
        sampleRate: 48000,
        get currentTime() {
            return contextTime;
        },
        createBuffer: vi.fn(),
        createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
    },
} as unknown as AudioEngine;

class RecorderPort {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage = vi.fn<(data: { type: string; sab?: SharedArrayBuffer }) => void>();
    close = vi.fn();

    emit(data: unknown): void {
        this.onmessage?.({ data });
    }

    readControl(): Int32Array {
        const sab = this.postMessage.mock.calls.find(([message]) => message.type === 'init')?.[0].sab;
        if (!sab) {
            throw new Error('No working capture ring was installed');
        }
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
    onerror: ((event: unknown) => void) | null = null;
    postMessage = vi.fn();
    terminate = vi.fn();

    constructor() {
        workers.push(this);
    }

    emit(data: unknown): void {
        this.onmessage?.({ data });
    }
}

let contextTime = 0;
const nodes: RecorderNode[] = [];
const workers: RecorderWorker[] = [];
const removeEntry = vi.fn<(name: string) => Promise<void>>();
const getUserMedia = vi.fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>();
const backings = new Map<string, ArrayBuffer>();
const readWindow = vi.fn<(name: string, start: number, end: number, file: ArrayBuffer) => Promise<ArrayBuffer>>();
const getFileHandle = vi.fn((name: string) =>
    Promise.resolve({
        getFile: () => {
            const backing = backings.get(name);
            if (!backing) {
                throw new Error(`Backing not found: ${name}`);
            }
            return Promise.resolve({
                size: backing.byteLength,
                slice: (start: number, end: number) => ({
                    arrayBuffer: () => readWindow(name, start, end, backing),
                }),
            });
        },
    })
);

function makeStream(channelCount?: number) {
    const track = Object.assign(new EventTarget(), {
        stop: vi.fn(),
        readyState: 'live',
        getSettings: () => ({ channelCount, latency: 0.004 }),
    });
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
    return { stream, track };
}

function backingName(index: number): string {
    const messages = workers[index]?.postMessage.mock.calls;
    const init = messages?.find(([message]) => message.type === 'init')?.[0] as { tempFile?: unknown } | undefined;
    if (typeof init?.tempFile !== 'string') {
        throw new TypeError('The worker did not claim an OPFS backing');
    }
    return init.tempFile;
}

function pairedMetaFile(tempFile: string): string {
    const takeId = parseRecordingTempId(tempFile);
    if (takeId === null) {
        throw new Error(`Expected rec-tmp-*.pcm temp file, got ${tempFile}`);
    }
    return recordingMetaFileName(takeId);
}

function writeFloat32WavHeader(target: Uint8Array, frameCount: number, channelCount: 1 | 2, sampleRate = 48000): void {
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

function makeBacking(sampleCount: number, channelCount: 1 | 2 = 1): ArrayBuffer {
    const backing = new ArrayBuffer(WAV_HEADER_BYTES + sampleCount * Float32Array.BYTES_PER_ELEMENT);
    const headerCount = Math.floor(sampleCount / channelCount);
    writeFloat32WavHeader(new Uint8Array(backing), headerCount, channelCount);
    return backing;
}

function writeBackingPcm(backing: ArrayBuffer, samples: ArrayLike<number>): void {
    const view = new DataView(backing, WAV_HEADER_BYTES);
    for (let index = 0; index < samples.length; index++) {
        view.setFloat32(index * Float32Array.BYTES_PER_ELEMENT, samples[index]!, true);
    }
}

function complete(
    index: number,
    frame: number,
    sampleCount: number,
    channelCount: 1 | 2,
    backing = makeBacking(sampleCount, channelCount)
): void {
    backings.set(backingName(index), backing);
    nodes[index]!.port.emit({ type: 'stopped', publishedSampleCount: sampleCount });
    workers[index]!.emit({
        type: 'finalized',
        sampleZeroContextFrame: frame,
        sampleRate: 48000,
        channelCount,
        frameCount: sampleCount / channelCount,
    });
}

function startSlot(slotId: string, inputId = 'microphone', startFrame?: number) {
    const handle = startLoopStationCapture({ slotId, trackId: 'same-track', inputId, startFrame }, audioEngine);
    void handle.firstFrame.catch(async (error: unknown) => {
        const terminal = await handle.terminal;
        if (terminal.kind === 'completed') {
            throw new Error('A completed capture must publish its first frame', { cause: error });
        }
    });
    return handle;
}

beforeEach(() => {
    vi.clearAllMocks();
    fillAudioEngineToken(audioEngine);
    vi.useFakeTimers();
    contextTime = 0;
    nodes.length = 0;
    workers.length = 0;
    backings.clear();
    vi.stubGlobal('AudioWorkletNode', RecorderNode);
    vi.stubGlobal('Worker', RecorderWorker);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: { getDirectory: () => Promise.resolve({ removeEntry, getFileHandle }) },
    });
    removeEntry.mockImplementation((name) => {
        backings.delete(name);
        return Promise.resolve();
    });
    readWindow.mockImplementation((_name, start, end, bytes) => Promise.resolve(bytes.slice(start, end)));
    vi.mocked(audioEngine.context.createBuffer).mockImplementation((channels, frames, sampleRate) => {
        const samples = Array.from({ length: channels }, () => new Float32Array(frames));
        return {
            length: frames,
            numberOfChannels: channels,
            sampleRate,
            getChannelData: (channel: number) => samples[channel]!,
            copyToChannel: (data: Float32Array, channel: number, offset: number) => samples[channel]!.set(data, offset),
        } as AudioBuffer;
    });
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    activeSessions.clear();
    recordingTempFilesBeingRead.clear();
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
        for (const worker of workers) {
            worker.emit({ type: 'ready' });
        }
        nodes[0]!.port.publish(100, 4);
        nodes[1]!.port.publish(200, 12);
        nodes[2]!.port.publish(300, 16);
        await vi.advanceTimersByTimeAsync(16);
        await expect(a.firstFrame).resolves.toEqual({
            sampleZeroContextFrame: 200,
            sampleRate: 48000,
            inputLatencySeconds: 0.004,
        });
        await expect(b.firstFrame).resolves.toEqual({
            sampleZeroContextFrame: 300,
            sampleRate: 48000,
            inputLatencySeconds: 0.004,
        });

        a.stop();
        expect(nodes[1]!.port.postMessage).toHaveBeenLastCalledWith({ type: 'stop' });
        expect(nodes[0]!.port.postMessage).not.toHaveBeenCalledWith({ type: 'stop' });
        expect(nodes[2]!.port.postMessage).not.toHaveBeenCalledWith({ type: 'stop' });
        storeRecordingCorrectedQuanta(nodes[1]!.port.readControl(), 2);
        complete(1, 200, 12, 2);
        await expect(a.terminal).resolves.toMatchObject({
            kind: 'completed',
            buffer: { length: 6, numberOfChannels: 2 },
            inputLatencySeconds: 0.004,
            correctedQuanta: 2,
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
            correctedQuanta: 0,
        });
        expect(stereo.track.stop).toHaveBeenCalledTimes(1);
        expect(liveLoopRecordingTempFiles.size).toBe(0);
        expect(removeEntry).toHaveBeenCalledTimes(6);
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

    it.each([120, undefined])(
        'drains a late timed Finish and keeps its exact prefix (start=%s)',
        async (startFrame) => {
            getUserMedia.mockResolvedValueOnce(makeStream(2).stream);
            const slot = startSlot('late-finish', 'microphone', startFrame);
            await vi.advanceTimersByTimeAsync(0);
            workers[0]!.emit({ type: 'ready' });
            const startRequest = startFrame === undefined ? { type: 'start' } : { type: 'start', startFrame };
            expect(nodes[0]!.port.postMessage).toHaveBeenLastCalledWith(startRequest);
            nodes[0]!.port.publish(120, 12);
            slot.stop(124);
            expect(nodes[0]!.port.postMessage).toHaveBeenLastCalledWith({ type: 'stop', endFrame: 124 });
            const backing = makeBacking(12, 2);
            writeBackingPcm(backing, [1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6]);
            complete(0, 120, 12, 2, backing);

            const result = await slot.terminal;
            if (result.kind !== 'completed') {
                throw new Error(`Expected complete prefix, received ${result.kind}`);
            }
            expect(workers[0]!.postMessage).toHaveBeenLastCalledWith({ type: 'stop', expectedFinalSampleCount: 12 });
            expect(result.buffer.length).toBe(4);
            expect(Array.from(result.buffer.getChannelData(0))).toEqual([1, 2, 3, 4]);
            expect(Array.from(result.buffer.getChannelData(1))).toEqual([-1, -2, -3, -4]);
            expect(readWindow.mock.calls.map(([, from, to]) => [from, to])).toEqual([
                [0, WAV_HEADER_BYTES],
                [WAV_HEADER_BYTES, WAV_HEADER_BYTES + 32],
            ]);
        }
    );

    it.each([
        [121, 10],
        [120, 6],
    ])('refuses a wrong-origin or short timed take (%s, %s)', async (origin, samples) => {
        getUserMedia.mockResolvedValueOnce(makeStream(2).stream);
        const slot = startSlot('out-of-window', 'microphone', 120);
        await vi.advanceTimersByTimeAsync(0);
        workers[0]!.emit({ type: 'ready' });
        nodes[0]!.port.publish(origin, samples);
        slot.stop(124);
        complete(0, origin, samples, 2);

        await expect(slot.terminal).resolves.toMatchObject({ kind: 'failed' });
        expect(workers[0]!.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'stop' }));
        expect(getFileHandle).not.toHaveBeenCalled();
    });

    it('rejects a short free capture when the requested overdub tail never reached Finish', async () => {
        getUserMedia.mockResolvedValueOnce(makeStream(2).stream);
        const slot = startSlot('short-free-finish');
        await vi.advanceTimersByTimeAsync(0);
        workers[0]!.emit({ type: 'ready' });
        nodes[0]!.port.publish(120, 6);
        slot.stop(124);
        complete(0, 120, 6, 2);

        await expect(slot.terminal).resolves.toMatchObject({ kind: 'failed' });
        expect(workers[0]!.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'stop' }));
        expect(getFileHandle).not.toHaveBeenCalled();
    });

    it('waits for live output readiness before admitting recording PCM', async () => {
        getUserMedia.mockResolvedValueOnce(makeStream(2).stream);
        const live = Promise.withResolvers<void>();
        const prepareLivePreview = vi.fn(() => live.promise);
        const capture = startLoopStationCapture(
            { slotId: 'live', trackId: 'same-track', inputId: 'mic', prepareLivePreview },
            audioEngine
        );
        const first = expect(capture.firstFrame).rejects.toThrow('Loop recording cancelled');
        await vi.advanceTimersByTimeAsync(0);
        expect(prepareLivePreview).toHaveBeenCalledExactlyOnceWith({
            sab: expect.any(SharedArrayBuffer),
            channelCount: 2,
            inputLatencySeconds: 0.004,
        });
        expect(workers).toHaveLength(0);
        expect(nodes[0]!.port.postMessage).not.toHaveBeenCalledWith({ type: 'start' });
        live.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(workers).toHaveLength(1);
        workers[0]!.emit({ type: 'ready' });
        expect(nodes[0]!.port.postMessage).toHaveBeenLastCalledWith({ type: 'start' });
        capture.dispose();
        await first;
        await expect(capture.terminal).resolves.toEqual({ kind: 'cancelled' });
    });

    it('rejects missed admission without recording a later start', async () => {
        getUserMedia.mockResolvedValueOnce(makeStream(2).stream);
        const slot = startSlot('missed', 'microphone', 48000);
        await vi.advanceTimersByTimeAsync(0);
        contextTime = 1.5;
        workers[0]!.emit({ type: 'ready' });
        await expect(slot.terminal).resolves.toMatchObject({
            kind: 'failed',
            reason: expect.stringMatching(/Record boundary/),
        });
        expect(nodes[0]!.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'start' }));
    });

    it('does not charge a slow bar to the bounded post-boundary flush', async () => {
        getUserMedia.mockResolvedValueOnce(makeStream(2).stream);
        const slot = startSlot('slow', 'microphone', 480000);
        await vi.advanceTimersByTimeAsync(0);
        workers[0]!.emit({ type: 'ready' });
        await vi.advanceTimersByTimeAsync(10000);
        nodes[0]!.port.publish(480000, 4);
        contextTime = 10;
        await vi.advanceTimersByTimeAsync(16);
        await expect(slot.firstFrame).resolves.toMatchObject({ sampleZeroContextFrame: 480000 });

        slot.stop(960000);
        await vi.advanceTimersByTimeAsync(10000 + STOP_FLUSH_TIMEOUT_MS - 1);
        expect(workers[0]!.terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(slot.terminal).resolves.toMatchObject({ kind: 'failed', reason: expect.stringMatching(/time/) });
    });

    it('deinterleaves 65,673 stereo frames from exactly three bounded reads and reaches EOF', async () => {
        getUserMedia.mockResolvedValueOnce(makeStream(2).stream);
        const slot = startSlot('bounded');
        await vi.advanceTimersByTimeAsync(0);
        const frames = 65_673;
        const backing = makeBacking(frames * 2, 2);
        const markers = [0, 32767, 32768, 65535, 65536, 65672];
        const pcm = new DataView(backing, WAV_HEADER_BYTES);
        for (const [index, frame] of markers.entries()) {
            pcm.setFloat32(frame * 8, (index + 1) / 8, true);
            pcm.setFloat32(frame * 8 + 4, -(index + 2) / 16, true);
        }
        workers[0]!.emit({ type: 'ready' });
        nodes[0]!.port.publish(123, frames * 2);
        slot.stop();
        complete(0, 123, frames * 2, 2, backing);
        const result = await slot.terminal;
        if (result.kind !== 'completed') {
            throw new Error(`Expected stereo PCM, received ${result.kind}`);
        }
        expect(result.buffer.length).toBe(frames);
        expect(result.buffer.numberOfChannels).toBe(2);
        expect(result.sampleZeroContextFrame).toBe(123);
        expect(markers.map((frame) => result.buffer.getChannelData(0)[frame])).toEqual(
            [1, 2, 3, 4, 5, 6].map((i) => i / 8)
        );
        expect(markers.map((frame) => result.buffer.getChannelData(1)[frame])).toEqual(
            [2, 3, 4, 5, 6, 7].map((i) => -i / 16)
        );
        expect(readWindow.mock.calls.map(([, start, end]) => [start, end, end - start])).toEqual([
            [0, 58, 58],
            [58, 262202, 262144],
            [262202, 524346, 262144],
            [524346, 525442, 1096],
        ]);
        expect(readWindow.mock.calls[3]![2]).toBe(backing.byteLength);
        expect(getFileHandle).toHaveBeenCalledTimes(1);
        expect(removeEntry).toHaveBeenCalledTimes(2);
    });

    it.each(['dispose', 'timeout'] as const)(
        'holds an old backing through %s while its successor completes',
        async (cancel) => {
            const pendingRead = Promise.withResolvers<ArrayBuffer>();
            const readStarted = Promise.withResolvers<void>();
            getUserMedia.mockResolvedValueOnce(makeStream(2).stream).mockResolvedValueOnce(makeStream(2).stream);
            let heldPcm = false;
            readWindow.mockImplementation((_name, start, end, bytes) => {
                if (!heldPcm && start === WAV_HEADER_BYTES) {
                    heldPcm = true;
                    readStarted.resolve();
                    return pendingRead.promise;
                }
                return Promise.resolve(bytes.slice(start, end));
            });
            const slot = startSlot('slot');
            await vi.advanceTimersByTimeAsync(0);
            workers[0]!.emit({ type: 'ready' });
            const name = backingName(0);
            const frames = 32_769;
            nodes[0]!.port.publish(100, frames * 2);
            slot.stop();
            complete(0, 100, frames * 2, 2);
            await readStarted.promise;
            expect(recordingTempFilesBeingRead.has(name)).toBe(true);
            expect(readWindow.mock.calls.filter(([, start]) => start >= WAV_HEADER_BYTES)).toHaveLength(1);
            workers[0]!.emit({
                type: 'finalized',
                sampleZeroContextFrame: 100,
                sampleRate: 48000,
                channelCount: 2,
                frameCount: frames,
            });
            expect(getFileHandle).toHaveBeenCalledTimes(1);
            if (cancel === 'dispose') {
                slot.dispose();
            } else {
                await vi.advanceTimersByTimeAsync(STOP_FLUSH_TIMEOUT_MS);
            }
            const retired = await slot.terminal;
            expect(retired.kind).toBe(cancel === 'dispose' ? 'cancelled' : 'failed');
            expect(recordingTempFilesBeingRead.has(name)).toBe(true);
            expect(removeEntry).not.toHaveBeenCalledWith(name);

            const successor = startSlot('slot');
            await vi.advanceTimersByTimeAsync(0);
            workers[1]!.emit({ type: 'ready' });
            const successorName = backingName(1);
            expect(successorName).not.toBe(name);
            nodes[1]!.port.publish(200, 8);
            successor.stop();
            complete(1, 200, 8, 2);
            await expect(successor.terminal).resolves.toMatchObject({ kind: 'completed', sampleZeroContextFrame: 200 });
            expect(removeEntry.mock.calls.map(([backing]) => backing)).toEqual([
                successorName,
                pairedMetaFile(successorName),
            ]);

            pendingRead.resolve(new ArrayBuffer(262144));
            await vi.waitFor(() => expect(removeEntry).toHaveBeenCalledWith(pairedMetaFile(name)));
            expect(removeEntry.mock.calls.map(([backing]) => backing)).toEqual([
                successorName,
                pairedMetaFile(successorName),
                name,
                pairedMetaFile(name),
            ]);
            expect(readWindow.mock.calls.filter(([, start]) => start >= WAV_HEADER_BYTES)).toHaveLength(2);
            expect(recordingTempFilesBeingRead.has(name)).toBe(false);
            await expect(slot.terminal).resolves.toBe(retired);
            expect(workers[0]!.terminate).toHaveBeenCalledTimes(1);
            expect(workers[1]!.terminate).toHaveBeenCalledTimes(1);
        }
    );

    it.each([{ channelCount: 1 }, { frameCount: 8 }, { sampleRate: 44100 }, { sampleZeroContextFrame: 101 }])(
        'refuses a finalized receipt that disagrees with the exact stereo capture (%j)',
        async (invalid) => {
            getUserMedia.mockResolvedValueOnce(makeStream(2).stream);
            const slot = startSlot('wrong-receipt');
            await vi.advanceTimersByTimeAsync(0);
            workers[0]!.emit({ type: 'ready' });
            nodes[0]!.port.publish(100, 8);
            slot.stop();
            nodes[0]!.port.emit({ type: 'stopped', publishedSampleCount: 8 });
            workers[0]!.emit({
                type: 'finalized',
                channelCount: 2,
                frameCount: 4,
                sampleZeroContextFrame: 100,
                sampleRate: 48000,
                ...invalid,
            });
            await expect(slot.terminal).resolves.toMatchObject({ kind: 'failed' });
            expect(getFileHandle).not.toHaveBeenCalled();
            expect(removeEntry).toHaveBeenCalledTimes(2);
        }
    );

    it.each(['backing', 'window'] as const)('refuses a truncated %s without delivering PCM', async (kind) => {
        getUserMedia.mockResolvedValueOnce(makeStream(2).stream);
        if (kind === 'window') {
            readWindow.mockImplementation((_name, start, end, file) =>
                Promise.resolve(file.slice(start, start === WAV_HEADER_BYTES ? end - 4 : end))
            );
        }
        const slot = startSlot('truncated');
        await vi.advanceTimersByTimeAsync(0);
        workers[0]!.emit({ type: 'ready' });
        nodes[0]!.port.publish(100, 8);
        slot.stop();
        let backing = makeBacking(8, 2);
        if (kind === 'backing') {
            backing = backing.slice(0, WAV_HEADER_BYTES + 7 * Float32Array.BYTES_PER_ELEMENT);
        }
        complete(0, 100, 8, 2, backing);
        await expect(slot.terminal).resolves.toMatchObject({
            kind: 'failed',
            reason: 'Could not read the recorded PCM.',
        });
        expect(readWindow.mock.calls.filter(([, start]) => start >= WAV_HEADER_BYTES)).toHaveLength(
            kind === 'window' ? 1 : 0
        );
        expect(removeEntry).toHaveBeenCalledTimes(2);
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
        expect(getFileHandle).not.toHaveBeenCalled();
    });

    it('acquires the take Web Lock and writes loopStation recovery metadata before starting the worker', async () => {
        const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
        const originalStorage = Object.getOwnPropertyDescriptor(navigator, 'storage');
        const lockManager = createControlledLockManager();
        Object.defineProperty(navigator, 'locks', { configurable: true, value: lockManager.locks });
        const metaContents = new Map<string, string>();
        const events: string[] = [];
        Object.defineProperty(navigator, 'storage', {
            configurable: true,
            value: {
                getDirectory: () =>
                    Promise.resolve({
                        getFileHandle: (name: string) =>
                            Promise.resolve({
                                getFile: () => Promise.reject(new Error(`Unexpected getFile for ${name}`)),
                                createWritable: async () => {
                                    let written = '';
                                    return {
                                        write: async (data: string) => {
                                            written = data;
                                        },
                                        close: async () => {
                                            events.push(`meta:${name}`);
                                            metaContents.set(name, written);
                                        },
                                        abort: async () => {},
                                    };
                                },
                            }),
                        removeEntry: (name: string) => {
                            metaContents.delete(name);
                            return Promise.resolve();
                        },
                    }),
            },
        });

        try {
            getUserMedia.mockResolvedValueOnce(makeStream(2).stream);
            const handle = startLoopStationCapture(
                {
                    slotId: 'slot-recovery',
                    trackId: 'loop-track',
                    inputId: 'mic',
                    recoveryMetadata: {
                        projectId: 'proj-loop',
                        trackName: 'Loop 1',
                        startBeat: 0,
                        latencySeconds: 0.004,
                        startedAtMs: 1_700_000_555_000,
                    },
                },
                audioEngine
            );
            await vi.advanceTimersByTimeAsync(0);
            expect(workers).toHaveLength(1);
            const tempFile = backingName(0);
            const takeId = parseRecordingTempId(tempFile);
            if (!takeId) {
                throw new Error(`Expected valid tempFile, got ${tempFile}`);
            }
            const metaName = recordingMetaFileName(takeId);
            expect(events).toEqual([`meta:${metaName}`]);
            expect(JSON.parse(metaContents.get(metaName) ?? '{}')).toEqual({
                version: 1,
                takeId,
                tempFile,
                projectId: 'proj-loop',
                trackId: 'loop-track',
                trackName: 'Loop 1',
                startBeat: 0,
                sampleRate: 48000,
                channelCount: 2,
                latencySeconds: 0.004,
                startedAtMs: 1_700_000_555_000,
                source: 'loopStation',
            });
            const availableWhileOpen = await lockManager.locks.request(
                recordingLockName(takeId),
                { ifAvailable: true },
                (lock) => Boolean(lock)
            );
            expect(availableWhileOpen).toBe(false);

            handle.dispose();
            await expect(handle.terminal).resolves.toEqual({ kind: 'cancelled' });
            await expect(handle.firstFrame).rejects.toThrow('Loop recording cancelled');
            await vi.advanceTimersByTimeAsync(0);

            const availableAfterDispose = await lockManager.locks.request(
                recordingLockName(takeId),
                { ifAvailable: true },
                (lock) => Boolean(lock)
            );
            expect(availableAfterDispose).toBe(true);
            expect(metaContents.has(metaName)).toBe(false);
        } finally {
            if (originalStorage) {
                Object.defineProperty(navigator, 'storage', originalStorage);
            } else {
                Reflect.deleteProperty(navigator, 'storage');
            }
            if (originalLocks) {
                Object.defineProperty(navigator, 'locks', originalLocks);
            } else {
                Reflect.deleteProperty(navigator, 'locks');
            }
        }
    });

    it('delivers partial stereo PCM on worker partial or crash and releases live tracking on finalizeTempFile', async () => {
        getUserMedia.mockResolvedValueOnce(makeStream(2).stream).mockResolvedValueOnce(makeStream(2).stream);
        const partialHandle = startSlot('slot-partial');
        await vi.advanceTimersByTimeAsync(0);
        workers[0]!.emit({ type: 'ready' });
        const tempFile = backingName(0);
        const backing = makeBacking(4, 2);
        writeBackingPcm(backing, [0.25, -0.25, 0.5, -0.5]);
        backings.set(tempFile, backing);
        nodes[0]!.port.publish(200, 4);

        workers[0]!.emit({
            type: 'partial',
            frameCount: 2,
            channelCount: 2,
            sampleZeroContextFrame: 200,
            sampleRate: 48000,
            reason: 'storage-write-failed',
            message: 'Quota exceeded',
            headerPatched: true,
        });

        const partial = await partialHandle.terminal;
        if (partial.kind !== 'partial') {
            throw new Error(`Expected partial loop terminal, got ${partial.kind}`);
        }
        expect(partial.reason).toBe('storage-write-failed');
        expect(partial.frameCount).toBe(2);
        expect(partial.sampleZeroContextFrame).toBe(200);
        expect(Array.from(partial.buffer.getChannelData(0))).toEqual([0.25, 0.5]);
        expect(Array.from(partial.buffer.getChannelData(1))).toEqual([-0.25, -0.5]);
        expect(removeEntry).not.toHaveBeenCalled();
        expect(liveLoopRecordingTempFiles.has(tempFile)).toBe(true);

        await partial.finalizeTempFile('preserve-for-recovery');
        expect(removeEntry).not.toHaveBeenCalled();
        expect(liveLoopRecordingTempFiles.has(tempFile)).toBe(false);

        const crashHandle = startSlot('slot-crash');
        await vi.advanceTimersByTimeAsync(0);
        workers[1]!.emit({ type: 'ready' });
        const crashFile = backingName(1);
        const crashBacking = makeBacking(4, 2);
        writeBackingPcm(crashBacking, [0.125, -0.125, 0.75, -0.75]);
        backings.set(crashFile, crashBacking);
        nodes[1]!.port.publish(300, 4);

        workers[1]!.onerror?.({});
        const crashPartial = await crashHandle.terminal;
        if (crashPartial.kind !== 'partial') {
            throw new Error(`Expected crash partial loop terminal, got ${crashPartial.kind}`);
        }
        expect(crashPartial.reason).toBe('worker-crash');
        expect(crashPartial.sampleZeroContextFrame).toBe(300);
        await crashPartial.finalizeTempFile('committed');
        expect(removeEntry).toHaveBeenCalledWith(crashFile);
        expect(liveLoopRecordingTempFiles.has(crashFile)).toBe(false);
    });
});
