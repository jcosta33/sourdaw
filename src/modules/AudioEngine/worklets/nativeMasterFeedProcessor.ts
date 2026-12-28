/**
 * Zero-input display worklet for the native engine's master PCM stream (#9690).
 *
 * The main-thread pump publishes planar left/right frames into a SharedArrayBuffer
 * ring alongside an atomic write cursor, a generation counter, and the native
 * device sample rate. This processor reads that ring with linear-interpolated
 * fractional resampling into the AudioContext's own sample rate and writes every
 * sample of both output channels on every call. It never feeds a speaker: its
 * host node terminates in an inaudible analysis bus behind a gain-0 sink.
 *
 * SAB layout (mirrored by `repositories/engineTransport/createNativeMasterPcmRing.ts`
 * and deliberately duplicated here because worklets import nothing):
 * - bytes 0..15: Int32[4] control words — [0] write frame cursor, [1] generation,
 *   [2] last integer read cursor published by this processor, [3] flush start
 *   cursor (the write position at the last generation bump).
 * - bytes 16..19: Float32 native sample rate written by the pump.
 * - byte 64: Float32 planar left ring of `RING_CAPACITY` frames, then the right
 *   ring immediately after it.
 *
 * Real-time rules: `process` allocates nothing, takes no locks, performs no IPC,
 * and never blocks. TypedArray views are built only in the port `init` handler.
 */
const RING_CAPACITY = 48_000;
const WRITE_CURSOR_INDEX = 0;
const GENERATION_INDEX = 1;
const READ_CURSOR_INDEX = 2;
const FLUSH_CURSOR_INDEX = 3;
const SAMPLE_RATE_BYTE_OFFSET = 16;
const PCM_BYTE_OFFSET = 64;

type RingViews = Readonly<{
    header: Int32Array;
    rate: Float32Array;
    left: Float32Array;
    right: Float32Array;
}>;

type NativeMasterFeedMessage = { type: 'init'; sab: SharedArrayBuffer } | { type: 'shutdown' };

function sampleLinear(ring: Float32Array, pos: number, capacity: number): number {
    const base = Math.floor(pos);
    const index0 = base % capacity;
    const index1 = (index0 + 1) % capacity;
    const frac = pos - base;
    const first = ring[index0] ?? 0;
    const second = ring[index1] ?? 0;
    return first + (second - first) * frac;
}

function writeSilence(outLeft: Float32Array, outRight: Float32Array | undefined): void {
    outLeft.fill(0);
    if (outRight) {
        outRight.fill(0);
    }
}

function adjustBacklogPosition(pos: number, write: number, capacity: number): number {
    const backlog = write - pos;
    if (backlog < 0 || backlog > capacity * 0.5) {
        let start = write - Math.floor(capacity * 0.25);
        if (start < 0) {
            start = 0;
        }
        return start;
    }
    return pos;
}

function resampleStep(rateView: Float32Array): number {
    const nativeRate = rateView[0] ?? 0;
    if (nativeRate <= 0) {
        return 0;
    }
    return nativeRate / sampleRate;
}

export class NativeMasterFeedWorkletProcessor extends AudioWorkletProcessor {
    private _ring: RingViews | null = null;
    private _generation = -1;
    private _readPos = 0;
    private _active = true;

    constructor() {
        super();
        this.port.onmessage = (event: MessageEvent<NativeMasterFeedMessage>) => {
            if (event.data.type === 'shutdown') {
                this._active = false;
                this._ring = null;
                return;
            }
            const sab = event.data.sab;
            this._ring = {
                header: new Int32Array(sab, 0, 4),
                rate: new Float32Array(sab, SAMPLE_RATE_BYTE_OFFSET, 1),
                left: new Float32Array(sab, PCM_BYTE_OFFSET, RING_CAPACITY),
                right: new Float32Array(sab, PCM_BYTE_OFFSET + RING_CAPACITY * 4, RING_CAPACITY),
            };
            const header = this._ring.header;
            this._generation = Atomics.load(header, GENERATION_INDEX);
            this._readPos = Atomics.load(header, FLUSH_CURSOR_INDEX);
        };
    }

    private renderBlock(outLeft: Float32Array, outRight: Float32Array | undefined): void {
        const ring = this._ring;
        if (!ring) {
            writeSilence(outLeft, outRight);
            return;
        }

        const generation = Atomics.load(ring.header, GENERATION_INDEX);
        if (generation !== this._generation) {
            // Session flush or producer wrap: start at the write position the
            // pump recorded at the flush edge. Pre-flush frames before it are
            // never read, while frames appended after it still play in order.
            this._generation = generation;
            this._readPos = Atomics.load(ring.header, FLUSH_CURSOR_INDEX);
        }

        // Load write AFTER the generation reset block so a producer wrap between
        // the two loads can never pair a stale write with the new read cursor.
        const write = Atomics.load(ring.header, WRITE_CURSOR_INDEX);
        const capacity = ring.left.length;
        // Bounded backlog: negative backlog (wrap/cursor reset) or more than half
        // a ring behind snaps the cursor to a recent valid position.
        let pos = adjustBacklogPosition(this._readPos, write, capacity);
        const step = resampleStep(ring.rate);

        for (let index = 0; index < outLeft.length; index++) {
            // Two frames are required so both linear interpolation endpoints
            // have been published before the write cursor advertised them.
            if (step > 0 && write - pos >= 2) {
                outLeft[index] = sampleLinear(ring.left, pos, capacity);
                if (outRight) {
                    outRight[index] = sampleLinear(ring.right, pos, capacity);
                }
                pos += step;
            } else {
                outLeft[index] = 0;
                if (outRight) {
                    outRight[index] = 0;
                }
            }
        }

        this._readPos = pos;
        Atomics.store(ring.header, READ_CURSOR_INDEX, Math.floor(pos));
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        if (!this._active) {
            return false;
        }
        const output = outputs[0];
        if (!output) {
            return true;
        }
        const outLeft = output[0];
        if (!outLeft) {
            return true;
        }
        this.renderBlock(outLeft, output[1]);
        return true;
    }
}

registerProcessor('native-master-feed-processor', NativeMasterFeedWorkletProcessor);
