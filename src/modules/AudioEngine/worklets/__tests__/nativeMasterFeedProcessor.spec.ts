import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNativeMasterPcmRing } from '../../repositories/engineTransport/createNativeMasterPcmRing';

type FeedProcessorLike = {
    port: {
        onmessage: ((event: { data: unknown }) => void) | null;
        postMessage: (msg: unknown) => void;
    };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const registry = new Map<string, new () => FeedProcessorLike>();

class AudioWorkletProcessorShim {
    port = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage: vi.fn(),
    };
}

vi.stubGlobal('AudioWorkletProcessor', AudioWorkletProcessorShim);
vi.stubGlobal('registerProcessor', (name: string, proc: new () => FeedProcessorLike) => {
    registry.set(name, proc);
});
vi.stubGlobal('sampleRate', 48_000);

async function loadProcessor(): Promise<FeedProcessorLike> {
    await import('../nativeMasterFeedProcessor');
    const Ctor = registry.get('native-master-feed-processor');
    if (!Ctor) {
        throw new Error('native-master-feed-processor was not registered');
    }
    return new Ctor();
}

function initProcessor(proc: FeedProcessorLike, sab: SharedArrayBuffer): void {
    if (!proc.port.onmessage) {
        throw new Error('processor port handler missing');
    }
    proc.port.onmessage({ data: { type: 'init', sab } });
}

function makeStereoOutput(length = 128): [Float32Array, Float32Array] {
    return [new Float32Array(length).fill(9), new Float32Array(length).fill(9)];
}

