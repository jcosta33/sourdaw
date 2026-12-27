import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RECORDING_RING_CONTROL_BYTES, RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';

import {
    createOverdubPages,
    openOverdubPages,
    OVERDUB_PAGE_FRAMES,
    OVERDUB_POLL_MS,
    overdubControl,
    overdubPageSlot,
    overdubPosition,
} from '../../models/LoopStationOverdubPages';
import { createOverdubPageWriter } from '../../workers/loopStationOverdubPageWriter';

import type { OverdubPreviewInit, OverdubPreviewReply } from '../../models/LoopStationOverdubPages';

type Processor = { process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean };
type PreviewConstructor = new (...args: unknown[]) => Processor;
const registerProcessor = vi.fn<(name: string, processor: PreviewConstructor) => void>();
const ORIGIN = 1000;
const PERIOD = 288;
const COMPENSATION = 64;
const STEREO = [0.4, -0.2] as const;

function previewConstructor() {
    const Constructor = registerProcessor.mock.calls[0]?.[1];
    if (!Constructor) {
        throw new Error('The actual overdub preview processor was not registered');
    }
    return Constructor;
}

function arrange({
    period = PERIOD,
    origin = ORIGIN,
    sab = new SharedArrayBuffer(0),
    channelCount = 2,
}: { period?: number; origin?: number; sab?: SharedArrayBuffer; channelCount?: 1 | 2 } = {}) {
    const pages = createOverdubPages(period, origin);
    const shared = openOverdubPages(pages);
    const init: OverdubPreviewInit = {
        type: 'init',
        pages,
        capture: { sab, channelCount },
        baseLeft: new Float32Array(period).fill(STEREO[0]),
        baseRight: new Float32Array(period).fill(STEREO[1]),
        compensation: COMPENSATION,
        fadeFrames: 0,
        feedback: 0.5,
        sampleRate: 48_000,
    };
    const Constructor = previewConstructor();
    const processor = new Constructor({ processorOptions: pages });
    const writer = createOverdubPageWriter(init);

    function render(frame: number, frames: number) {
        vi.stubGlobal('currentFrame', frame);
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);
        processor.process([], [[left, right]]);
        return { left: Array.from(left), right: Array.from(right) };
    }

    return { ...shared, init, writer, render };
}

function wet(frames: number): Float32Array {
    const pcm = new Float32Array(frames * 2);
    for (let frame = 0; frame < frames; frame++) {
        pcm[frame * 2] = 0.3;
        pcm[frame * 2 + 1] = 0.05;
    }
    return pcm;
}

function rampedWet(frames: number): Float32Array {
    const pcm = new Float32Array(frames * 2);
    for (let frame = 0; frame < frames; frame++) {
        pcm[frame * 2] = frame / frames;
        pcm[frame * 2 + 1] = -frame / frames;
    }
    return pcm;
}

async function startPreviewOnRecordingRing(channelCount: 1 | 2 = 2) {
    vi.useFakeTimers();
    const worker = {
        postMessage: vi.fn<(reply: OverdubPreviewReply) => void>(),
        onmessage: null as ((event: Pick<MessageEvent<unknown>, 'data' | 'isTrusted' | 'source'>) => void) | null,
    };
    vi.stubGlobal('self', worker);
    await import('../../workers/loopStationOverdubWorker');
    const { writeRingRelease } = await import('../recordingProcessor');

    const period = 1024;
    const origin = 1024;
    const sampleZero = origin + COMPENSATION;
    const firstDue = origin + period;
    const quantum = 128;
    const frames = firstDue + quantum - sampleZero;
    const sab = new SharedArrayBuffer(
        RECORDING_RING_CONTROL_BYTES + frames * channelCount * Float32Array.BYTES_PER_ELEMENT
    );
    const preview = arrange({ period, origin, sab, channelCount });
    // Two quanta ahead, so a case can still render the quantum before the first due frame.
    const renderReadyFrame = firstDue - 2 * quantum;
    preview.render(renderReadyFrame, quantum);
    if (!worker.onmessage) {
        throw new Error('The real overdub worker did not register its handler');
    }
    worker.onmessage({ data: preview.init, isTrusted: true, source: null });
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
        type: 'ready',
        renderFrame: renderReadyFrame,
        frameBudget: 960,
        reserve: 576,
    });
    expect(Atomics.load(preview.control, overdubControl.started)).toBe(0);

    function publishCapture() {
        const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
        const ring = new Float32Array(sab, RECORDING_RING_CONTROL_BYTES);
        writeRingRelease(
            ring,
            control,
            0,
            new Float32Array(frames).fill(0.3),
            sampleZero,
            channelCount === 2 ? new Float32Array(frames).fill(0.05) : undefined
        );
    }

    return { ...preview, worker, firstDue, quantum, publishCapture };
}

