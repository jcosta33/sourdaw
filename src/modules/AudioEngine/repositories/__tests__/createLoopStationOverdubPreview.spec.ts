import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    beginRecordingRingWrite,
    completeRecordingRingWrite,
    publishInvalidRecordingInput,
    RECORDING_RING_CONTROL_BYTES,
    RECORDING_RING_CONTROL_INTS,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../../models/RecordingRingProtocol';
import { createLoopStationOverdubPreview } from '../createLoopStationOverdubPreview';

import type { OverdubPreviewReply } from '../../models/LoopStationOverdubPages';

async function startPreview() {
    const quantum = 128;
    const length = 2 * quantum;
    const gate = { connect: vi.fn(), disconnect: vi.fn() };
    const node = { connect: vi.fn(), disconnect: vi.fn(), onprocessorerror: null };
    const worker = {
        postMessage: vi.fn(),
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
        sampleRate: 48_000,
        createGain: () => gate,
        audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
    } as unknown as AudioContext;
    const snapshot = {
        length,
        numberOfChannels: 2,
        getChannelData: () => new Float32Array(length),
    } as unknown as AudioBuffer;
    const onFailure = vi.fn();
    const preview = createLoopStationOverdubPreview({
        context,
        destination: gate as unknown as GainNode,
        startFrame: 0,
        playbackDelay: 0,
        snapshot,
        feedback: 0.5,
        fadeFrames: 0,
        onFailure,
    });
    const sab = new SharedArrayBuffer(RECORDING_RING_CONTROL_BYTES + 8);
    const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
    const ready = preview.prepare({ sab, channelCount: 2, inputLatencySeconds: 0 });
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
    send({ type: 'ready', renderFrame: 0, frameBudget: length, reserve: quantum });
    await ready;

    beginRecordingRingWrite(control);
    storeRecordingSampleZeroContextFrame(control, quantum);
    storeRecordingSampleCount(control, 2);
    completeRecordingRingWrite(control);

    return { control, gate, node, onFailure, send, worker };
    function send(data: OverdubPreviewReply) {
        if (!worker.onmessage) {
            throw new Error('The exact preview worker has no message handler');
        }
        worker.onmessage({ data });
    }
}

describe('Live overdub preview failure ownership', () => {
    afterEach(() => vi.unstubAllGlobals());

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
});