describe('NativeMasterFeedWorkletProcessor', () => {
    beforeEach(() => {
        vi.stubGlobal('sampleRate', 48_000);
    });

    it('returns true and overwrites every sample of both channels with exact zeros before init and on underrun', async () => {
        const proc = await loadProcessor();
        const [uninitL, uninitR] = makeStereoOutput();
        uninitL.fill(0.75);
        uninitR.fill(-0.75);

        expect(proc.process([], [[uninitL, uninitR]])).toBe(true);
        expect(uninitL.every((value) => value === 0)).toBe(true);
        expect(uninitR.every((value) => value === 0)).toBe(true);

        const ring = createNativeMasterPcmRing();
        initProcessor(proc, ring.sab);
        uninitL.fill(0.5);
        uninitR.fill(0.5);

        expect(proc.process([], [[uninitL, uninitR]])).toBe(true);
        expect(uninitL.every((value) => value === 0)).toBe(true);
        expect(uninitR.every((value) => value === 0)).toBe(true);

        // A one-channel output buffer is also filled cleanly without throwing.
        uninitL.fill(0.5);
        expect(proc.process([], [[uninitL]])).toBe(true);
        expect(uninitL.every((value) => value === 0)).toBe(true);
    });

    it('emits left and right ring samples in order without cross-talk and zeroes the underrun tail', async () => {
        const proc = await loadProcessor();
        const ring = createNativeMasterPcmRing();
        initProcessor(proc, ring.sab);

        const left = Float32Array.from({ length: 130 }, (_, index) => (index + 1) * 0.25);
        const right = Float32Array.from({ length: 130 }, (_, index) => -(index + 1) * 0.5);
        ring.write(left, right, 130, 48_000);

        const [outL, outR] = makeStereoOutput();
        expect(proc.process([], [[outL, outR]])).toBe(true);
        expect(Array.from(outL)).toEqual(Array.from(left.subarray(0, 128)));
        expect(Array.from(outR)).toEqual(Array.from(right.subarray(0, 128)));

        // Next quantum has only frames 128 and 129 left: sample 128 plays once, then underrun zeros.
        const [nextL, nextR] = makeStereoOutput();
        proc.process([], [[nextL, nextR]]);
        expect(nextL[0]).toBe(left[128]);
        expect(nextR[0]).toBe(right[128]);
        expect(nextL.subarray(1).every((value) => value === 0)).toBe(true);
        expect(nextR.subarray(1).every((value) => value === 0)).toBe(true);
    });

    it('resamples 44.1 kHz native frames into a 48 kHz quantum with linear interpolation', async () => {
        const proc = await loadProcessor();
        const ring = createNativeMasterPcmRing();
        initProcessor(proc, ring.sab);

        const left = Float32Array.from({ length: 1_024 }, (_, index) => index * 0.5);
        const right = Float32Array.from({ length: 1_024 }, (_, index) => index * -0.25);
        ring.write(left, right, 1_024, 44_100);

        const [outL, outR] = makeStereoOutput();
        proc.process([], [[outL, outR]]);

        const step = 44_100 / 48_000;
        expect(outL[0]).toBeCloseTo(0, 6);
        expect(outL[1]).toBeCloseTo(step * 0.5, 6);
        expect(outL[20]).toBeCloseTo(20 * step * 0.5, 6);
        expect(outR[10]).toBeCloseTo(10 * step * -0.25, 6);

        const header = new Int32Array(ring.sab, 0, 4);
        expect(Atomics.load(header, 2)).toBe(Math.floor(128 * step));
    });

    it('flushes stale unread frames on a generation bump and then plays post-flush frames immediately', async () => {
        const proc = await loadProcessor();
        const ring = createNativeMasterPcmRing();
        initProcessor(proc, ring.sab);

        const stale = new Float32Array(512).fill(0.8);
        ring.write(stale, stale, 512, 48_000);
        const [warmL] = makeStereoOutput();
        proc.process([], [[warmL, warmL]]);
        expect(warmL[0]).toBeCloseTo(0.8, 6);

        // Flush with no new PCM yet: pre-existing 512-384 stale frames are dropped, all zeros.
        ring.flush();
        const [flushL, flushR] = makeStereoOutput();
        flushL.fill(0.5);
        flushR.fill(0.5);
        proc.process([], [[flushL, flushR]]);
        expect(flushL.every((value) => value === 0)).toBe(true);
        expect(flushR.every((value) => value === 0)).toBe(true);

        // Fresh session PCM arrives; flush cursor must not skip past it.
        ring.write(
            Float32Array.from({ length: 256 }, (_, i) => i * 0.125),
            new Float32Array(256).fill(-0.25),
            256,
            48_000
        );
        const [freshL, freshR] = makeStereoOutput();
        freshL.fill(7);
        freshR.fill(7);
        proc.process([], [[freshL, freshR]]);
        expect(Array.from(freshL)).toEqual(Array.from({ length: 128 }, (_, i) => i * 0.125));
        expect(Array.from(freshR)).toEqual(Array.from({ length: 128 }, () => -0.25));
    });

    it('plays new PCM appended after a flush even when it lands before the next quantum', async () => {
        const proc = await loadProcessor();
        const ring = createNativeMasterPcmRing();
        initProcessor(proc, ring.sab);

        ring.write(new Float32Array(300).fill(0.7), new Float32Array(300).fill(0.7), 300, 48_000);
        proc.process([], [makeStereoOutput()]);

        // One atomic pump turn: flush old session, then decode+write first new chunk before render quantum.
        ring.flush();
        ring.write(new Float32Array(256).fill(0.4), new Float32Array(256).fill(-0.4), 256, 48_000);

        const [outL, outR] = makeStereoOutput();
        proc.process([], [[outL, outR]]);
        expect(outL[0]).toBeCloseTo(0.4, 6);
        expect(outR[0]).toBeCloseTo(-0.4, 6);
        expect(outL.every((value) => value > 0.39 && value < 0.41)).toBe(true);
    });

    it('keeps stereo order and continuity across ring wrap-around past capacity', async () => {
        const proc = await loadProcessor();
        const ring = createNativeMasterPcmRing();
        initProcessor(proc, ring.sab);

        const chunkL = new Float32Array(128);
        const chunkR = new Float32Array(128);
        const fillChunk = (startFrame: number): void => {
            for (let index = 0; index < 128; index++) {
                const frame = startFrame + index;
                chunkL[index] = frame / 256;
                chunkR[index] = frame / 512 + 1_000;
            }
        };

        fillChunk(0);
        ring.write(chunkL, chunkR, 128, 48_000);
        fillChunk(128);
        ring.write(chunkL, chunkR, 128, 48_000);

        let readFrame = 0;
        let writtenFrame = 256;
        const blockMatches: boolean[] = [];
        for (let block = 0; block < 400; block++) {
            fillChunk(writtenFrame);
            ring.write(chunkL, chunkR, 128, 48_000);
            writtenFrame += 128;
            const [outL, outR] = makeStereoOutput();
            const ok = proc.process([], [[outL, outR]]);
            readFrame += 128;
            blockMatches.push(
                ok &&
                    outL.every((value, index) => value === (readFrame - 128 + index) / 256) &&
                    outR.every((value, index) => value === (readFrame - 128 + index) / 512 + 1_000)
            );
        }

        expect(writtenFrame).toBeGreaterThan(48_000);
        expect(blockMatches).toHaveLength(400);
        expect(blockMatches.every(Boolean)).toBe(true);
    });

    it('bounds backlog growth by jumping toward the write head when half the ring is full', async () => {
        const proc = await loadProcessor();
        const ring = createNativeMasterPcmRing();
        initProcessor(proc, ring.sab);

        const deep = new Float32Array(30_000).fill(0.5);
        ring.write(deep, deep, 30_000, 48_000);

        const [outL] = makeStereoOutput();
        proc.process([], [[outL]]);

        const header = new Int32Array(ring.sab, 0, 4);
        // Caught up to write - quarter ring (18_000) plus one rendered quantum.
        expect(Atomics.load(header, 2)).toBe(30_000 - 12_000 + 128);
        expect(outL.every((value) => value === 0.5)).toBe(true);
    });

    it('flush releases full ring space immediately so pre-quantum fresh PCM plays past a near-full stale ring', async () => {
        const proc = await loadProcessor();
        const ring = createNativeMasterPcmRing();
        initProcessor(proc, ring.sab);
        const header = new Int32Array(ring.sab, 0, 4);

        // Fill most of the ring without running a worklet quantum, so the consumer
        // read cursor has not moved and stale backlog occupies 47_900 slots.
        ring.write(new Float32Array(47_900).fill(0.9), new Float32Array(47_900).fill(-0.9), 47_900, 48_000);
        ring.flush();
        expect(Atomics.load(header, 2)).toBe(47_900);

        // Append 1_000 fresh frames BEFORE the next worklet quantum: all 1_000 must
        // fit (without flush syncing READ_CURSOR, only 100 slots would be free).
        const freshL = Float32Array.from({ length: 1_000 }, (_, index) => index / 1_024);
        const freshR = Float32Array.from({ length: 1_000 }, (_, index) => -index / 1_024);
        ring.write(freshL, freshR, 1_000, 48_000);
        expect(Atomics.load(header, 0)).toBe(47_900 + 1_000);

        const [outL, outR] = makeStereoOutput();
        expect(proc.process([], [[outL, outR]])).toBe(true);
        expect(Array.from(outL)).toEqual(Array.from(freshL.subarray(0, 128)));
        expect(Array.from(outR)).toEqual(Array.from(freshR.subarray(0, 128)));
    });

    it('recovers from negative backlog on both a plain cursor reset and a stale flush cursor near wrap', async () => {
        const proc = await loadProcessor();
        const ring = createNativeMasterPcmRing();
        initProcessor(proc, ring.sab);
        const header = new Int32Array(ring.sab, 0, 4);

        ring.write(new Float32Array(300).fill(0.75), new Float32Array(300).fill(0.75), 300, 48_000);
        proc.process([], [makeStereoOutput()]);
        expect(Atomics.load(header, 2)).toBe(128);

        // Plain cursor reset (write < local readPos, same generation): backlog is negative.
        const leftRing = new Float32Array(ring.sab, 64, 100);
        const rightRing = new Float32Array(ring.sab, 64 + 48_000 * 4, 100);
        for (let index = 0; index < 100; index++) {
            leftRing[index] = 0.25 + index / 1_024;
            rightRing[index] = -(0.25 + index / 1_024);
        }
        Atomics.store(header, 0, 100);
        const [outL, outR] = makeStereoOutput();
        expect(proc.process([], [[outL, outR]])).toBe(true);
        expect(Array.from(outL.subarray(0, 32))).toEqual(Array.from(leftRing.subarray(0, 32)));
        expect(Array.from(outR.subarray(0, 32))).toEqual(Array.from(rightRing.subarray(0, 32)));
        expect(Atomics.load(header, 2)).toBe(99);

        // Generation bump with a stale flush cursor far above the new write cursor.
        const proc2 = await loadProcessor();
        const ring2 = createNativeMasterPcmRing();
        initProcessor(proc2, ring2.sab);
        const header2 = new Int32Array(ring2.sab, 0, 4);
        const leftRing2 = new Float32Array(ring2.sab, 64, 100);
        for (let index = 0; index < 100; index++) {
            leftRing2[index] = 0.5 + index / 1_024;
        }
        new Float32Array(ring2.sab, 16, 1)[0] = 48_000;
        Atomics.store(header2, 3, 900_000_000);
        Atomics.add(header2, 1, 1);
        Atomics.store(header2, 0, 100);

        const [wrapL, wrapR] = makeStereoOutput();
        expect(proc2.process([], [[wrapL, wrapR]])).toBe(true);
        expect(Array.from(wrapL.subarray(0, 32))).toEqual(Array.from(leftRing2.subarray(0, 32)));
        expect(Atomics.load(header2, 2)).toBe(99);
    });

    it('resets write, read, and flush cursors together when the producer write cursor wraps', () => {
        const ring = createNativeMasterPcmRing();
        const header = new Int32Array(ring.sab, 0, 4);
        Atomics.store(header, 0, 1_000_000_000);
        Atomics.store(header, 2, 999_000_000);
        const left = new Float32Array([0.125, 0.25, 0.375, 0.5]);
        ring.write(left, left, 4, 48_000);

        expect(Atomics.load(header, 0)).toBe(4);
        expect(Atomics.load(header, 2)).toBe(0);
        expect(Atomics.load(header, 3)).toBe(0);
        expect(Atomics.load(header, 1)).toBe(1);
        expect(Array.from(new Float32Array(ring.sab, 64, 4))).toEqual(Array.from(left));
    });

    it('stops processing and returns false after a shutdown message', async () => {
        const proc = await loadProcessor();
        const ring = createNativeMasterPcmRing();
        initProcessor(proc, ring.sab);

        if (!proc.port.onmessage) {
            throw new Error('processor port handler missing');
        }
        proc.port.onmessage({ data: { type: 'shutdown' } });

        expect(proc.process([], [makeStereoOutput()])).toBe(false);
    });
});
