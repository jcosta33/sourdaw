import { describe, it, expect, beforeEach, vi } from 'vitest';

import {
    RECORDING_RING_CONTROL_BYTES,
    RECORDING_RING_CONTROL_INTS,
    RECORDING_RING_COUNT_LOW_INDEX,
    RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX,
    RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX,
    RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX,
    RECORDING_RING_SEQUENCE_INDEX,
} from '#/infra/audioWorklet/recordingRingLayout';

import {
    readRecordingProducerDiagnostic,
    readRecordingPublication,
    RECORDING_DIAGNOSTIC,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../../models/RecordingRingProtocol';
import { installWorkletGlobals } from '../../testing/wasmViewGrowthHarness';

// RecordingWorkletProcessor: REAL processor (instantiated from the worklet
// registry) covers init/start/stop message handling, the capture guards (not
// active / no ring / empty input), wrap-around, and the stopped ack. The
// exported `writeRingRelease` SPSC publish is covered directly below.

type RecordingProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][]): boolean;
};

const { registry } = installWorkletGlobals<RecordingProcessorLike>();

async function loadProcessor(): Promise<RecordingProcessorLike> {
    await import('../recordingProcessor');
    const Ctor = registry.get('recording-processor');
    if (!Ctor) {
        throw new Error('recording-processor was not registered');
    }
    return new Ctor();
}

function send(proc: RecordingProcessorLike, data: unknown): void {
    proc.port.onmessage?.({ data });
}

function makeSab(ringSamples: number): { sab: SharedArrayBuffer; control: Int32Array; ring: Float32Array } {
    const sab = new SharedArrayBuffer(RECORDING_RING_CONTROL_BYTES + ringSamples * Float32Array.BYTES_PER_ELEMENT);
    const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
    const ring = new Float32Array(sab, RECORDING_RING_CONTROL_BYTES);
    return { sab, control, ring };
}

function publishedCount(control: Int32Array): number {
    const publication = readRecordingPublication(control);
    if (publication.status !== 'stable') {
        throw new Error(`expected stable publication, got ${publication.status}`);
    }
    return publication.sampleCount;
}

function publishedSampleZeroFrame(control: Int32Array): number | null {
    const publication = readRecordingPublication(control);
    if (publication.status !== 'stable') {
        throw new Error(`expected stable publication, got ${publication.status}`);
    }
    return publication.sampleZeroContextFrame;
}

function seedPublication(control: Int32Array, sampleCount: number, sampleZeroContextFrame: number): void {
    storeRecordingSampleZeroContextFrame(control, sampleZeroContextFrame);
    storeRecordingSampleCount(control, sampleCount);
}

