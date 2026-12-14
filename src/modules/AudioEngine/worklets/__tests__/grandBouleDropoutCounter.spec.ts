import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Audit RT-10 — Grand Boule's ring-buffer starvation is the one dropout the
 * engine genuinely detects on the worklet side: when the engine Worker has not
 * published a full quantum, the processor outputs silence. It used to do that
 * with no trace at all. Now it bumps the shared dropout counters.
 *
 * These specs drive the real processor, not a stand-in: a fed ring must leave
 * the tally at zero, a starved ring must increment it, and the pre-roll gap
 * before the Worker's very first block must not be counted as a dropout.
 */

type GrandBouleProcessorLike = {
    port: {
        close: ReturnType<typeof vi.fn>;
        onmessage: ((event: { data: unknown }) => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
    };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const registry = new Map<string, new () => GrandBouleProcessorLike>();

class AudioWorkletProcessorShim {
    port = {
        close: vi.fn(),
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage: vi.fn(),
    };
}

vi.stubGlobal('AudioWorkletProcessor', AudioWorkletProcessorShim);
vi.stubGlobal('registerProcessor', (name: string, proc: new () => GrandBouleProcessorLike) => {
    registry.set(name, proc);
});
vi.stubGlobal('sampleRate', 48_000);
const FIRST_QUANTUM_FRAME = 12_800;
let nextQuantumFrame = FIRST_QUANTUM_FRAME;

// Mirrors DROPOUT_IDX in engine/dropoutCounter.ts (worklet stays isolated).
const BLOCKS_IDX = 0;
const SILENT_FRAMES_IDX = 1;
const LAST_FRAME_IDX = 2;

const WRITE_HEAD_IDX = 0;
const READ_HEAD_IDX = 1;
const SLEEP_HEAD_IDX = 3;
const LIFECYCLE_IDX = 4;
const RING_FRAMES = 1_024;
const FRAMES = 128;
const HEADER_BYTES = 7 * Int32Array.BYTES_PER_ELEMENT;

function makeRingSab(): { sab: SharedArrayBuffer; controlInts: Int32Array; leftRing: Float32Array } {
    const sab = new SharedArrayBuffer(HEADER_BYTES + RING_FRAMES * 2 * Float32Array.BYTES_PER_ELEMENT);
    const controlInts = new Int32Array(sab, 0, 7);
    Atomics.store(controlInts, SLEEP_HEAD_IDX, -1);
    const leftRing = new Float32Array(sab, HEADER_BYTES, RING_FRAMES);
    return { sab, controlInts, leftRing };
}

async function loadProcessor(): Promise<GrandBouleProcessorLike> {
    await import('../grandBouleProcessor');
    const Ctor = registry.get('grand-boule-processor');
    if (!Ctor) {
        throw new Error('grand-boule-processor was not registered');
    }
    return new Ctor();
}

/** Render one quantum, advancing `currentFrame` as the render thread does. */
function renderBlock(proc: GrandBouleProcessorLike): Float32Array[] {
    const output = [new Float32Array(FRAMES), new Float32Array(FRAMES)];
    vi.stubGlobal('currentFrame', nextQuantumFrame);
    nextQuantumFrame += FRAMES;
    proc.process([], [output]);
    return output;
}

describe('GrandBouleProcessor dropout counting (audit RT-10)', () => {
    let dropoutSab: SharedArrayBuffer;
    let dropoutInts: Int32Array;
    let ring: ReturnType<typeof makeRingSab>;

    beforeEach(() => {
        dropoutSab = new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT);
        dropoutInts = new Int32Array(dropoutSab);
        ring = makeRingSab();
        nextQuantumFrame = FIRST_QUANTUM_FRAME;
    });

    async function readyProcessor(): Promise<GrandBouleProcessorLike> {
        const proc = await loadProcessor();
        proc.port.onmessage?.({ data: { type: 'init', sab: ring.sab, dropoutSab } });
        return proc;
    }

    /** Publish `frames` of recognizable audio into the ring. */
    function publish(frames: number): void {
        const writeHead = Atomics.load(ring.controlInts, WRITE_HEAD_IDX);
        for (let index = 0; index < frames; index++) {
            ring.leftRing[(writeHead + index) % RING_FRAMES] = 0.5;
        }
        Atomics.store(ring.controlInts, WRITE_HEAD_IDX, writeHead + frames);
    }

    it('counts nothing while the worker keeps the ring fed', async () => {
        const proc = await readyProcessor();
        publish(FRAMES * 4);

        for (let block = 0; block < 4; block++) {
            const output = renderBlock(proc);
            expect(output[0]![0]).toBeCloseTo(0.5, 5);
        }

        expect(Atomics.load(dropoutInts, BLOCKS_IDX)).toBe(0);
        expect(Atomics.load(dropoutInts, SILENT_FRAMES_IDX)).toBe(0);
        expect(Atomics.load(ring.controlInts, READ_HEAD_IDX)).toBe(FRAMES * 4);
    });

    it('counts a block and its silent frames when the ring starves mid-stream', async () => {
        const proc = await readyProcessor();
        publish(FRAMES);
        renderBlock(proc);

        // Worker fell behind: nothing new published, so this block outputs silence.
        const starved = renderBlock(proc);

        expect(Array.from(starved[0]!).every((sample) => sample === 0)).toBe(true);
        expect(Atomics.load(dropoutInts, BLOCKS_IDX)).toBe(1);
        expect(Atomics.load(dropoutInts, SILENT_FRAMES_IDX)).toBe(FRAMES);
        expect(Atomics.load(dropoutInts, LAST_FRAME_IDX)).toBe(FIRST_QUANTUM_FRAME + FRAMES);
    });

    it('does not count intentional sleep when lifecycle and drain-boundary reads straddle publication', async () => {
        const proc = await readyProcessor();
        publish(FRAMES);
        renderBlock(proc);

        Atomics.store(ring.controlInts, SLEEP_HEAD_IDX, -1);
        Atomics.store(ring.controlInts, LIFECYCLE_IDX, 3);
        const sleeping = renderBlock(proc);

        expect(Array.from(sleeping[0]!).every((sample) => sample === 0)).toBe(true);
        expect(Atomics.load(dropoutInts, BLOCKS_IDX)).toBe(0);
    });

    it('accumulates across consecutive starved blocks and stops when the worker catches up', async () => {
        const proc = await readyProcessor();
        publish(FRAMES);
        renderBlock(proc);

        renderBlock(proc);
        renderBlock(proc);
        renderBlock(proc);
        expect(Atomics.load(dropoutInts, BLOCKS_IDX)).toBe(3);
        expect(Atomics.load(dropoutInts, SILENT_FRAMES_IDX)).toBe(FRAMES * 3);

        publish(FRAMES);
        const recovered = renderBlock(proc);

        expect(recovered[0]![0]).toBeCloseTo(0.5, 5);
        expect(Atomics.load(dropoutInts, BLOCKS_IDX)).toBe(3);
    });

    it('does not count the pre-roll before the worker has published its first block', async () => {
        const proc = await readyProcessor();

        // Ring empty from the start — this is startup, not a dropout.
        renderBlock(proc);
        renderBlock(proc);

        expect(Atomics.load(dropoutInts, BLOCKS_IDX)).toBe(0);

        // Once real audio has flowed, starvation does count.
        publish(FRAMES);
        renderBlock(proc);
        renderBlock(proc);

        expect(Atomics.load(dropoutInts, BLOCKS_IDX)).toBe(1);
    });

    it('counts starvation from the first quantum when the host asks it to', async () => {
        const proc = await loadProcessor();
        proc.port.onmessage?.({ data: { type: 'init', sab: ring.sab, dropoutSab, countPreRollStarvation: true } });

        // Ring never delivers anything at all. Under the pre-roll rule this is
        // the one case that reports zero — the counter is still waiting for a
        // first delivery to license it — which is exactly the outcome of an
        // export whose engine worker never got a turn. A render has no pre-roll:
        // frame 0 is content, and silence there is a hole in the file.
        renderBlock(proc);
        renderBlock(proc);
        renderBlock(proc);

        expect(Atomics.load(dropoutInts, BLOCKS_IDX)).toBe(3);
        expect(Atomics.load(dropoutInts, SILENT_FRAMES_IDX)).toBe(FRAMES * 3);
    });

    it('renders without a dropout buffer when the host supplies none', async () => {
        const proc = await loadProcessor();
        proc.port.onmessage?.({ data: { type: 'init', sab: ring.sab } });
        publish(FRAMES);

        const output = renderBlock(proc);
        const starved = renderBlock(proc);

        expect(output[0]![0]).toBeCloseTo(0.5, 5);
        expect(Array.from(starved[0]!).every((sample) => sample === 0)).toBe(true);
    });

    it('stops returning true and records zero dropouts once disposed after active playback', async () => {
        const proc = await readyProcessor();
        publish(FRAMES);
        const rendered = renderBlock(proc);
        expect(rendered[0]![0]).toBeCloseTo(0.5, 5);

        // Normal teardown: engine worker is terminated so ring stays empty, and
        // the worklet receives dispose before port closure.
        proc.port.onmessage?.({ data: { type: 'dispose' } });

        const postDisposeOut = [new Float32Array(FRAMES).fill(1), new Float32Array(FRAMES).fill(-1)];
        const firstKeepAlive = proc.process([], [postDisposeOut]);
        const secondKeepAlive = proc.process([], [postDisposeOut]);

        expect(firstKeepAlive).toBe(false);
        expect(secondKeepAlive).toBe(false);
        expect(Array.from(postDisposeOut[0]!).every((sample) => sample === 0)).toBe(true);
        expect(Array.from(postDisposeOut[1]!).every((sample) => sample === 0)).toBe(true);
        expect(Atomics.load(dropoutInts, BLOCKS_IDX)).toBe(0);
        expect(Atomics.load(dropoutInts, SILENT_FRAMES_IDX)).toBe(0);
    });
});
