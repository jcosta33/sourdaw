import { afterEach, describe, expect, it, vi } from 'vitest';

import { RECORDING_RING_CONTROL_BYTES, RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';

import { openOverdubPages, overdubControl, overdubPosition } from '../../models/LoopStationOverdubPages';
import {
    beginRecordingRingWrite,
    completeRecordingRingWrite,
    publishInvalidRecordingInput,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../../models/RecordingRingProtocol';
import { createLoopStationOverdubPreview } from '../createLoopStationOverdubPreview';

import type { OverdubPreviewInit, OverdubPreviewReply } from '../../models/LoopStationOverdubPages';

const sampleRate = 48_000;
const quantum = 128;

function createPreviewFixture() {
    const length = 2 * quantum;
    const gate = { connect: vi.fn(), disconnect: vi.fn() };
    const node = { connect: vi.fn(), disconnect: vi.fn(), onprocessorerror: null };
    const worker = {
        postMessage: vi.fn<(init: OverdubPreviewInit) => void>(),
        terminate: vi.fn(),
        onmessage: null as ((event: { data: OverdubPreviewReply }) => void) | null,
        onerror: null,
    };
    vi.stubGlobal(
        'AudioWorkletNode',
        vi.fn(function () {
            return node;
        })
    );
    vi.stubGlobal(
        'Worker',
        vi.fn(function () {
            return worker;
        })
    );

    const context = {
        currentTime: 2,
        sampleRate,
        createGain: () => gate,
        audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
    } as unknown as AudioContext;
    const snapshot = {
        length,
        numberOfChannels: 2,
        getChannelData: () => new Float32Array(length),
    } as unknown as AudioBuffer;
    const onFailure = vi.fn();
    const destination = {} as GainNode;
    const preview = createLoopStationOverdubPreview({
        context,
        destination,
        startFrame: 0,
        playbackDelay: 0,
        snapshot,
        feedback: 0.5,
        fadeFrames: 0,
        onFailure,
    });
    const sab = new SharedArrayBuffer(RECORDING_RING_CONTROL_BYTES + 8);
    const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
    return { control, destination, gate, node, onFailure, preview, prepare, send, worker };

    function prepare(inputLatencySeconds = 0) {
        return preview.prepare({ sab, channelCount: 2, inputLatencySeconds });
    }

    function send(data: OverdubPreviewReply) {
        if (!worker.onmessage) {
            throw new Error('The exact preview worker has no message handler');
        }
        worker.onmessage({ data });
    }
}

async function startPreview() {
    const fixture = createPreviewFixture();
    const ready = fixture.prepare();
    await vi.waitFor(() => expect(fixture.worker.postMessage).toHaveBeenCalledOnce());
    fixture.send({ type: 'ready', renderFrame: 0, frameBudget: 2 * quantum, reserve: quantum });
    await ready;

    beginRecordingRingWrite(fixture.control);
    storeRecordingSampleZeroContextFrame(fixture.control, quantum);
    storeRecordingSampleCount(fixture.control, 2);
    completeRecordingRingWrite(fixture.control);
    return fixture;
}

describe('Live overdub preview failure ownership', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    const sharedReaderError = {
        type: 'error',
        reason: 'The live overdub reader lost the recording ring interval.',
    } as const;
    const renderMiss = { type: 'missed', frame: 1024, publishedThrough: 896 } as const;

    it.each([sharedReaderError, renderMiss])(
        'leaves an invalid shared capture to its recorder after $type',
        async (reply) => {
            const { control, gate, node, onFailure, send, worker } = await startPreview();
            publishInvalidRecordingInput(control);
            send(reply);

            expect(worker.terminate).toHaveBeenCalledOnce();
            expect(node.disconnect).toHaveBeenCalledOnce();
            expect(gate.disconnect).toHaveBeenCalledOnce();
            expect(onFailure).not.toHaveBeenCalled();
        }
    );

    it.each([
        { reply: sharedReaderError, reason: sharedReaderError.reason },
        { reply: renderMiss, reason: 'Live overdub missed frame 1024; PCM was prepared through frame 896.' },
    ])('advises Finish after a preview-only $reply.type with a valid shared capture', async ({ reply, reason }) => {
        const { gate, node, onFailure, send, worker } = await startPreview();
        send(reply);

        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(node.disconnect).toHaveBeenCalledOnce();
        expect(gate.disconnect).toHaveBeenCalledOnce();
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(reason);
    });

    it('publishes the next safe render cutoff and adds input latency only to the recorder cutoff', async () => {
        const { onFailure, prepare, preview, send, worker } = createPreviewFixture();
        expect(preview.finish()).toBeUndefined();
        const ready = prepare(0.005);
        await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
        const init = worker.postMessage.mock.lastCall?.[0];
        if (!init) {
            throw new Error('The preview worker did not receive a phase buffer');
        }
        const { control, positions } = openOverdubPages(init.pages);
        Atomics.store(control, overdubControl.quantum, quantum);
        send({ type: 'ready', renderFrame: 0, frameBudget: 2 * quantum, reserve: quantum });
        await ready;

        expect(Atomics.load(control, overdubControl.finished)).toBe(0);
        expect(preview.finish()).toBe(96_496);
        expect(positions[overdubPosition.finish]).toBe(96_256);
        expect(Atomics.load(control, overdubControl.finished)).toBe(1);
        preview.dispose();
        expect(Atomics.load(control, overdubControl.retired)).toBe(1);
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(onFailure).not.toHaveBeenCalled();
    });

    it('retires a worker that misses readiness and ignores its delayed reply', async () => {
        vi.useFakeTimers();
        const { gate, node, onFailure, prepare, worker } = createPreviewFixture();
        const submitted = Promise.withResolvers<void>();
        worker.postMessage.mockImplementationOnce(() => submitted.resolve());
        const ready = prepare();
        await submitted.promise;
        const pendingReply = worker.onmessage;
        if (!pendingReply) {
            throw new Error('The preview worker did not register a reply handler');
        }

        await vi.advanceTimersByTimeAsync(4_999);
        expect(onFailure).not.toHaveBeenCalled();
        expect(worker.terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(onFailure).toHaveBeenCalledExactlyOnceWith('The live overdub worker or audio output did not start.');
        await ready;

        pendingReply({ data: { type: 'ready', renderFrame: 0, frameBudget: 2 * quantum, reserve: quantum } });
        expect(worker.onmessage).toBeNull();
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(node.disconnect).toHaveBeenCalledOnce();
        expect(gate.disconnect).toHaveBeenCalledOnce();
        expect(onFailure).toHaveBeenCalledTimes(1);
    });

    it('releases a wired preview graph and allows recording when sending its initial PCM fails', async () => {
        const { destination, gate, node, onFailure, prepare, preview, worker } = createPreviewFixture();
        worker.postMessage.mockImplementationOnce(() => {
            throw new Error('Could not transfer base PCM.');
        });

        await prepare();

        expect(node.connect).toHaveBeenCalledExactlyOnceWith(gate);
        expect(gate.connect).toHaveBeenCalledExactlyOnceWith(destination);
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(node.disconnect).toHaveBeenCalledOnce();
        expect(gate.disconnect).toHaveBeenCalledOnce();
        expect(onFailure).toHaveBeenCalledExactlyOnceWith('Could not transfer base PCM.');
        preview.dispose();
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(node.disconnect).toHaveBeenCalledOnce();
        expect(gate.disconnect).toHaveBeenCalledOnce();
    });
});