describe('RecordingWorkletProcessor (real instance)', () => {
    let proc: RecordingProcessorLike;

    beforeEach(async () => {
        proc = await loadProcessor();
    });

    it('init wires the control words and Float32 ring', () => {
        const { sab, control, ring } = makeSab(8);
        send(proc, { type: 'init', sab });
        // After init, advancing the ring through start+process proves the views
        // alias the same SAB bytes the main thread inspects.
        send(proc, { type: 'start' });
        proc.process([[new Float32Array([0.1, 0.2, 0.3])]]);
        expect(publishedCount(control)).toBe(3);
        expect(ring[0]).toBeCloseTo(0.1, 6);
        expect(ring[1]).toBeCloseTo(0.2, 6);
        expect(ring[2]).toBeCloseTo(0.3, 6);
    });

    it('process is a no-op before start (not active)', () => {
        const { sab, control } = makeSab(8);
        send(proc, { type: 'init', sab });
        proc.process([[new Float32Array([0.5, 0.6])]]);
        expect(publishedCount(control)).toBe(0);
    });

    it('process is a no-op before init (no ring/head)', () => {
        send(proc, { type: 'start' });
        proc.process([[new Float32Array([0.5, 0.6])]]);
        // No throw, no crash — guard returns early.
        expect(proc.process([[new Float32Array([0.5])]])).toBe(true);
    });

    it('process is a no-op when the input is absent or empty', () => {
        const { sab, control } = makeSab(8);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start' });
        // No input bus at all.
        proc.process([[]]);
        // Input channel present but zero-length.
        proc.process([[new Float32Array(0)]]);
        expect(publishedSampleZeroFrame(control)).toBeNull();
        expect(publishedCount(control)).toBe(0);
    });

    it('records successive blocks and wraps around the ring', () => {
        const { sab, control, ring } = makeSab(4);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start' });
        // Block of 3 then 2 → head advances to 5, ring wraps (4-slot).
        vi.stubGlobal('currentFrame', 0);
        proc.process([[new Float32Array([1, 2, 3])]]);
        vi.stubGlobal('currentFrame', 3);
        proc.process([[new Float32Array([4, 5])]]);
        expect(publishedCount(control)).toBe(5);
        // Slot 0 overwritten by sample index 4 (value 5) of the second block.
        expect(ring[0]).toBe(5);
        expect(ring[1]).toBe(2);
        expect(ring[2]).toBe(3);
        expect(ring[3]).toBe(4);
    });

    it('publishes the actual first nonempty block frame and never replaces it', () => {
        const { sab, control, ring } = makeSab(8);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start' });

        vi.stubGlobal('currentFrame', 81);
        proc.process([[]]);
        proc.process([[new Float32Array(0)]]);
        expect(publishedSampleZeroFrame(control)).toBeNull();

        vi.stubGlobal('currentFrame', 0x1_0000_0000 + 23);
        proc.process([[new Float32Array([0.25, -0.5])]]);

        expect(control.length).toBeGreaterThanOrEqual(6);
        expect(Atomics.load(control, RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX)).toBe(1);
        expect(Atomics.load(control, RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX) >>> 0).toBe(23);
        expect(Atomics.load(control, RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX) >>> 0).toBe(1);
        expect(Array.from(ring.slice(0, 2))).toEqual([0.25, -0.5]);

        vi.stubGlobal('currentFrame', 0x1_0000_0000 + 25);
        proc.process([[new Float32Array([0.75])]]);

        expect(Atomics.load(control, RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX) >>> 0).toBe(23);
        expect(Atomics.load(control, RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX) >>> 0).toBe(1);
        expect(Array.from(ring.slice(0, 3))).toEqual([0.25, -0.5, 0.75]);
    });

    it('records the exact half-open stereo range inside the render blocks', () => {
        const { sab, control, ring } = makeSab(16);
        send(proc, { type: 'init', sab, channelCount: 2 });
        send(proc, { type: 'start', startFrame: 102 });

        vi.stubGlobal('currentFrame', 96);
        proc.process([[Float32Array.of(1, 2, 3, 4), Float32Array.of(-1, -2, -3, -4)]]);
        expect(publishedSampleZeroFrame(control)).toBeNull();

        vi.stubGlobal('currentFrame', 100);
        proc.process([[Float32Array.of(5, 6, 7, 8), Float32Array.of(-5, -6, -7, -8)]]);
        expect(publishedSampleZeroFrame(control)).toBe(102);
        expect(publishedCount(control)).toBe(4);

        send(proc, { type: 'stop', endFrame: 106 });
        expect(proc.port.postMessage).not.toHaveBeenCalled();
        vi.stubGlobal('currentFrame', 104);
        proc.process([[Float32Array.of(9, 10, 11, 12), Float32Array.of(-9, -10, -11, -12)]]);
        expect(Array.from(ring.slice(0, publishedCount(control)))).toEqual([7, -7, 8, -8, 9, -9, 10, -10]);
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'stopped', publishedSampleCount: 8 });
    });

    it('acknowledges the actual contiguous PCM when Finish arrives after its frame', () => {
        const { sab, control, ring } = makeSab(16);
        send(proc, { type: 'init', sab, channelCount: 2 });
        send(proc, { type: 'start', startFrame: 102 });

        vi.stubGlobal('currentFrame', 100);
        proc.process([[Float32Array.of(1, 2, 3, 4), Float32Array.of(-1, -2, -3, -4)]]);
        vi.stubGlobal('currentFrame', 104);
        proc.process([[Float32Array.of(5, 6, 7, 8), Float32Array.of(-5, -6, -7, -8)]]);
        send(proc, { type: 'stop', endFrame: 106 });
        vi.stubGlobal('currentFrame', 108);
        proc.process([[Float32Array.of(9, 10, 11, 12), Float32Array.of(-9, -10, -11, -12)]]);

        expect(publishedSampleZeroFrame(control)).toBe(102);
        expect(Array.from(ring.slice(0, publishedCount(control)))).toEqual([3, -3, 4, -4, 5, -5, 6, -6, 7, -7, 8, -8]);
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'stopped', publishedSampleCount: 12 });
    });

    it.each([
        { cutoff: 96, retained: 0 },
        { cutoff: 256, retained: 128 },
        { cutoff: 300, retained: 172 },
        { cutoff: 410, retained: 256 },
        { cutoff: 300.5, retained: null },
    ])(
        'immediately settles the mono Stop prefix at frame $cutoff after correcting a stale label',
        ({ cutoff, retained }) => {
            const { sab, control } = makeSab(256);
            const sideband = new Int32Array(
                new SharedArrayBuffer(RECORDING_DIAGNOSTIC.words * Int32Array.BYTES_PER_ELEMENT)
            );
            send(proc, { type: 'init', sab, trackStopPrefix: true, ringDiagnosticSab: sideband.buffer });
            send(proc, { type: 'start' });
            vi.stubGlobal('currentFrame', 128);
            proc.process([[new Float32Array(128).fill(0.25)]]);
            proc.process([[new Float32Array(128).fill(-0.5)]]);

            send(proc, { type: 'stop', prefixEndFrame: cutoff });
            vi.stubGlobal('currentFrame', 384);
            proc.process([[new Float32Array(128).fill(1)]]);
            expect(readRecordingPublication(control)).toMatchObject({ sampleCount: 256, correctedQuanta: 1 });
            expect(readRecordingProducerDiagnostic(sideband)).toBeNull();
            expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
                type: 'stopped',
                publishedSampleCount: 256,
                prefixEndFrame: cutoff,
                prefixFrameCount: retained,
                sampleZeroContextFrame: 128,
            });
        }
    );

    it.each([
        { cutoff: 255, observedFrame: 384 },
        { cutoff: 256, observedFrame: 384 },
        { cutoff: 257, observedFrame: 384 },
        { cutoff: 448, observedFrame: 384 },
        { cutoff: 256, observedFrame: 64 },
    ])(
        'refuses Stop at frame $cutoff after the next quantum was labeled $observedFrame',
        ({ cutoff, observedFrame }) => {
            const { sab, control } = makeSab(256);
            send(proc, { type: 'init', sab, trackStopPrefix: true });
            send(proc, { type: 'start' });
            vi.stubGlobal('currentFrame', 128);
            expect(proc.process([[new Float32Array(128).fill(0.25)]])).toBe(true);
            vi.stubGlobal('currentFrame', observedFrame);
            expect(proc.process([[new Float32Array(128).fill(-0.5)]])).toBe(false);

            send(proc, { type: 'stop', prefixEndFrame: cutoff });
            expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
            expect(Atomics.load(control, RECORDING_RING_COUNT_LOW_INDEX)).toBe(128);
            expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
                type: 'stopped',
                publishedSampleCount: 128,
                prefixEndFrame: cutoff,
                prefixFrameCount: null,
                sampleZeroContextFrame: 128,
            });
        }
    );

    it('acknowledges the last mono count and leaves the ring invalid when Stop asks for no prefix', () => {
        const { sab, control } = makeSab(256);
        send(proc, { type: 'init', sab, trackStopPrefix: true });
        send(proc, { type: 'start' });
        vi.stubGlobal('currentFrame', 128);
        expect(proc.process([[new Float32Array(128).fill(0.25)]])).toBe(true);
        vi.stubGlobal('currentFrame', 384);
        expect(proc.process([[new Float32Array(128).fill(-0.5)]])).toBe(false);

        send(proc, { type: 'stop' });
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
        expect(Atomics.load(control, RECORDING_RING_COUNT_LOW_INDEX)).toBe(128);
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'stopped', publishedSampleCount: 128 });
    });

    it('rejects a timed mono window if the first input arrived after its start frame', () => {
        const { sab, control } = makeSab(8);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start', startFrame: 102 });
        vi.stubGlobal('currentFrame', 104);

        expect(proc.process([[Float32Array.of(5, 6, 7, 8)]])).toBe(false);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
    });

    it('preserves frame zero as a present capture coordinate', () => {
        const { sab, control } = makeSab(8);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start' });
        vi.stubGlobal('currentFrame', 0);

        proc.process([[new Float32Array([0.5])]]);

        expect(publishedSampleZeroFrame(control)).toBe(0);
    });

    it('publishes stereo as complete left/right pairs across wrap on the same frame clock', () => {
        const { sab, control, ring } = makeSab(6);
        send(proc, { type: 'init', sab, channelCount: 2 });
        send(proc, { type: 'start' });
        vi.stubGlobal('currentFrame', 200);
        proc.process([[new Float32Array([1, 2]), new Float32Array([-1, -2])]]);
        vi.stubGlobal('currentFrame', 202);
        proc.process([[new Float32Array([3, 4]), new Float32Array([-3, -4])]]);
        send(proc, { type: 'stop' });

        expect(Array.from(ring)).toEqual([4, -4, 2, -2, 3, -3]);
        expect(publishedCount(control)).toBe(8);
        expect(publishedSampleZeroFrame(control)).toBe(200);
        expect(proc.port.postMessage).toHaveBeenCalledWith({ type: 'stopped', publishedSampleCount: 8 });
    });

    it('fails instead of publishing a partial stereo quantum', () => {
        const { sab, control } = makeSab(8);
        send(proc, { type: 'init', sab, channelCount: 2 });
        send(proc, { type: 'start' });
        expect(proc.process([[new Float32Array([1, 2])]])).toBe(false);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
        expect(Atomics.load(control, RECORDING_RING_COUNT_LOW_INDEX)).toBe(0);
        expect(proc.port.postMessage).not.toHaveBeenCalled();
    });

    it('publishes the first producer rejection operands before the terminal ring fault', () => {
        const { sab, control } = makeSab(8);
        const sideband = new Int32Array(
            new SharedArrayBuffer(RECORDING_DIAGNOSTIC.words * Int32Array.BYTES_PER_ELEMENT)
        );
        send(proc, { type: 'init', sab, channelCount: 2, ringDiagnosticSab: sideband.buffer });
        const start = 0x1_0000_0000 + 23;
        send(proc, { type: 'start', startFrame: start });
        vi.stubGlobal('currentFrame', start);
        let reasonAtTerminalStore: number | null = null;
        const originalStore = Atomics.store;
        const storeSpy = vi.spyOn(Atomics, 'store').mockImplementation((array, index, value) => {
            if (
                array.buffer === control.buffer &&
                index === RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX &&
                Object.is(value, -1)
            ) {
                reasonAtTerminalStore = Atomics.load(sideband, 0);
            }
            return originalStore(array, index, value);
        });
        try {
            expect(proc.process([[new Float32Array([1, 2]), new Float32Array([3])]])).toBe(false);
        } finally {
            storeSpy.mockRestore();
        }
        expect(reasonAtTerminalStore).toBe(2);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
        expect(Array.from(sideband)).toEqual([
            2, 23, 1, 2, 0, 1, 0, 23, 1, 25, 1, 23, 1, -1, -1, 23, 1, 2, 0, 8, 0, 0, 0, 0,
        ]);
        expect(proc.process([[new Float32Array([1]), new Float32Array([])]])).toBe(true);
        expect(Atomics.load(sideband, 0)).toBe(2);
        expect(readRecordingProducerDiagnostic(sideband)).toMatchObject({
            reason: 'unequal or missing stereo channels',
            substitutedSilence: false,
            currentFrame: start,
            leftLength: 2,
            rightLength: 1,
            firstFrame: start,
            lastFrameExclusive: start + 2,
            startFrame: start,
            endFrame: null,
            expectedFrame: start,
            channelCount: 2,
            ringCapacity: 8,
            publishedSampleCount: 0,
        });
    });

    it('distinguishes missing input from the silence substituted in a rejected quantum', () => {
        const { sab, control } = makeSab(512);
        const sideband = new Int32Array(
            new SharedArrayBuffer(RECORDING_DIAGNOSTIC.words * Int32Array.BYTES_PER_ELEMENT)
        );
        send(proc, { type: 'init', sab, channelCount: 2, ringDiagnosticSab: sideband.buffer });
        send(proc, { type: 'start', startFrame: 100 });
        send(proc, { type: 'stop', endFrame: 100 });
        vi.stubGlobal('currentFrame', 100);
        expect(proc.process([[]])).toBe(false);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
        expect(readRecordingProducerDiagnostic(sideband)).toMatchObject({
            reason: 'empty chosen range',
            currentFrame: 100,
            firstFrame: 100,
            lastFrameExclusive: 100,
            leftLength: null,
            rightLength: null,
            substitutedSilence: true,
        });
    });

    it('rejects a discontinuity rather than dating later stereo frames to the discarded interval', () => {
        const { sab, control } = makeSab(8);
        send(proc, { type: 'init', sab, channelCount: 2 });
        send(proc, { type: 'start' });
        vi.stubGlobal('currentFrame', 300);
        proc.process([[new Float32Array([1]), new Float32Array([-1])]]);
        vi.stubGlobal('currentFrame', 302);
        expect(proc.process([[new Float32Array([2]), new Float32Array([-2])]])).toBe(false);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
        expect(Atomics.load(control, RECORDING_RING_COUNT_LOW_INDEX)).toBe(2);
        expect(proc.port.postMessage).not.toHaveBeenCalled();
    });

    it.each([
        { name: 'skipped quantum', acceptedFrames: [0], expected: 128, observed: 256, count: 128 },
        { name: 'clock regression', acceptedFrames: [0, 128], expected: 256, observed: 0, count: 256 },
    ])(
        'rejects an untimed mono $name without appending undated PCM',
        ({ acceptedFrames, expected, observed, count }) => {
            const { sab, control, ring } = makeSab(1024);
            const sideband = new Int32Array(
                new SharedArrayBuffer(RECORDING_DIAGNOSTIC.words * Int32Array.BYTES_PER_ELEMENT)
            );
            send(proc, { type: 'init', sab, channelCount: 1, ringDiagnosticSab: sideband.buffer });
            send(proc, { type: 'start' });
            for (const frame of acceptedFrames) {
                vi.stubGlobal('currentFrame', frame);
                expect(proc.process([[new Float32Array(128).fill(0.5)]])).toBe(true);
            }
            vi.stubGlobal('currentFrame', observed);
            expect(proc.process([[new Float32Array(128).fill(0.75)]])).toBe(false);
            expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
            expect(readRecordingProducerDiagnostic(sideband)).toMatchObject({
                reason: 'continuity',
                currentFrame: observed,
                firstFrame: observed,
                expectedFrame: expected,
                publishedSampleCount: count,
            });
            expect(Atomics.load(control, RECORDING_RING_COUNT_LOW_INDEX)).toBe(count);
            expect(ring.slice(0, count).every((sample) => sample === 0.5)).toBe(true);
            expect(ring.slice(count).every((sample) => sample === 0)).toBe(true);
            vi.stubGlobal('currentFrame', expected);
            expect(proc.process([[new Float32Array(128).fill(1)]])).toBe(true);
            expect(Atomics.load(control, RECORDING_RING_COUNT_LOW_INDEX)).toBe(count);
            expect(ring.slice(count).every((sample) => sample === 0)).toBe(true);
        }
    );

    describe('an empty render quantum in a placed take', () => {
        const QUANTUM = 128;
        const quantum = (value: number): Float32Array => new Float32Array(QUANTUM).fill(value);
        const at = (frame: number): void => {
            vi.stubGlobal('currentFrame', frame);
        };

        it('is silence from the Record boundary, and later input keeps its frames', () => {
            const { sab, control, ring } = makeSab(1024);
            send(proc, { type: 'init', sab, channelCount: 2 });
            send(proc, { type: 'start', startFrame: 130 });

            at(128);
            expect(proc.process([[]])).toBe(true);
            at(256);
            expect(proc.process([[quantum(1), quantum(-1)]])).toBe(true);

            expect(publishedSampleZeroFrame(control)).toBe(130);
            expect(publishedCount(control)).toBe((126 + QUANTUM) * 2);
            expect(ring.slice(0, 252).every((sample) => sample === 0)).toBe(true);
            expect(Array.from(ring.slice(252, 256))).toEqual([1, -1, 1, -1]);
        });

        it('is silence on its own frames inside a stereo take, through to an immediate Finish', () => {
            const { sab, control, ring } = makeSab(2048);
            send(proc, { type: 'init', sab, channelCount: 2 });
            send(proc, { type: 'start' });

            at(0);
            proc.process([[quantum(0.5), quantum(-0.5)]]);
            at(128);
            proc.process([[]]);
            at(256);
            proc.process([[]]);
            at(384);
            expect(proc.process([[quantum(0.25), quantum(-0.25)]])).toBe(true);
            at(512);
            proc.process([[]]);
            send(proc, { type: 'stop' });

            expect(publishedSampleZeroFrame(control)).toBe(0);
            expect(Array.from(ring.slice(254, 258))).toEqual([0.5, -0.5, 0, 0]);
            expect(ring.slice(256, 768).every((sample) => sample === 0)).toBe(true);
            expect(Array.from(ring.slice(768, 770))).toEqual([0.25, -0.25]);
            expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
                type: 'stopped',
                publishedSampleCount: 5 * QUANTUM * 2,
            });
        });

        it('is one silent sample per frame inside a mono take', () => {
            const { sab, control, ring } = makeSab(1024);
            send(proc, { type: 'init', sab });
            send(proc, { type: 'start' });

            at(0);
            proc.process([[quantum(0.5)]]);
            at(128);
            proc.process([[]]);
            at(256);
            proc.process([[quantum(0.25)]]);

            expect(publishedCount(control)).toBe(3 * QUANTUM);
            expect(ring.slice(QUANTUM, 2 * QUANTUM).every((sample) => sample === 0)).toBe(true);
            expect(ring[2 * QUANTUM]).toBe(0.25);
        });

        it('publishes one quantum per call however long the empty run lasts', () => {
            const { sab, control } = makeSab(8192);
            send(proc, { type: 'init', sab, channelCount: 2 });
            send(proc, { type: 'start' });
            at(0);
            proc.process([[quantum(1), quantum(-1)]]);

            for (let pass = 1; pass <= 10; pass++) {
                at(pass * QUANTUM);
                proc.process([[]]);
                expect(publishedCount(control)).toBe((pass + 1) * QUANTUM * 2);
            }
        });

        it('reaches a timed Finish inside a run that never resumes and records nothing past it', () => {
            const { sab, control, ring } = makeSab(1024);
            send(proc, { type: 'init', sab, channelCount: 2 });
            send(proc, { type: 'start' });

            at(0);
            proc.process([[quantum(1), quantum(-1)]]);
            send(proc, { type: 'stop', endFrame: 200 });
            at(128);
            proc.process([[]]);
            at(256);
            proc.process([[]]);

            expect(publishedCount(control)).toBe(200 * 2);
            expect(ring.slice(256, 400).every((sample) => sample === 0)).toBe(true);
            expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
                type: 'stopped',
                publishedSampleCount: 400,
            });
        });

        it('cannot stand in for a quantum the processor never saw', () => {
            const { sab, control } = makeSab(1024);
            send(proc, { type: 'init', sab, channelCount: 2 });
            send(proc, { type: 'start' });

            at(0);
            proc.process([[quantum(1), quantum(-1)]]);
            at(256);

            expect(proc.process([[]])).toBe(false);
            expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
            expect(Atomics.load(control, RECORDING_RING_COUNT_LOW_INDEX)).toBe(QUANTUM * 2);
        });
    });

    describe('a currentFrame that Chrome left on the previous quantum', () => {
        const QUANTUM = 128;
        const quantum = (value: number): Float32Array => new Float32Array(QUANTUM).fill(value);
        const at = (frame: number): void => {
            vi.stubGlobal('currentFrame', frame);
        };
        const stableCorrectedQuanta = (control: Int32Array): number => {
            const publication = readRecordingPublication(control);
            if (publication.status !== 'stable') {
                throw new Error(`expected stable publication, got ${publication.status}`);
            }
            return publication.correctedQuanta;
        };

        it('records the repeated quantum on its own frames and counts the correction', () => {
            const { sab, control, ring } = makeSab(2048);
            send(proc, { type: 'init', sab, channelCount: 2 });
            send(proc, { type: 'start', startFrame: 384 });

            at(384);
            expect(proc.process([[quantum(1), quantum(-1)]])).toBe(true);
            at(384);
            expect(proc.process([[quantum(2), quantum(-2)]])).toBe(true);
            send(proc, { type: 'stop', endFrame: 768 });
            at(640);
            expect(proc.process([[quantum(3), quantum(-3)]])).toBe(true);

            expect(publishedSampleZeroFrame(control)).toBe(384);
            expect(publishedCount(control)).toBe(3 * QUANTUM * 2);
            expect(stableCorrectedQuanta(control)).toBe(1);
            expect(Array.from(ring.slice(254, 258))).toEqual([1, -1, 2, -2]);
            expect(Array.from(ring.slice(510, 514))).toEqual([2, -2, 3, -3]);
            expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
                type: 'stopped',
                publishedSampleCount: 3 * QUANTUM * 2,
            });
        });

        it('corrects consecutive repeated labels in an untimed mono take', () => {
            const { sab, control, ring } = makeSab(1024);
            send(proc, { type: 'init', sab, channelCount: 1 });
            send(proc, { type: 'start' });

            for (const [frame, sample] of [
                [384, 1],
                [384, 2],
                [384, 3],
                [768, 4],
            ] as const) {
                at(frame);
                expect(proc.process([[quantum(sample)]])).toBe(true);
            }

            expect(publishedSampleZeroFrame(control)).toBe(384);
            expect(publishedCount(control)).toBe(4 * QUANTUM);
            expect(stableCorrectedQuanta(control)).toBe(2);
            expect(Array.from(ring.slice(126, 130))).toEqual([1, 1, 2, 2]);
            expect(Array.from(ring.slice(254, 258))).toEqual([2, 2, 3, 3]);
            expect(Array.from(ring.slice(382, 386))).toEqual([3, 3, 4, 4]);
        });

        it('still abandons a take whose next quantum skipped one', () => {
            const { sab, control } = makeSab(2048);
            send(proc, { type: 'init', sab, channelCount: 2 });
            send(proc, { type: 'start', startFrame: 384 });

            at(384);
            proc.process([[quantum(1), quantum(-1)]]);
            at(640);

            expect(proc.process([[quantum(2), quantum(-2)]])).toBe(false);
            expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
            expect(Atomics.load(control, RECORDING_RING_COUNT_LOW_INDEX)).toBe(QUANTUM * 2);
        });

        it('still abandons a take whose currentFrame went back', () => {
            const { sab, control } = makeSab(2048);
            send(proc, { type: 'init', sab, channelCount: 2 });
            send(proc, { type: 'start', startFrame: 384 });

            at(384);
            proc.process([[quantum(1), quantum(-1)]]);
            at(512);
            proc.process([[quantum(2), quantum(-2)]]);
            at(384);

            expect(proc.process([[quantum(3), quantum(-3)]])).toBe(false);
            expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
            expect(Atomics.load(control, RECORDING_RING_COUNT_LOW_INDEX)).toBe(2 * QUANTUM * 2);
        });
    });

    it('stop sets inactive and acknowledges the final cumulative sample count', () => {
        const { sab, control } = makeSab(16);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start' });
        proc.process([[new Float32Array([0.1, 0.2])]]);
        send(proc, { type: 'stop' });
        expect(proc.port.postMessage).toHaveBeenCalledWith({ type: 'stopped', publishedSampleCount: 2 });
        // After stop, further process calls do not advance the head.
        proc.process([[new Float32Array([0.3, 0.4])]]);
        expect(publishedCount(control)).toBe(2);
    });

    it('preserves right-channel-only stereo signal when left is silent', () => {
        const { sab, control, ring } = makeSab(8);
        send(proc, { type: 'init', sab, channelCount: 2 });
        send(proc, { type: 'start' });
        vi.stubGlobal('currentFrame', 0);
        expect(proc.process([[Float32Array.of(0, 0, 0), Float32Array.of(0.25, -0.5, 0.75)]])).toBe(true);
        send(proc, { type: 'stop' });

        expect(publishedCount(control)).toBe(6);
        expect(Array.from(ring.slice(0, 6))).toEqual([0, 0.25, 0, -0.5, 0, 0.75]);
        expect(proc.port.postMessage).toHaveBeenCalledWith({ type: 'stopped', publishedSampleCount: 6 });
    });

    it('captures mono-1 from channel 0 and mono-2 right-only signal from channel 1 as mono', () => {
        const mono1 = makeSab(8);
        send(proc, { type: 'init', sab: mono1.sab, channelCount: 1 });
        send(proc, { type: 'start' });
        vi.stubGlobal('currentFrame', 0);
        expect(proc.process([[Float32Array.of(0.125, -0.25), Float32Array.of(0.5, -0.75)]])).toBe(true);
        send(proc, { type: 'stop' });
        expect(publishedCount(mono1.control)).toBe(2);
        expect(Array.from(mono1.ring.slice(0, 2))).toEqual([0.125, -0.25]);

        const mono2 = makeSab(8);
        send(proc, { type: 'init', sab: mono2.sab, channelCount: 1, inputChannel: 1 });
        send(proc, { type: 'start' });
        vi.stubGlobal('currentFrame', 0);
        expect(proc.process([[Float32Array.of(0, 0, 0), Float32Array.of(0.25, -0.5, 0.75)]])).toBe(true);
        send(proc, { type: 'stop' });
        expect(publishedCount(mono2.control)).toBe(3);
        expect(Array.from(mono2.ring.slice(0, 3))).toEqual([0.25, -0.5, 0.75]);
        expect(proc.port.postMessage).toHaveBeenLastCalledWith({ type: 'stopped', publishedSampleCount: 3 });
    });

    it('dates and bounds the Stop prefix in frames for stereo capture', () => {
        const { sab, control } = makeSab(1024);
        send(proc, { type: 'init', sab, channelCount: 2, trackStopPrefix: true });
        send(proc, { type: 'start' });
        vi.stubGlobal('currentFrame', 128);
        expect(proc.process([[new Float32Array(128).fill(0), new Float32Array(128).fill(0.5)]])).toBe(true);
        vi.stubGlobal('currentFrame', 256);
        expect(proc.process([[new Float32Array(128).fill(0), new Float32Array(128).fill(-0.25)]])).toBe(true);

        send(proc, { type: 'stop', prefixEndFrame: 300 });
        expect(publishedCount(control)).toBe(512);
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'stopped',
            publishedSampleCount: 512,
            prefixEndFrame: 300,
            prefixFrameCount: 172,
            sampleZeroContextFrame: 128,
        });
    });

    it('acknowledges sample count 0 when stopped before init', () => {
        send(proc, { type: 'stop' });
        expect(proc.port.postMessage).toHaveBeenCalledWith({ type: 'stopped', publishedSampleCount: 0 });
    });

    it('allowLateStart captures from exact startFrame when reached on time and preserves sample-zero frame', () => {
        const { sab, control, ring } = makeSab(512);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start', startFrame: 200, allowLateStart: true });

        vi.stubGlobal('currentFrame', 0);
        expect(proc.process([[new Float32Array(128).fill(0.1)]])).toBe(true);
        expect(publishedCount(control)).toBe(0);
        expect(publishedSampleZeroFrame(control)).toBeNull();

        const block = new Float32Array(128);
        for (let i = 0; i < 128; i++) {
            block[i] = i;
        }
        vi.stubGlobal('currentFrame', 128);
        expect(proc.process([[block]])).toBe(true);

        expect(publishedSampleZeroFrame(control)).toBe(200);
        expect(publishedCount(control)).toBe(56);
        expect(ring[0]).toBe(72);
        expect(ring[55]).toBe(127);
    });

    it('allowLateStart begins at blockStart when startFrame was already missed and still enforces later continuity', () => {
        const { sab, control, ring } = makeSab(512);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start', startFrame: 100, allowLateStart: true });

        vi.stubGlobal('currentFrame', 256);
        expect(proc.process([[new Float32Array(128).fill(0.25)]])).toBe(true);
        expect(publishedSampleZeroFrame(control)).toBe(256);
        expect(publishedCount(control)).toBe(128);
        expect(ring[0]).toBeCloseTo(0.25, 6);

        // Subsequent continuity gap still abandons the take.
        vi.stubGlobal('currentFrame', 512);
        expect(proc.process([[new Float32Array(128).fill(0.5)]])).toBe(false);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
    });

    it('omitting allowLateStart rejects a missed startFrame as a continuity error', () => {
        const { sab, control } = makeSab(512);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start', startFrame: 100 });

        vi.stubGlobal('currentFrame', 256);
        expect(proc.process([[new Float32Array(128).fill(0.25)]])).toBe(false);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
    });

    it('computes exact prefixFrameCount on Stop with prefixEndFrame when startFrame was armed', () => {
        const { sab, control } = makeSab(512);
        send(proc, { type: 'init', sab, trackStopPrefix: true });
        send(proc, { type: 'start', startFrame: 200, allowLateStart: true });

        vi.stubGlobal('currentFrame', 128);
        expect(proc.process([[new Float32Array(128).fill(0.2)]])).toBe(true);
        vi.stubGlobal('currentFrame', 256);
        expect(proc.process([[new Float32Array(128).fill(0.4)]])).toBe(true);

        send(proc, { type: 'stop', prefixEndFrame: 310 });
        expect(publishedCount(control)).toBe(184);
        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'stopped',
            publishedSampleCount: 184,
            prefixEndFrame: 310,
            prefixFrameCount: 110,
            sampleZeroContextFrame: 200,
        });
    });

    it('shifts the capture start frame when a revised start message arrives before any frame is published', () => {
        const { sab, control } = makeSab(512);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start', startFrame: 200, allowLateStart: true });
        // Before frame 200 arrives, shift startFrame to 300.
        vi.stubGlobal('currentFrame', 0);
        expect(proc.process([[new Float32Array(128).fill(0.1)]])).toBe(true);
        send(proc, { type: 'start', startFrame: 300, allowLateStart: true });

        vi.stubGlobal('currentFrame', 128);
        expect(proc.process([[new Float32Array(128).fill(0.2)]])).toBe(true);
        expect(publishedCount(control)).toBe(0);

        vi.stubGlobal('currentFrame', 256);
        expect(proc.process([[new Float32Array(128).fill(0.3)]])).toBe(true);
        expect(publishedSampleZeroFrame(control)).toBe(300);
        expect(publishedCount(control)).toBe(84);
    });

    it('ignores a second start message after frames have already been published', () => {
        const { sab, control } = makeSab(512);
        send(proc, { type: 'init', sab });
        send(proc, { type: 'start', startFrame: 200, allowLateStart: true });

        vi.stubGlobal('currentFrame', 128);
        expect(proc.process([[new Float32Array(128).fill(0.25)]])).toBe(true);
        expect(publishedSampleZeroFrame(control)).toBe(200);
        expect(publishedCount(control)).toBe(56);

        // Sending a late start with a shifted frame must be ignored instead of
        // overwriting _startFrame or triggering a continuity protocol-error.
        send(proc, { type: 'start', startFrame: 400, allowLateStart: true });
        vi.stubGlobal('currentFrame', 256);
        expect(proc.process([[new Float32Array(128).fill(0.5)]])).toBe(true);
        expect(publishedSampleZeroFrame(control)).toBe(200);
        expect(publishedCount(control)).toBe(184);
        expect(readRecordingPublication(control)).toMatchObject({ status: 'stable', sampleCount: 184 });
    });
});

