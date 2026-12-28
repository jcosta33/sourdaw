const RING_CAPACITY_FRAMES = 48_000;
const WRITE_CURSOR_INDEX = 0;
const GENERATION_INDEX = 1;
const READ_CURSOR_INDEX = 2;
const FLUSH_CURSOR_INDEX = 3;
const SAMPLE_RATE_BYTE_OFFSET = 16;
const PCM_BYTE_OFFSET = 64;
/** Wrap the monotonic int32 frame counter well before 2^31 with a generation bump. */
const WRITE_CURSOR_WRAP_FRAMES = 1_000_000_000;

export type NativeMasterPcmRing = Readonly<{
    sab: SharedArrayBuffer;
    /** Copy up to the ring's free stereo frames and publish the new write cursor last. */
    write: (left: Float32Array, right: Float32Array, frames: number, sampleRate: number) => void;
    /** Bump the generation so the worklet drops all unread pre-flush samples. */
    flush: () => void;
}>;

/**
 * Allocate the single-producer (main thread), single-consumer (worklet) SAB ring
 * shared by the native master PCM pump and `native-master-feed-processor`.
 *
 * Layout matches `worklets/nativeMasterFeedProcessor.ts` byte for byte: 16-byte
 * Int32 header, 4-byte Float32 rate at byte 16, left and right planar rings from
 * byte 64. PCM samples are plain `Float32Array` writes completed BEFORE the
 * release-ordered `Atomics.store` of the write cursor, so a reader observing a
 * cursor value always observes the samples behind it.
 */
export function createNativeMasterPcmRing(): NativeMasterPcmRing {
    const sab = new SharedArrayBuffer(PCM_BYTE_OFFSET + 2 * RING_CAPACITY_FRAMES * 4);
    const header = new Int32Array(sab, 0, 4);
    const rateView = new Float32Array(sab, SAMPLE_RATE_BYTE_OFFSET, 1);
    const leftRing = new Float32Array(sab, PCM_BYTE_OFFSET, RING_CAPACITY_FRAMES);
    const rightRing = new Float32Array(sab, PCM_BYTE_OFFSET + RING_CAPACITY_FRAMES * 4, RING_CAPACITY_FRAMES);

    return {
        sab,
        write(left: Float32Array, right: Float32Array, frames: number, sampleRate: number): void {
            if (frames <= 0 || sampleRate <= 0 || !Number.isFinite(sampleRate)) {
                return;
            }
            let writeCursor = Atomics.load(header, WRITE_CURSOR_INDEX);
            if (writeCursor >= WRITE_CURSOR_WRAP_FRAMES) {
                writeCursor = 0;
                Atomics.store(header, WRITE_CURSOR_INDEX, 0);
                Atomics.store(header, FLUSH_CURSOR_INDEX, 0);
                Atomics.store(header, READ_CURSOR_INDEX, 0);
                Atomics.add(header, GENERATION_INDEX, 1);
            }
            const readCursor = Atomics.load(header, READ_CURSOR_INDEX);
            const space = RING_CAPACITY_FRAMES - (writeCursor - readCursor);
            const count = Math.min(frames, left.length, right.length, space);
            if (count <= 0) {
                return;
            }

            for (let index = 0; index < count; index++) {
                const slot = (writeCursor + index) % RING_CAPACITY_FRAMES;
                leftRing[slot] = left[index] ?? 0;
                rightRing[slot] = right[index] ?? 0;
            }
            rateView[0] = sampleRate;
            Atomics.store(header, WRITE_CURSOR_INDEX, writeCursor + count);
        },
        flush(): void {
            // Publish the flush read position and match the flow-control read
            // cursor to the write head BEFORE the generation word, so new frames
            // have full ring space immediately without waiting for a quantum.
            const writeCursor = Atomics.load(header, WRITE_CURSOR_INDEX);
            Atomics.store(header, FLUSH_CURSOR_INDEX, writeCursor);
            Atomics.store(header, READ_CURSOR_INDEX, writeCursor);
            Atomics.add(header, GENERATION_INDEX, 1);
        },
    };
}