describe('Loop Station live PCM worklet', () => {
    beforeEach(async () => {
        vi.resetModules();
        registerProcessor.mockClear();
        vi.stubGlobal('AudioWorkletProcessor', class {});
        vi.stubGlobal('registerProcessor', registerProcessor);
        await import('../loopStationOverdubProcessor');
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('reports refused phase-page allocation with the requested footprint', () => {
        vi.stubGlobal(
            'SharedArrayBuffer',
            vi.fn(() => {
                throw new RangeError('Out of memory');
            })
        );
        expect(() => createOverdubPages(PERIOD, ORIGIN)).toThrow(/could not allocate [0-9]+ bytes of phase pages/);
    });

    it('rejects invalid processor options and a short shared stereo buffer during construction', () => {
        const Constructor = previewConstructor();
        const pages = createOverdubPages(PERIOD, ORIGIN);
        expect(() => new Constructor()).toThrow('Invalid Loop Station overdub page options.');
        expect(() => new Constructor({ processorOptions: { ...pages, origin: 0.5 } })).toThrow(
            'Invalid Loop Station overdub page options.'
        );
        expect(() => new Constructor({ processorOptions: { ...pages, period: 0 } })).toThrow(
            'Invalid Loop Station overdub page options.'
        );
        const buffer = new SharedArrayBuffer(pages.buffer.byteLength - Float32Array.BYTES_PER_ELEMENT);
        expect(() => new Constructor({ processorOptions: { ...pages, buffer } })).toThrow(
            'The Loop Station overdub page buffer does not match its period.'
        );
    });

    it('reads the first full-pass page on its next repetition before the rest of the pass has been captured', () => {
        const { writer, render, control, positions } = arrange();
        render(ORIGIN, OVERDUB_PAGE_FRAMES);
        expect(Atomics.load(control, overdubControl.quantum)).toBe(OVERDUB_PAGE_FRAMES);
        expect(positions[overdubPosition.renderReady]).toBe(ORIGIN);

        writer.consume(wet(OVERDUB_PAGE_FRAMES), ORIGIN + COMPENSATION);
        expect(render(ORIGIN + PERIOD - 1, 1)).toEqual({ left: [0], right: [0] });
        const first = render(ORIGIN + PERIOD, 2);
        expect(first.left).toEqual([expect.closeTo(0.1, 6), expect.closeTo(0.1, 6)]);
        expect(first.right).toEqual([expect.closeTo(0.15, 6), expect.closeTo(0.15, 6)]);
        expect(Atomics.load(control, overdubControl.missed)).toBe(0);
    });

    it('reports the original first due frame when the worker first makes its stereo PCM available one quantum late', async () => {
        const { control, positions, render, worker, firstDue, quantum, publishCapture } =
            await startPreviewOnRecordingRing();
        expect(render(firstDue, quantum)).toEqual({ left: Array(quantum).fill(0), right: Array(quantum).fill(0) });

        publishCapture();
        await vi.advanceTimersByTimeAsync(OVERDUB_POLL_MS);
        expect(positions[overdubPosition.firstDue]).toBe(firstDue);
        expect(worker.postMessage).toHaveBeenCalledTimes(1);
        const afterDeadline = render(firstDue + quantum, quantum);
        expect({
            missed: Atomics.load(control, overdubControl.missed),
            frame: positions[overdubPosition.firstMiss],
            firstLeft: afterDeadline.left[0],
            firstRight: afterDeadline.right[0],
        }).toEqual({ missed: 1, frame: firstDue, firstLeft: 0, firstRight: 0 });
        await vi.advanceTimersByTimeAsync(OVERDUB_POLL_MS);
        expect(worker.postMessage).toHaveBeenLastCalledWith({
            type: 'missed',
            frame: firstDue,
            publishedThrough: 3072,
        });
        expect(render(firstDue + 2 * quantum, 1)).toEqual({ left: [0], right: [0] });
    });

    it('plays the first page when part of the worker output first reaches the renderer at its deadline', async () => {
        const { control, render, firstDue, publishCapture } = await startPreviewOnRecordingRing();
        publishCapture();
        await vi.advanceTimersByTimeAsync(OVERDUB_POLL_MS);

        expect(render(firstDue, 1)).toEqual({ left: [expect.closeTo(0.1, 6)], right: [expect.closeTo(0.15, 6)] });
        expect(Atomics.load(control, overdubControl.missed)).toBe(0);
    });

    it('holds early worker output until its exact first due frame', async () => {
        const { control, render, firstDue, quantum, publishCapture } = await startPreviewOnRecordingRing();
        publishCapture();
        await vi.advanceTimersByTimeAsync(OVERDUB_POLL_MS);

        expect(render(firstDue - quantum, quantum)).toEqual({
            left: Array(quantum).fill(0),
            right: Array(quantum).fill(0),
        });
        expect(render(firstDue, 1)).toEqual({ left: [expect.closeTo(0.1, 6)], right: [expect.closeTo(0.15, 6)] });
        expect(Atomics.load(control, overdubControl.missed)).toBe(0);
    });

    it('admits mono ring geometry and adds the input to both channels of the stereo history', async () => {
        const { render, firstDue, publishCapture } = await startPreviewOnRecordingRing(1);
        publishCapture();
        await vi.advanceTimersByTimeAsync(OVERDUB_POLL_MS);

        expect(render(firstDue, 1)).toEqual({ left: [expect.closeTo(0.1, 6)], right: [expect.closeTo(0.4, 6)] });
    });

    it('rejects a capture interval before the output origin without publishing pages', () => {
        const { writer, control } = arrange();
        expect(() => writer.consume(wet(1), ORIGIN - PERIOD + COMPENSATION - 1)).toThrow(
            'The live overdub input interval does not fit its playback clock.'
        );
        expect(Atomics.load(control, overdubControl.started)).toBe(0);
    });

    it('keeps the preview silent without a miss if Finish excluded the entire late input', async () => {
        const { control, positions, init, render, firstDue, quantum, publishCapture } =
            await startPreviewOnRecordingRing();
        positions[overdubPosition.finish] = firstDue - init.pages.period;
        Atomics.store(control, overdubControl.finished, 1);
        render(firstDue, quantum);
        publishCapture();
        await vi.advanceTimersByTimeAsync(OVERDUB_POLL_MS);

        expect(render(firstDue + quantum, 1)).toEqual({ left: [0], right: [0] });
        expect(Atomics.load(control, overdubControl.missed)).toBe(0);
    });

    it('uses unity on the final partial traversal and repeats the newest retained phase after it', () => {
        const { writer, render, control, positions } = arrange();
        writer.consume(wet(PERIOD), ORIGIN + COMPENSATION);
        expect(render(ORIGIN + PERIOD, 1)).toEqual({
            left: [expect.closeTo(0.1, 6)],
            right: [expect.closeTo(0.15, 6)],
        });
        const final = ORIGIN + PERIOD + 5;
        positions[overdubPosition.finish] = final;
        Atomics.store(control, overdubControl.finished, 1);
        writer.consume(wet(5), ORIGIN + PERIOD + COMPENSATION);
        const mixed = render(ORIGIN + PERIOD * 2 + 4, 2);
        const stillMixed = render(ORIGIN + PERIOD * 3 + 4, 2);
        expect(mixed.left).toEqual([expect.closeTo(0.4, 6), expect.closeTo(0.1, 6)]);
        expect(mixed.right).toEqual([expect.closeTo(0.2, 6), expect.closeTo(0.15, 6)]);
        expect(stillMixed).toEqual(mixed);
        expect(Atomics.load(control, overdubControl.missed)).toBe(0);
    });

    it('renders the next pages when currentFrame repeats the previous quantum', () => {
        const { writer, render, control, init } = arrange();
        const quantum = OVERDUB_PAGE_FRAMES;
        writer.consume(rampedWet(PERIOD * 2), ORIGIN + COMPENSATION);
        const first = render(ORIGIN + PERIOD, quantum);
        const repeated = render(ORIGIN + PERIOD, quantum);

        const reference = new (previewConstructor())({ processorOptions: init.pages });
        const renderReference = (frame: number) => {
            vi.stubGlobal('currentFrame', frame);
            const left = new Float32Array(quantum);
            const right = new Float32Array(quantum);
            reference.process([], [[left, right]]);
            return { left: Array.from(left), right: Array.from(right) };
        };
        expect(renderReference(ORIGIN + PERIOD)).toEqual(first);
        const next = renderReference(ORIGIN + PERIOD + quantum);

        expect(repeated).toEqual(next);
        expect(repeated).not.toEqual(first);
        expect(Atomics.load(control, overdubControl.correctedQuanta)).toBe(1);
        expect(Atomics.load(control, overdubControl.missed)).toBe(0);
    });

    it('rejects a torn due page, keeps the last intact phase and publishes the missed audio frame', () => {
        const { writer, render, control, positions, versions, pagesPerBank } = arrange();
        writer.consume(wet(PERIOD * 2), ORIGIN + COMPENSATION);
        expect(render(ORIGIN + PERIOD, 1)).toEqual({
            left: [expect.closeTo(0.1, 6)],
            right: [expect.closeTo(0.15, 6)],
        });
        const slot = overdubPageSlot(2, 0, pagesPerBank);
        Atomics.add(versions, slot, 1);
        const frame = ORIGIN + PERIOD * 2;
        const output = render(frame, 1);
        expect(output.left).toEqual([expect.closeTo(0.1, 6)]);
        expect(output.right).toEqual([expect.closeTo(0.15, 6)]);
        expect(Atomics.load(control, overdubControl.missed)).toBe(1);
        expect(positions[overdubPosition.firstMiss]).toBe(frame);
        Atomics.store(control, overdubControl.retired, 1);
        expect(render(frame + 1, 1)).toEqual({ left: [0], right: [0] });
    });
});