describe('writeRingRelease (SPSC release/acquire fence)', () => {
    // Import the real producer-side publish (the processor re-uses it).
    let writeRingRelease: typeof import('../recordingProcessor').writeRingRelease;
    beforeEach(async () => {
        ({ writeRingRelease } = await import('../recordingProcessor'));
    });

    it('publishes the head only after the samples are written', () => {
        const { control, ring } = makeSab(8);
        const block = new Float32Array([0.1, 0.2, 0.3]);
        let sequenceDuringFirstWrite: number | null = null;
        let frameDuringFirstWrite: number | null = null;
        const observedRing = new Proxy(ring, {
            set(target, property, value): boolean {
                if (sequenceDuringFirstWrite === null && typeof property === 'string' && /^\d+$/.test(property)) {
                    sequenceDuringFirstWrite = Atomics.load(control, RECORDING_RING_SEQUENCE_INDEX) >>> 0;
                    const frameLow = Atomics.load(control, RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX) >>> 0;
                    const frameHigh = Atomics.load(control, RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX) >>> 0;
                    frameDuringFirstWrite = frameHigh * 0x1_0000_0000 + frameLow;
                }
                return Reflect.set(target, property, value, target);
            },
            get: (target, property) => Reflect.get(target, property, target),
        });
        const next = writeRingRelease(observedRing, control, 0, block, 4_294_967_301);
        expect(next).toBe(3);
        expect(sequenceDuringFirstWrite).toBe(1);
        expect(frameDuringFirstWrite).toBe(4_294_967_301);
        expect(publishedCount(control)).toBe(3);
        expect(publishedSampleZeroFrame(control)).toBe(4_294_967_301);
        expect(ring[0]).toBeCloseTo(0.1, 6);
        expect(ring[1]).toBeCloseTo(0.2, 6);
        expect(ring[2]).toBeCloseTo(0.3, 6);
    });

    it('wraps the ring correctly across two blocks that overflow the slots', () => {
        const { control, ring } = makeSab(4);
        writeRingRelease(ring, control, 0, new Float32Array([1, 2, 3]), 41);
        writeRingRelease(ring, control, 3, new Float32Array([4, 5]), 169);
        expect(publishedCount(control)).toBe(5);
        expect(ring[0]).toBe(5); // wrapped over slot 0
        expect(ring[1]).toBe(2);
        expect(ring[2]).toBe(3);
        expect(ring[3]).toBe(4);
    });

    it('keeps indexing the ring after the Int32 publication crosses its signed boundary', () => {
        const { control, ring } = makeSab(512);
        const beforeRollover = 2_147_483_600;
        seedPublication(control, beforeRollover, 9);
        const first = new Float32Array(128).fill(0.25);
        const second = new Float32Array(128).fill(0.75);

        const afterFirst = writeRingRelease(ring, control, beforeRollover, first, 137);
        const afterSecond = writeRingRelease(ring, control, afterFirst, second, 265);

        expect(afterSecond).toBe(beforeRollover + 256);
        expect(publishedCount(control)).toBe(beforeRollover + 256);
        expect(ring[beforeRollover % ring.length]).toBe(0.25);
        expect(ring[afterFirst % ring.length]).toBe(0.75);
    });

    it('keeps exact publication and indexing across the full unsigned boundary and sequence wrap', () => {
        const { control, ring } = makeSab(512);
        const beforeRollover = 0x1_0000_0000 - 64;
        seedPublication(control, beforeRollover, 11);
        Atomics.store(control, RECORDING_RING_SEQUENCE_INDEX, -2);

        const afterFirst = writeRingRelease(ring, control, beforeRollover, new Float32Array(128).fill(0.5), 139);
        writeRingRelease(ring, control, afterFirst, new Float32Array(128).fill(-0.5), 267);

        expect(Atomics.load(control, RECORDING_RING_SEQUENCE_INDEX) >>> 0).toBe(2);
        expect(publishedCount(control)).toBe(0x1_0000_0000 + 192);
        expect(ring[448]).toBe(0.5);
        expect(ring[64]).toBe(-0.5);
    });
});
