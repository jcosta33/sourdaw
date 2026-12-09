import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createOverdubPages,
    openOverdubPages,
    OVERDUB_PAGE_FRAMES,
    overdubControl,
    overdubPageSlot,
    overdubPosition,
} from '../../models/LoopStationOverdubPages';
import { createOverdubPageWriter } from '../../workers/loopStationOverdubPageWriter';

import type { OverdubPageOptions, OverdubPreviewInit } from '../../models/LoopStationOverdubPages';

type Processor = { process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean };
type PreviewConstructor = new (input: { processorOptions: OverdubPageOptions }) => Processor;
const registerProcessor = vi.fn<(name: string, processor: PreviewConstructor) => void>();
const ORIGIN = 1000;
const PERIOD = 288;
const COMPENSATION = 64;
const STEREO = [0.4, -0.2] as const;

function arrange() {
    const pages = createOverdubPages(PERIOD, ORIGIN);
    const shared = openOverdubPages(pages);
    const init: OverdubPreviewInit = {
        pages,
        capture: { sab: new SharedArrayBuffer(0), channelCount: 2, inputLatencySeconds: null },
        baseLeft: new Float32Array(PERIOD).fill(STEREO[0]),
        baseRight: new Float32Array(PERIOD).fill(STEREO[1]),
        compensation: COMPENSATION,
        fadeFrames: 0,
        feedback: 0.5,
        sampleRate: 1_000,
    };
    const Constructor = registerProcessor.mock.calls[0]?.[1];
    if (!Constructor) {
        throw new Error('The actual overdub preview processor was not registered');
    }
    const processor = new Constructor({ processorOptions: pages });
    const writer = createOverdubPageWriter(init);

    function render(frame: number, frames: number) {
        vi.stubGlobal('currentFrame', frame);
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);
        processor.process([], [[left, right]]);
        return { left: Array.from(left), right: Array.from(right) };
    }

    return { ...shared, writer, render };
}

function wet(frames: number): Float32Array {
    const pcm = new Float32Array(frames * 2);
    for (let frame = 0; frame < frames; frame++) {
        pcm[frame * 2] = 0.3;
        pcm[frame * 2 + 1] = 0.05;
    }
    return pcm;
}

describe('Loop Station live PCM worklet', () => {
    beforeEach(async () => {
        vi.resetModules();
        registerProcessor.mockClear();
        vi.stubGlobal('AudioWorkletProcessor', class {});
        vi.stubGlobal('registerProcessor', registerProcessor);
        await import('../loopStationOverdubProcessor');
    });

    afterEach(() => vi.unstubAllGlobals());

    it('reports refused phase-page allocation with the requested footprint', () => {
        vi.stubGlobal(
            'SharedArrayBuffer',
            vi.fn(() => {
                throw new RangeError('Out of memory');
            })
        );
        expect(() => createOverdubPages(PERIOD, ORIGIN)).toThrow(/could not allocate [0-9]+ bytes of phase pages/);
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

    it('uses unity on the final partial traversal and repeats the newest retained phase after it', () => {
        const { writer, render, control, positions } = arrange();
        writer.consume(wet(PERIOD), ORIGIN + COMPENSATION);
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

    it('rejects a torn due page, keeps the last intact phase and publishes the missed audio frame', () => {
        const { writer, render, control, positions, versions, pagesPerBank } = arrange();
        writer.consume(wet(PERIOD * 2), ORIGIN + COMPENSATION);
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
