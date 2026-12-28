import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RECORDING_RING_CONTROL_BYTES } from '#/infra/audioWorklet/recordingRingLayout';

import {
    createOverdubPages,
    openOverdubPages,
    overdubControl,
    overdubPosition,
} from '../../models/LoopStationOverdubPages';

import type { OverdubPreviewInit, OverdubPreviewReply } from '../../models/LoopStationOverdubPages';

type WorkerMessageEvent = Pick<MessageEvent<unknown>, 'data' | 'isTrusted' | 'source'>;

const worker = {
    postMessage: vi.fn<(reply: OverdubPreviewReply) => void>(),
    onmessage: null as ((event: WorkerMessageEvent) => void) | null,
};

function receive(data: unknown, isTrusted = true, source: WorkerMessageEvent['source'] = null): void {
    worker.onmessage?.({ data, isTrusted, source });
}

function previewInit(period = 1024, compensation = 64) {
    const pages = createOverdubPages(period, 1000);
    const init: OverdubPreviewInit = {
        type: 'init',
        pages,
        capture: {
            sab: new SharedArrayBuffer(RECORDING_RING_CONTROL_BYTES + 8),
            channelCount: 2,
        },
        compensation,
        baseLeft: new Float32Array(period),
        baseRight: new Float32Array(period),
        feedback: 0.5,
        fadeFrames: 0,
        sampleRate: 48_000,
    };
    const { control, positions } = openOverdubPages(pages);
    return { init, control, positions };
}

function renderIsReady(control: Int32Array, positions: Float64Array) {
    positions[overdubPosition.renderReady] = 1100;
    Atomics.store(control, overdubControl.quantum, 128);
}

describe('Loop Station live overdub worker readiness', () => {
    beforeEach(async () => {
        vi.resetModules();
        vi.useFakeTimers();
        worker.postMessage.mockClear();
        worker.onmessage = null;
        vi.stubGlobal('self', worker);
        await import('../loopStationOverdubWorker');
        expect(worker.onmessage).not.toBeNull();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('waits for a real render quantum and reports when next-period PCM cannot arrive in time', async () => {
        const { init, control, positions } = previewInit(512, 500);
        receive(init);

        await vi.advanceTimersByTimeAsync(8);
        expect(worker.postMessage).not.toHaveBeenCalled();
        renderIsReady(control, positions);
        await vi.advanceTimersByTimeAsync(4);
        expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'unavailable',
            reason: 'deadline-budget',
            frameBudget: 12,
            reserve: 576,
        });
    });

    it.each([
        { name: 'synthetic event', isTrusted: false, source: null },
        { name: 'source window', isTrusted: true, source: window },
    ])('ignores a $name carrying otherwise valid initialization', ({ isTrusted, source }) => {
        const { init, control, positions } = previewInit();
        renderIsReady(control, positions);
        receive(init, isTrusted, source);
        expect(worker.postMessage).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
        {
            name: 'short phase-page storage',
            edit: (init: OverdubPreviewInit) => ({
                ...init,
                pages: { ...init.pages, buffer: new SharedArrayBuffer(init.pages.buffer.byteLength - 4) },
            }),
        },
        {
            name: 'odd stereo ring capacity',
            edit: (init: OverdubPreviewInit) => ({
                ...init,
                capture: { ...init.capture, sab: new SharedArrayBuffer(RECORDING_RING_CONTROL_BYTES + 4) },
            }),
        },
        {
            name: 'wrong length for the right input',
            edit: (init: OverdubPreviewInit) => ({ ...init, baseRight: new Float32Array(init.pages.period - 1) }),
        },
        {
            name: 'non-numeric source gain',
            edit: (init: OverdubPreviewInit) => ({ ...init, feedback: '0.5' }),
        },
    ])('rejects $name before running the worker or changing pages', ({ edit }) => {
        const { init, control, positions } = previewInit();
        renderIsReady(control, positions);
        receive(edit(init));
        expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'error',
            reason: 'The live overdub worker received invalid initialization.',
        });
        expect(vi.getTimerCount()).toBe(0);
        expect(Atomics.load(control, overdubControl.started)).toBe(0);
    });

    it('starts only one preview from two trusted valid initializations', () => {
        const first = previewInit();
        const second = previewInit();
        renderIsReady(first.control, first.positions);
        renderIsReady(second.control, second.positions);

        receive(first.init);
        receive(second.init);

        expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'ready',
            renderFrame: 1100,
            frameBudget: 960,
            reserve: 576,
        });
        expect(vi.getTimerCount()).toBe(1);
    });
});
