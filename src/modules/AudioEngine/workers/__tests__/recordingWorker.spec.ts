import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
    RECORDING_RING_CONTROL_BYTES,
    RECORDING_RING_CONTROL_INTS,
    RECORDING_RING_SEQUENCE_INDEX,
} from '#/infra/audioWorklet/recordingRingLayout';

import { acquireRingChunk } from '../../models/RecordingRingChunk';
import {
    beginRecordingRingWrite,
    clearRecordingSampleZeroContextFrame,
    completeRecordingRingWrite,
    publishInvalidRecordingInput,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../../models/RecordingRingProtocol';
import { MAX_MONO_FLOAT32_RIFF_SAMPLES, WAV_HEADER_BYTES } from '../../models/RecordingWavLimits';

/**
 * Tests for the recording OPFS worker.
 *
 * Two concerns are covered through the worker's public surface:
 *   1. WAV header reservation — the 58-byte header must NOT clobber the first
 *      samples of audio (prior-audit #6). PCM begins at byte 58; the header is
 *      patched in place on stop.
 *   2. The exported pure helpers (`buildWavHeader`, `acquireRingChunk`) that the
 *      drain/stop paths are built from.
 *
 * The worker is an entry-point module: on import it wires `self.onmessage`.
 * jsdom provides `self`; we drive the real protocol and supply an in-memory
 * OPFS fake so `drain` + `stopWorker` run against real file semantics.
 */

// ── In-memory OPFS fake ──────────────────────────────────────────────────────
// A FileSystemWritableFileStream writes sequentially from position 0 unless a
// `{ type: 'write', position }` command seeks. `keepExistingData: true` preserves
// the prior contents; the default truncates. This mirrors the spec closely
// enough to prove the byte layout the fix depends on.
type WritableInput = ArrayBuffer | ArrayBufferView | { type: 'write'; position: number; data: ArrayBuffer };

let beforeWrite: ((input: WritableInput) => Promise<void>) | null = null;
let beforeClose: (() => Promise<void>) | null = null;
let beforeFilenameKeyedWrite: ((name: string, input: WritableInput) => Promise<void>) | null = null;

class FakeWritable {
    private pos = 0;
    constructor(private readonly store: { bytes: Uint8Array }) {}

    private ensure(size: number): void {
        if (size > this.store.bytes.length) {
            const grown = new Uint8Array(size);
            grown.set(this.store.bytes);
            this.store.bytes = grown;
        }
    }

    async write(input: WritableInput): Promise<void> {
        await beforeWrite?.(input);
        let data: Uint8Array;
        if (input instanceof ArrayBuffer) {
            data = new Uint8Array(input);
        } else if (ArrayBuffer.isView(input)) {
            data = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        } else {
            this.pos = input.position;
            data = new Uint8Array(input.data);
        }
        this.ensure(this.pos + data.length);
        this.store.bytes.set(data, this.pos);
        this.pos += data.length;
    }

    close(): Promise<void> {
        return beforeClose?.() ?? Promise.resolve();
    }
}

class FakeFileHandle {
    store = { bytes: new Uint8Array(0) };
    createWritable(opts?: { keepExistingData?: boolean }): Promise<FakeWritable> {
        if (!opts?.keepExistingData) {
            this.store.bytes = new Uint8Array(0);
        }
        return Promise.resolve(new FakeWritable(this.store));
    }
    getFile(): Promise<never> {
        return Promise.reject(new Error('The recording worker must not read the finalized backing'));
    }
}

class FakeDirectory {
    handle = new FakeFileHandle();
    removedEntries: string[] = [];
    getFileHandle(): Promise<FakeFileHandle> {
        return Promise.resolve(this.handle);
    }
    removeEntry(name: string): Promise<void> {
        this.removedEntries.push(name);
        return Promise.resolve();
    }
}

let fakeDir: FakeDirectory;

// ── Worker driver ────────────────────────────────────────────────────────────
type WorkerModule = typeof import('../recordingWorker');
let mod: WorkerModule;
let messages: Array<Record<string, unknown>>;

async function loadWorker(maxWavSamples?: number): Promise<void> {
    vi.doUnmock('../../models/RecordingWavLimits');
    if (maxWavSamples !== undefined) {
        vi.doMock('../../models/RecordingWavLimits', () => ({
            MAX_MONO_FLOAT32_RIFF_SAMPLES: maxWavSamples,
            WAV_HEADER_BYTES,
        }));
    }
    vi.resetModules();
    messages = [];
    fakeDir = new FakeDirectory();
    beforeWrite = null;
    beforeClose = null;
    // jsdom provides `navigator`; attach an OPFS-shaped `storage` for the worker.
    (navigator as unknown as { storage: unknown }).storage = {
        getDirectory: () => Promise.resolve(fakeDir),
    };
    const onmessageHolder: { fn: ((e: MessageEvent) => void) | null } = { fn: null };
    Object.defineProperty(globalThis, 'self', {
        configurable: true,
        value: {
            set onmessage(fn: ((e: MessageEvent) => void) | null) {
                onmessageHolder.fn = fn;
            },
            get onmessage() {
                return onmessageHolder.fn;
            },
            postMessage: (data: Record<string, unknown>) => messages.push(data),
        },
    });
    mod = await import('../recordingWorker');
    // Surface the handler the module installed on `self`.
    sendToWorker = (data: unknown) => onmessageHolder.fn?.({ data } as MessageEvent);
}

let sendToWorker: (data: unknown) => void;

function makeRing(capacity: number): { sab: SharedArrayBuffer; control: Int32Array; ring: Float32Array } {
    const sab = new SharedArrayBuffer(RECORDING_RING_CONTROL_BYTES + capacity * Float32Array.BYTES_PER_ELEMENT);
    const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
    const ring = new Float32Array(sab, RECORDING_RING_CONTROL_BYTES);
    return { sab, control, ring };
}

function publishCount(control: Int32Array, sampleCount: number, sampleZeroContextFrame = 17): void {
    if (sampleCount === 0) {
        clearRecordingSampleZeroContextFrame(control);
    } else {
        storeRecordingSampleZeroContextFrame(control, sampleZeroContextFrame);
    }
    storeRecordingSampleCount(control, sampleCount);
}

async function loadActualProducer(): Promise<typeof import('../../worklets/recordingProcessor').writeRingRelease> {
    vi.stubGlobal('AudioWorkletProcessor', class {});
    vi.stubGlobal('registerProcessor', vi.fn());
    const { writeRingRelease } = await import('../../worklets/recordingProcessor');
    return writeRingRelease;
}

type AcquireResult = ReturnType<typeof acquireRingChunk>;
type OkAcquireResult = Extract<AcquireResult, { status: 'ok' }>;

/** Narrow an acquire result to its `ok` variant, failing the test otherwise. */
function expectOkRead(result: AcquireResult): OkAcquireResult {
    if (result.status !== 'ok') {
        throw new Error(`expected an ok ring read, got '${result.status}'`);
    }
    return result;
}

/** Reinterpret a chunk's bytes as the Float32 samples that were copied. */
function chunkSamples(chunk: Uint8Array<ArrayBuffer>): number[] {
    const floats = new Float32Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 4);
    return Array.from(floats);
}

/** Copy PCM bytes into a fresh aligned buffer so unaligned WAV offsets (58) read safely. */
function readFloatPcm(bytes: Uint8Array, offset: number, length?: number): Float32Array {
    const end = length === undefined ? bytes.byteLength : offset + length * Float32Array.BYTES_PER_ELEMENT;
    return new Float32Array(bytes.slice(offset, end).buffer);
}

/** Wait for `postMessage` to emit a message of the given type. */
async function waitFor(type: string, timeoutMs = 1000): Promise<Record<string, unknown>> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const found = messages.find((m) => m.type === type);
        if (found) {
            return found;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for '${type}' message; saw: ${messages.map((m) => m.type).join(', ')}`);
}

type IsolatedWorker = {
    handler: ((event: { data: unknown }) => void) | null;
    messages: Array<Record<string, unknown>>;
    waiters: Array<{ type: string; resolve: (message: Record<string, unknown>) => void }>;
    self: {
        onmessage: ((event: { data: unknown }) => void) | null;
        postMessage: (message: Record<string, unknown>) => void;
    };
};

class FilenameKeyedWritable {
    private position = 0;
    private staged: Uint8Array;

    constructor(
        private readonly directory: FilenameKeyedDirectory,
        private readonly name: string,
        existing: Uint8Array | null
    ) {
        this.staged = existing?.slice() ?? new Uint8Array(0);
    }

    async write(input: WritableInput): Promise<void> {
        await beforeFilenameKeyedWrite?.(this.name, input);
        let bytes: Uint8Array;
        if (input instanceof ArrayBuffer) {
            bytes = new Uint8Array(input);
        } else if (ArrayBuffer.isView(input)) {
            bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        } else {
            this.position = input.position;
            bytes = new Uint8Array(input.data);
        }
        const end = this.position + bytes.byteLength;
        if (end > this.staged.byteLength) {
            const expanded = new Uint8Array(end);
            expanded.set(this.staged);
            this.staged = expanded;
        }
        this.staged.set(bytes, this.position);
        this.position = end;
    }

    async close(): Promise<void> {
        this.directory.entries.set(this.name, this.staged.slice());
    }
}

class FilenameKeyedFileHandle {
    constructor(
        private readonly directory: FilenameKeyedDirectory,
        private readonly name: string
    ) {}

    createWritable(options?: { keepExistingData?: boolean }): Promise<FilenameKeyedWritable> {
        const existing = options?.keepExistingData ? (this.directory.entries.get(this.name) ?? null) : null;
        return Promise.resolve(new FilenameKeyedWritable(this.directory, this.name, existing));
    }

    getFile(): Promise<never> {
        return Promise.reject(new Error('The recording worker must not read the finalized backing'));
    }
}

class FilenameKeyedDirectory {
    entries = new Map<string, Uint8Array>();
    names: string[] = [];
    removedEntries: string[] = [];

    getFileHandle(name: string): Promise<FilenameKeyedFileHandle> {
        this.names.push(name);
        if (!this.entries.has(name)) {
            this.entries.set(name, new Uint8Array(0));
        }
        return Promise.resolve(new FilenameKeyedFileHandle(this, name));
    }

    removeEntry(name: string): Promise<void> {
        this.removedEntries.push(name);
        this.entries.delete(name);
        return Promise.resolve();
    }
}

function activateIsolatedWorker(worker: IsolatedWorker): void {
    Object.defineProperty(globalThis, 'self', { configurable: true, value: worker.self });
}

async function loadIsolatedWorker(directory: FilenameKeyedDirectory): Promise<IsolatedWorker> {
    vi.doUnmock('../../models/RecordingWavLimits');
    vi.resetModules();
    const worker: IsolatedWorker = {
        handler: null,
        messages: [],
        waiters: [],
        self: {
            get onmessage(): ((event: { data: unknown }) => void) | null {
                return worker.handler;
            },
            set onmessage(handler: ((event: { data: unknown }) => void) | null) {
                worker.handler = handler;
            },
            postMessage(message: Record<string, unknown>): void {
                worker.messages.push(message);
                const index = worker.waiters.findIndex((waiter) => waiter.type === message.type);
                if (index >= 0) {
                    const [waiter] = worker.waiters.splice(index, 1);
                    waiter?.resolve(message);
                }
            },
        },
    };
    (navigator as unknown as { storage: unknown }).storage = {
        getDirectory: () => Promise.resolve(directory),
    };
    activateIsolatedWorker(worker);
    await import('../recordingWorker');
    return worker;
}

function sendToIsolatedWorker(worker: IsolatedWorker, data: unknown): void {
    activateIsolatedWorker(worker);
    worker.handler?.({ data });
}

function waitForIsolatedWorker(worker: IsolatedWorker, type: string): Promise<Record<string, unknown>> {
    const existing = worker.messages.find((message) => message.type === type);
    if (existing) {
        return Promise.resolve(existing);
    }
    return new Promise((resolve) => {
        worker.waiters.push({ type, resolve });
    });
}

describe('recordingWorker temp-file isolation', () => {
    it('finalizes independently loaded workers into distinct retained files', async () => {
        const directory = new FilenameKeyedDirectory();
        let releaseAHeaderPatch: (() => void) | undefined;
        let releaseBHeaderPatch: (() => void) | undefined;
        let markAHeaderPatchStarted: (() => void) | undefined;
        let markBHeaderPatchStarted: (() => void) | undefined;
        const aHeaderPatchStarted = new Promise<void>((resolve) => {
            markAHeaderPatchStarted = resolve;
        });
        const bHeaderPatchStarted = new Promise<void>((resolve) => {
            markBHeaderPatchStarted = resolve;
        });
        const aHeaderPatchGate = new Promise<void>((resolve) => {
            releaseAHeaderPatch = resolve;
        });
        const bHeaderPatchGate = new Promise<void>((resolve) => {
            releaseBHeaderPatch = resolve;
        });
        let headerPatchNumber = 0;
        beforeFilenameKeyedWrite = (_name, input) => {
            if (!(typeof input === 'object' && !(input instanceof ArrayBuffer) && !ArrayBuffer.isView(input))) {
                return Promise.resolve();
            }
            headerPatchNumber += 1;
            if (headerPatchNumber === 1) {
                markAHeaderPatchStarted?.();
                return aHeaderPatchGate;
            }
            markBHeaderPatchStarted?.();
            return bHeaderPatchGate;
        };
        async function waitForHeaderPatch(promise: Promise<void>, label: string): Promise<void> {
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    promise,
                    new Promise<never>((_resolve, reject) => {
                        timeout = setTimeout(() => {
                            reject(
                                new Error(
                                    `${label} header patch did not start; observed ${String(headerPatchNumber)} patches for ${directory.names.join(', ')}`
                                )
                            );
                        }, 250);
                    }),
                ]);
            } finally {
                if (timeout !== undefined) {
                    clearTimeout(timeout);
                }
            }
        }
        try {
            const a = await loadIsolatedWorker(directory);
            const b = await loadIsolatedWorker(directory);
            const aRing = makeRing(16);
            const bRing = makeRing(16);
            aRing.ring.set([0.125, -0.25]);
            bRing.ring.set([0.75, -1]);
            publishCount(aRing.control, 2, 101);
            publishCount(bRing.control, 2, 202);

            sendToIsolatedWorker(a, {
                type: 'init',
                sab: aRing.sab,
                sampleRate: 48000,
                tempFile: 'rec-tmp-worker-a.pcm',
            });
            await waitForIsolatedWorker(a, 'ready');
            sendToIsolatedWorker(b, {
                type: 'init',
                sab: bRing.sab,
                sampleRate: 48000,
                tempFile: 'rec-tmp-worker-b.pcm',
            });
            await waitForIsolatedWorker(b, 'ready');

            sendToIsolatedWorker(a, { type: 'stop', expectedFinalSampleCount: 2 });
            await waitForHeaderPatch(aHeaderPatchStarted, 'A');
            sendToIsolatedWorker(b, { type: 'stop', expectedFinalSampleCount: 2 });
            await waitForHeaderPatch(bHeaderPatchStarted, 'B');

            expect(directory.names).toEqual(['rec-tmp-worker-a.pcm', 'rec-tmp-worker-b.pcm']);
            expect(directory.entries.has('rec-tmp-worker-a.pcm')).toBe(true);
            expect(directory.entries.has('rec-tmp-worker-b.pcm')).toBe(true);

            // Neither stream has closed. Releasing A publishes only its own
            // completed file while B still holds its uncommitted write.
            activateIsolatedWorker(a);
            releaseAHeaderPatch?.();
            const aFinalized = await waitForIsolatedWorker(a, 'finalized');
            const aBytes = directory.entries.get('rec-tmp-worker-a.pcm')!;
            expect(Array.from(readFloatPcm(aBytes, WAV_HEADER_BYTES))).toEqual([0.125, -0.25]);
            expect(aFinalized).toEqual({
                type: 'finalized',
                channelCount: 1,
                frameCount: 2,
                sampleZeroContextFrame: 101,
                sampleRate: 48000,
            });
            expect(directory.entries.get('rec-tmp-worker-b.pcm')?.byteLength).toBe(0);

            activateIsolatedWorker(b);
            releaseBHeaderPatch?.();
            const bFinalized = await waitForIsolatedWorker(b, 'finalized');
            const bBytes = directory.entries.get('rec-tmp-worker-b.pcm')!;
            expect(Array.from(readFloatPcm(bBytes, WAV_HEADER_BYTES))).toEqual([0.75, -1]);
            expect(bFinalized).toEqual({
                type: 'finalized',
                channelCount: 1,
                frameCount: 2,
                sampleZeroContextFrame: 202,
                sampleRate: 48000,
            });
            expect(directory.removedEntries).toEqual([]);
            expect(directory.entries.size).toBe(2);
        } finally {
            beforeFilenameKeyedWrite = null;
        }
    });
});

describe('buildWavHeader', () => {
    beforeEach(async () => {
        await loadWorker();
    });

    it('lays out a valid 58-byte mono float WAV header with a fact chunk', () => {
        const header = mod.buildWavHeader(100, 48000);
        expect(WAV_HEADER_BYTES).toBe(58);
        expect(header.byteLength).toBe(WAV_HEADER_BYTES);
        const view = new DataView(header);
        expect(view.getUint32(0, false)).toBe(0x52494646); // RIFF
        expect(view.getUint32(4, true)).toBe(50 + 100 * 4); // chunk size
        expect(view.getUint32(8, false)).toBe(0x57415645); // WAVE
        expect(view.getUint32(12, false)).toBe(0x666d7420); // "fmt "
        expect(view.getUint32(16, true)).toBe(18); // extended float fmt size
        expect(view.getUint16(20, true)).toBe(3); // IEEE float
        expect(view.getUint16(22, true)).toBe(1); // mono
        expect(view.getUint32(24, true)).toBe(48000); // sample rate
        expect(view.getUint32(28, true)).toBe(48000 * 4); // byte rate
        expect(view.getUint16(32, true)).toBe(4); // block align
        expect(view.getUint16(34, true)).toBe(32); // bits per sample
        expect(view.getUint16(36, true)).toBe(0); // cbSize
        expect(view.getUint32(38, false)).toBe(0x66616374); // "fact"
        expect(view.getUint32(42, true)).toBe(4); // fact chunk size
        expect(view.getUint32(46, true)).toBe(100); // dwSampleLength (frames per channel)
        expect(view.getUint32(50, false)).toBe(0x64617461); // "data"
        expect(view.getUint32(54, true)).toBe(100 * 4); // data size
    });

    it('writes stereo IEEE-float format with per-channel frame count in fact', () => {
        const view = new DataView(mod.buildWavHeader(514, 48000, 2));
        expect(view.getUint32(4, true)).toBe(50 + 2056);
        expect(view.getUint32(16, true)).toBe(18);
        expect(view.getUint16(22, true)).toBe(2);
        expect(view.getUint32(28, true)).toBe(384000);
        expect(view.getUint16(32, true)).toBe(8);
        expect(view.getUint16(36, true)).toBe(0);
        expect(view.getUint32(38, false)).toBe(0x66616374); // "fact"
        expect(view.getUint32(42, true)).toBe(4);
        expect(view.getUint32(46, true)).toBe(257); // frames per channel, not 514 interleaved samples
        expect(view.getUint32(50, false)).toBe(0x64617461); // "data"
        expect(view.getUint32(54, true)).toBe(2056);
        expect(() => mod.buildWavHeader(513, 48000, 2)).toThrow(RangeError);
    });

    it('accepts the largest representable mono float32 RIFF and rejects the next sample', () => {
        expect(MAX_MONO_FLOAT32_RIFF_SAMPLES).toBe(1_073_741_811);
        const header = mod.buildWavHeader(MAX_MONO_FLOAT32_RIFF_SAMPLES, 48000);
        const view = new DataView(header);
        expect(view.getUint32(4, true)).toBe(0xffff_fffe);
        expect(view.getUint32(46, true)).toBe(MAX_MONO_FLOAT32_RIFF_SAMPLES);
        expect(view.getUint32(54, true)).toBe(0xffff_ffcc);
        expect(() => mod.buildWavHeader(MAX_MONO_FLOAT32_RIFF_SAMPLES + 1, 48000)).toThrow(RangeError);
        expect(mod.canAppendWavSamples(MAX_MONO_FLOAT32_RIFF_SAMPLES - 1, 1)).toBe(true);
        expect(mod.canAppendWavSamples(MAX_MONO_FLOAT32_RIFF_SAMPLES, 1)).toBe(false);
        expect(() => mod.buildWavHeader(1, 0)).toThrow(RangeError);
        expect(() => mod.buildWavHeader(1, Number.NaN)).toThrow(RangeError);
    });
});

describe('acquireRingChunk', () => {
    it('keeps an independent live read bounded while preserving the ordered cursor', () => {
        const ring = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const control = new Int32Array(RECORDING_RING_CONTROL_INTS);
        publishCount(control, 8, 900);
        const first = expectOkRead(acquireRingChunk(ring, control, 0, 4));
        expect(chunkSamples(first.chunk)).toEqual([1, 2, 3, 4]);
        expect(first.nextReadHead).toBe(4);
        expect(first.sampleZeroContextFrame).toBe(900);
        const second = expectOkRead(acquireRingChunk(ring, control, first.nextReadHead, 4));
        expect(chunkSamples(second.chunk)).toEqual([5, 6, 7, 8]);
        expect(second.nextReadHead).toBe(8);
    });

    it('reads published samples after an acquire load of the head, handling wrap-around', () => {
        const { control, ring } = makeRing(4);
        // Producer published 6 samples into a 4-slot ring: samples 4 and 5
        // wrapped into slots 0 and 1.
        ring[0] = 4;
        ring[1] = 5;
        ring[2] = 2;
        ring[3] = 3;
        publishCount(control, 6);

        // The reader already drained 0–3; the remaining interval 4–5 starts
        // inside surviving history and reads the wrapped slots 0–1.
        const { chunk, nextReadHead, sampleZeroContextFrame } = expectOkRead(acquireRingChunk(ring, control, 4));
        expect(nextReadHead).toBe(6);
        expect(sampleZeroContextFrame).toBe(17);
        // The chunk is a byte view over a fresh ArrayBuffer; reinterpret as floats.
        expect(chunkSamples(chunk)).toEqual([4, 5]);
    });

    it('returns the drained bytes over a non-shared ArrayBuffer, decoupled from the ring SAB', () => {
        const { sab, control, ring } = makeRing(4);
        ring[0] = 1;
        ring[1] = 2;
        publishCount(control, 2);

        const { chunk } = expectOkRead(acquireRingChunk(ring, control, 0));
        // FileSystemWritableFileStream rejects SharedArrayBuffer-backed views; the
        // chunk's backing buffer must be a plain, owned ArrayBuffer.
        expect(chunk.buffer).toBeInstanceOf(ArrayBuffer);
        expect(chunk.buffer).not.toBe(sab);
    });

    it('returns an empty chunk when nothing new is published', () => {
        const { control, ring } = makeRing(4);
        publishCount(control, 3);
        const { chunk, nextReadHead, sampleZeroContextFrame } = expectOkRead(acquireRingChunk(ring, control, 3));
        expect(chunk.length).toBe(0);
        expect(nextReadHead).toBe(3);
        expect(sampleZeroContextFrame).toBe(17);
    });

    it('reports overrun at capacity plus one instead of duplicated samples when the producer lapped the reader', () => {
        const { control, ring } = makeRing(4);
        // Writes 0..4 into a 4-slot ring: sample 0 was overwritten by 4. A
        // reader still at 0 asks for five samples out of four slots — the
        // requested interval no longer exists in the ring.
        ring[0] = 4;
        ring[1] = 1;
        ring[2] = 2;
        ring[3] = 3;
        publishCount(control, 5);

        const result = acquireRingChunk(ring, control, 0);
        expect(result.status).toBe('overrun');
        if (result.status !== 'overrun') {
            throw new Error('expected the overrun variant');
        }
        expect(result.currentWrite).toBe(5);
        // The original implementation would have returned newer PCM as the
        // original interval. A failed read carries no chunk at all.
        expect('chunk' in result).toBe(false);
    });

    it('flags overrun at production capacity when the interval exceeds 524288 samples', () => {
        const capacity = 524288;
        const { control, ring } = makeRing(capacity);
        for (let sample = 0; sample < capacity + 128; sample++) {
            ring[sample % capacity] = sample;
        }
        publishCount(control, capacity + 128);

        const result = acquireRingChunk(ring, control, 0);
        // The defect returned all 524416 "samples" modulo capacity — 524288 of
        // them duplicated newer PCM, with the first sample reading `capacity`.
        expect(result.status).toBe('overrun');
    });

    it('succeeds when the read starts exactly at the oldest surviving sample', () => {
        const { control, ring } = makeRing(4);
        ring[0] = 4;
        ring[1] = 5;
        ring[2] = 2;
        ring[3] = 3;
        publishCount(control, 6);

        // writeHead - capacity = 2: the oldest surviving sample. Exactly at the
        // boundary is NOT an overrun — the full surviving history is readable.
        const { chunk, nextReadHead } = expectOkRead(acquireRingChunk(ring, control, 2));
        expect(nextReadHead).toBe(6);
        expect(chunkSamples(chunk)).toEqual([2, 3, 4, 5]);
    });

    it('preserves exact PCM at capacity minus one and across signed and unsigned count boundaries', () => {
        const { control, ring } = makeRing(8);
        const signedRead = 2_147_483_646;
        const signedSamples = [1, 2, 3, 4, 5, 6, 7];
        for (let index = 0; index < signedSamples.length; index++) {
            ring[(signedRead + index) % ring.length] = signedSamples[index]!;
        }
        publishCount(control, signedRead + signedSamples.length);
        const signed = expectOkRead(acquireRingChunk(ring, control, signedRead));
        expect(chunkSamples(signed.chunk)).toEqual(signedSamples);

        const unsignedRead = 0x1_0000_0000 - 2;
        const unsignedSamples = [-1, -2, -3, -4];
        for (let index = 0; index < unsignedSamples.length; index++) {
            ring[(unsignedRead + index) % ring.length] = unsignedSamples[index]!;
        }
        publishCount(control, unsignedRead + unsignedSamples.length);
        const unsigned = expectOkRead(acquireRingChunk(ring, control, unsignedRead));
        expect(unsigned.nextReadHead).toBe(0x1_0000_0000 + 2);
        expect(chunkSamples(unsigned.chunk)).toEqual(unsignedSamples);
    });

    it('keeps two real 128-frame producer blocks ordered across the unsigned counter rollover', async () => {
        const writeRingRelease = await loadActualProducer();
        const { control, ring } = makeRing(512);
        const firstHead = 0x1_0000_0000 - 128;
        const firstBlock = new Float32Array(128).map((_, index) => index + 0.25);
        const secondBlock = new Float32Array(128).map((_, index) => -index - 0.5);
        publishCount(control, firstHead);

        const afterFirst = writeRingRelease(ring, control, firstHead, firstBlock, 145);
        const afterSecond = writeRingRelease(ring, control, afterFirst, secondBlock, 273);

        const copied = expectOkRead(acquireRingChunk(ring, control, firstHead));
        expect(copied.nextReadHead).toBe(afterSecond);
        expect(chunkSamples(copied.chunk)).toEqual([...firstBlock, ...secondBlock]);
    });

    it('keeps the actual producer and consumer coherent across the signed Int32 count boundary', async () => {
        const writeRingRelease = await loadActualProducer();
        const { control, ring } = makeRing(8);
        // 2^31 - 3: the next publication pushes the count's low word past the
        // Int32 range, the exact boundary where a signed counter read made the
        // consumer report empty success while the producer's head went negative.
        const boundaryHead = 2_147_483_645;
        publishCount(control, boundaryHead);

        const afterFirst = writeRingRelease(
            ring,
            control,
            boundaryHead,
            Float32Array.from([0.125, -0.25, 0.5, -1]),
            boundaryHead
        );
        expect(afterFirst).toBe(2_147_483_649);
        const first = expectOkRead(acquireRingChunk(ring, control, boundaryHead));
        expect(first.nextReadHead).toBe(afterFirst);
        expect(chunkSamples(first.chunk)).toEqual([0.125, -0.25, 0.5, -1]);

        // Repeated post-wrap production and acquisition keeps serving exact PCM.
        const afterSecond = writeRingRelease(ring, control, afterFirst, Float32Array.from([0.75, -0.875]), afterFirst);
        const second = expectOkRead(acquireRingChunk(ring, control, afterFirst));
        expect(second.nextReadHead).toBe(afterSecond);
        expect(chunkSamples(second.chunk)).toEqual([0.75, -0.875]);
    });

    it('keeps a real 128-frame worklet block that straddles the signed boundary intact', async () => {
        const writeRingRelease = await loadActualProducer();
        const { control, ring } = makeRing(512);
        const head = 2_147_483_648 - 100;
        publishCount(control, head);
        const block = Float32Array.from(
            { length: 128 },
            (_, index) => ((index % 2 === 0 ? 1 : -1) * (index + 1)) / 128
        );

        const after = writeRingRelease(ring, control, head, block, head);
        expect(after).toBe(head + block.length);

        const copied = expectOkRead(acquireRingChunk(ring, control, head));
        expect(copied.nextReadHead).toBe(after);
        expect(chunkSamples(copied.chunk)).toEqual(Array.from(block));
    });

    it('reports overrun after one or more complete unsigned low-word turns', () => {
        const { control, ring } = makeRing(8);
        publishCount(control, 2 * 0x1_0000_0000 + 3);

        const result = acquireRingChunk(ring, control, 3);

        expect(result).toEqual({ status: 'overrun', currentWrite: 2 * 0x1_0000_0000 + 3 });
    });

    it('returns retry while a producer is writing and rejects the completed overtake', () => {
        const { control, ring } = makeRing(8);
        for (let index = 0; index < ring.length; index++) {
            ring[index] = index;
        }
        publishCount(control, 8);
        let injected = false;
        const observedRing = new Proxy(ring, {
            get(target, property): unknown {
                const value = Reflect.get(target, property, target);
                if (!injected && typeof property === 'string' && /^\d+$/.test(property)) {
                    injected = true;
                    beginRecordingRingWrite(control);
                    for (let index = 0; index < 9; index++) {
                        ring[(8 + index) % ring.length] = 100 + index;
                    }
                }
                return value;
            },
        });

        const duringWrite = acquireRingChunk(observedRing, control, 4);
        expect(duringWrite).toEqual({ status: 'retry' });
        expect('chunk' in duringWrite).toBe(false);

        storeRecordingSampleCount(control, 17);
        completeRecordingRingWrite(control);
        expect(acquireRingChunk(ring, control, 4)).toEqual({ status: 'overrun', currentWrite: 17 });
    });

    it('compares the cumulative count when the stable sequence value is unchanged', () => {
        const { control, ring } = makeRing(8);
        for (let index = 0; index < ring.length; index++) {
            ring[index] = index;
        }
        publishCount(control, 8);
        let injected = false;
        const observedRing = new Proxy(ring, {
            get(target, property): unknown {
                const value = Reflect.get(target, property, target);
                if (!injected && typeof property === 'string' && /^\d+$/.test(property)) {
                    injected = true;
                    storeRecordingSampleCount(control, 9);
                }
                return value;
            },
        });

        expect(acquireRingChunk(observedRing, control, 4)).toEqual({ status: 'retry' });
        expect(Atomics.load(control, RECORDING_RING_SEQUENCE_INDEX)).toBe(0);
    });

    it('rejects receipt metadata changed during the PCM copy under an unchanged sequence', () => {
        const { control, ring } = makeRing(8);
        ring.set([1, 2, 3, 4]);
        publishCount(control, 4, 99);
        let injected = false;
        const observedRing = new Proxy(ring, {
            get(target, property): unknown {
                const value = Reflect.get(target, property, target);
                if (!injected && typeof property === 'string' && /^\d+$/.test(property)) {
                    injected = true;
                    storeRecordingSampleZeroContextFrame(control, 100);
                }
                return value;
            },
        });

        expect(acquireRingChunk(observedRing, control, 0)).toEqual({ status: 'retry' });
    });

    it('rejects invalid reader and publication counts as protocol errors', () => {
        const { control, ring } = makeRing(8);
        Atomics.store(control, 2, 0x20_0000);

        expect(acquireRingChunk(ring, control, 0)).toEqual({ status: 'protocol-error' });
        expect(acquireRingChunk(ring, control, -1)).toEqual({ status: 'protocol-error' });
    });

    it('rejects nonempty publication without a sample-zero receipt', () => {
        const { control, ring } = makeRing(8);
        storeRecordingSampleCount(control, 1);

        expect(acquireRingChunk(ring, control, 0)).toEqual({ status: 'protocol-error' });
    });
});

describe('recordingWorker ring overrun drop policy', () => {
    beforeEach(async () => {
        await loadWorker();
    });

    /** Four-slot SAB lapped by the producer: writes 0..5, reader never drained. */
    function lappedRingSab(): SharedArrayBuffer {
        const { sab, control, ring } = makeRing(4);
        ring[0] = 4;
        ring[1] = 5;
        ring[2] = 2;
        ring[3] = 3;
        publishCount(control, 6);
        return sab;
    }

    it('reports denied storage acquisition without ready or finalized output', async () => {
        (navigator as unknown as { storage: unknown }).storage = {
            getDirectory: () => Promise.reject(new DOMException('denied', 'SecurityError')),
        };
        const { sab } = makeRing(4);
        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-denied.pcm' });

        const error = await waitFor('error');
        expect(String(error.message)).toMatch(/denied/i);
        expect(messages.some((message) => message.type === 'ready' || message.type === 'finalized')).toBe(false);
    });

    it('abandons the take when a poll drain discovers the overrun', async () => {
        sendToWorker({ type: 'init', sab: lappedRingSab(), sampleRate: 48000, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');

        sendToWorker({ type: 'start' });
        const error = await waitFor('error');
        expect(String(error.message)).toMatch(/overrun/i);
        // The main thread owns the abandoned take's temp file — it minted the
        // name in `init` — so this worker never attempts the removal itself.
        expect(fakeDir.removedEntries).toEqual([]);

        // The corrupted interval is never written to the OPFS history and no
        // 'finalized' is ever produced for the take.
        expect(messages.some((m) => m.type === 'finalized')).toBe(false);
        expect(fakeDir.handle.store.bytes.length).toBeLessThanOrEqual(WAV_HEADER_BYTES);
    });

    it('abandons the take when the final drain at stop discovers the overrun', async () => {
        sendToWorker({ type: 'init', sab: lappedRingSab(), sampleRate: 48000, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');

        sendToWorker({ type: 'stop', expectedFinalSampleCount: 6 });
        await waitFor('error');
        expect(messages.some((m) => m.type === 'finalized')).toBe(false);
    });

    it('reports finalized capture without reading or removing its backing', async () => {
        const { sab, control, ring } = makeRing(64);
        ring.set([0.125, -0.25]);
        publishCount(control, 2);
        const openSnapshot = vi.spyOn(fakeDir.handle, 'getFile');
        const openWritable = vi.spyOn(fakeDir.handle, 'createWritable');

        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'stop', expectedFinalSampleCount: 2 });
        await vi.waitFor(() => expect(messages.some((m) => m.type !== 'ready')).toBe(true));

        expect(openSnapshot).not.toHaveBeenCalled();
        expect(openWritable.mock.calls).toEqual([[]]);
        expect(fakeDir.removedEntries).toEqual([]);
        expect(messages.slice(1)).toEqual([
            { type: 'finalized', channelCount: 1, frameCount: 2, sampleZeroContextFrame: 17, sampleRate: 48000 },
        ]);
    });

    it('finalizes one stereo frame for each pair while retaining the original writer', async () => {
        const { sab, control, ring } = makeRing(64);
        ring.set([0.25, -0.5, 0.125, -0.75]);
        publishCount(control, 4, 64);
        sendToWorker({ type: 'init', sab, channelCount: 2, sampleRate: 48000, tempFile: 'rec-tmp-stereo.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'stop', expectedFinalSampleCount: 4 });

        expect(await waitFor('finalized')).toEqual({
            type: 'finalized',
            channelCount: 2,
            frameCount: 2,
            sampleZeroContextFrame: 64,
            sampleRate: 48000,
        });
        const { bytes } = fakeDir.handle.store;
        const wav = new DataView(bytes.buffer, bytes.byteOffset, WAV_HEADER_BYTES);
        expect(wav.getUint16(22, true)).toBe(2);
        expect(wav.getUint16(32, true)).toBe(8);
        expect(wav.getUint32(38, false)).toBe(0x66616374); // "fact"
        expect(wav.getUint32(46, true)).toBe(2); // 2 stereo frames
        expect(wav.getUint32(50, false)).toBe(0x64617461); // "data"
        expect(wav.getUint32(54, true)).toBe(16);
        expect(Array.from(readFloatPcm(bytes, WAV_HEADER_BYTES))).toEqual([0.25, -0.5, 0.125, -0.75]);
    });

    it('rejects a partial stereo publication before finalizing a backing', async () => {
        const { sab, control, ring } = makeRing(64);
        ring.set([0.25, -0.5, 0.125]);
        publishCount(control, 3, 64);
        sendToWorker({ type: 'init', sab, channelCount: 2, sampleRate: 48000, tempFile: 'rec-tmp-truncated.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'stop', expectedFinalSampleCount: 3 });

        expect(await waitFor('error')).toMatchObject({ message: expect.stringMatching(/incomplete PCM frame/i) });
        expect(messages.some(({ type }) => type === 'finalized')).toBe(false);
    });

    it.each(['header write', 'close'] as const)('reports a failed %s without a finalized receipt', async (failure) => {
        const { sab, control, ring } = makeRing(64);
        ring.set([0.125, -0.25]);
        publishCount(control, 2);
        if (failure === 'header write') {
            beforeWrite = async (input) => {
                if ('position' in input) {
                    throw new Error('header write failed');
                }
            };
        } else {
            beforeClose = async () => {
                throw new Error('close failed');
            };
        }
        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'stop', expectedFinalSampleCount: 2 });
        expect(await waitFor('error')).toEqual({
            type: 'error',
            message: `Recording storage finalization failed: ${failure} failed`,
        });
        expect(messages.map((message) => message.type)).toEqual(['ready', 'error']);
        expect(fakeDir.removedEntries).toEqual([]);
    });

    it('waits for a pending PCM write before one final drain and finalizes only once', async () => {
        const { sab, control, ring } = makeRing(64);
        ring[0] = 0.25;
        ring[1] = -0.5;
        publishCount(control, 2);
        let releasePcmWrite: (() => void) | undefined;
        let markPcmWriteStarted: (() => void) | undefined;
        const pcmWriteStarted = new Promise<void>((resolve) => {
            markPcmWriteStarted = resolve;
        });
        const pcmWriteGate = new Promise<void>((resolve) => {
            releasePcmWrite = resolve;
        });
        beforeWrite = (input) => {
            if (ArrayBuffer.isView(input) && input.byteLength === 8) {
                markPcmWriteStarted?.();
                return pcmWriteGate;
            }
            return Promise.resolve();
        };

        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'start' });
        await pcmWriteStarted;

        beginRecordingRingWrite(control);
        ring[2] = 0.75;
        ring[3] = -1;
        storeRecordingSampleCount(control, 4);
        completeRecordingRingWrite(control);

        sendToWorker({ type: 'stop', expectedFinalSampleCount: 4 });
        sendToWorker({ type: 'stop', expectedFinalSampleCount: 4 });
        await Promise.resolve();
        expect(messages.some((message) => message.type === 'finalized')).toBe(false);

        releasePcmWrite?.();
        const finalized = await waitFor('finalized');
        expect(finalized).toEqual({
            type: 'finalized',
            channelCount: 1,
            frameCount: 4,
            sampleZeroContextFrame: 17,
            sampleRate: 48000,
        });
        expect(messages.filter((message) => message.type === 'finalized')).toHaveLength(1);
        const { bytes } = fakeDir.handle.store;
        expect(bytes.byteLength).toBe(WAV_HEADER_BYTES + 4 * Float32Array.BYTES_PER_ELEMENT);
        expect(new DataView(bytes.buffer).getUint32(54, true)).toBe(4 * Float32Array.BYTES_PER_ELEMENT);
        const pcm = readFloatPcm(bytes, WAV_HEADER_BYTES, 4);
        expect(Array.from(pcm)).toEqual([0.25, -0.5, 0.75, -1]);
    });

    it('retries an in-progress active publication on a later poll without admitting uncertain PCM', async () => {
        const { sab, control, ring } = makeRing(64);
        ring[0] = 0.25;
        ring[1] = -0.5;
        publishCount(control, 2);
        beginRecordingRingWrite(control);
        ring[0] = 100;
        ring[1] = 101;
        ring[2] = 102;
        ring[3] = 103;
        let firstHeaderWrite: (() => void) | undefined;
        const headerWriteStarted = new Promise<void>((resolve) => {
            firstHeaderWrite = resolve;
        });
        beforeWrite = (input) => {
            if (input instanceof ArrayBuffer && input.byteLength === WAV_HEADER_BYTES) {
                firstHeaderWrite?.();
            }
            return Promise.resolve();
        };

        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'start' });
        await headerWriteStarted;
        await new Promise((resolve) => setTimeout(resolve, 0));

        // The producer is still odd after replacing ring slots. The worker may
        // reserve a header, but it must not append uncertain PCM or advance its
        // read cursor before the stable publication completes.
        expect(fakeDir.handle.store.bytes.byteLength).toBe(WAV_HEADER_BYTES);
        expect(messages.some((message) => message.type === 'finalized')).toBe(false);

        storeRecordingSampleCount(control, 4);
        completeRecordingRingWrite(control);

        await new Promise((resolve) => setTimeout(resolve, 60));
        sendToWorker({ type: 'stop', expectedFinalSampleCount: 4 });
        await waitFor('finalized');
        const pcm = readFloatPcm(fakeDir.handle.store.bytes, WAV_HEADER_BYTES, 4);
        expect(Array.from(pcm)).toEqual([100, 101, 102, 103]);
    });

    it('abandons a stereo take when the ring publishes invalid input after complete PCM', async () => {
        const { sab, control, ring } = makeRing(64);
        ring.set([0.25, -0.5]);
        publishCount(control, 2);
        sendToWorker({ type: 'init', sab, channelCount: 2, sampleRate: 48000, tempFile: 'rec-tmp-stereo.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'start' });
        await vi.waitFor(() => expect(fakeDir.handle.store.bytes.byteLength).toBe(WAV_HEADER_BYTES + 8));

        publishInvalidRecordingInput(control);
        const error = await waitFor('error');
        expect(error).toMatchObject({ message: expect.stringMatching(/ring protocol became invalid/i) });
        expect(messages.some(({ type }) => type === 'finalized')).toBe(false);
        expect(fakeDir.handle.store.bytes.byteLength).toBe(WAV_HEADER_BYTES + 8);
    });

    it('abandons a take whose sample-zero receipt changes after the first accepted chunk', async () => {
        const { sab, control, ring } = makeRing(64);
        ring.set([0.25, -0.5]);
        publishCount(control, 2, 100);

        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'start' });
        await vi.waitFor(() => {
            expect(fakeDir.handle.store.bytes.byteLength).toBe(WAV_HEADER_BYTES + 2 * Float32Array.BYTES_PER_ELEMENT);
        });

        beginRecordingRingWrite(control);
        ring[2] = 0.75;
        storeRecordingSampleZeroContextFrame(control, 200);
        storeRecordingSampleCount(control, 3);
        completeRecordingRingWrite(control);

        const error = await waitFor('error');
        expect(String(error.message)).toMatch(/sample-zero frame receipt changed/i);
        expect(messages.some((message) => message.type === 'finalized')).toBe(false);
    });

    it('abandons an odd final publication even when the acknowledged count is zero', async () => {
        const { sab, control } = makeRing(64);
        beginRecordingRingWrite(control);

        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'stop', expectedFinalSampleCount: 0 });

        const error = await waitFor('error');
        expect(String(error.message)).toMatch(/publication was unstable after the producer stopped/i);
        expect(messages.some((message) => message.type === 'finalized')).toBe(false);
        expect(fakeDir.handle.store.bytes.byteLength).toBe(WAV_HEADER_BYTES);
    });

    it('abandons before appending PCM when a small scoped RIFF limit is exceeded', async () => {
        await loadWorker(2);
        const { sab, control, ring } = makeRing(64);
        ring.set([0.25, -0.5, 0.75]);
        publishCount(control, 3);

        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'stop', expectedFinalSampleCount: 3 });

        const error = await waitFor('error');
        expect(String(error.message)).toMatch(/RIFF limit of 2 samples/i);
        expect(messages.some((message) => message.type === 'finalized')).toBe(false);
        expect(fakeDir.handle.store.bytes.byteLength).toBe(WAV_HEADER_BYTES);
    });

    it('abandons without finalizing when the final stable drain does not match the stopped acknowledgment', async () => {
        const { sab, control, ring } = makeRing(64);
        ring[0] = 0.25;
        ring[1] = -0.5;
        publishCount(control, 2);

        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'stop', expectedFinalSampleCount: 3 });

        const error = await waitFor('error');
        expect(String(error.message)).toMatch(/stopped at 3 published samples but drained 2/i);
        expect(messages.some((message) => message.type === 'finalized')).toBe(false);
    });
});

describe('recordingWorker WAV header does not clobber the first samples', () => {
    beforeEach(async () => {
        await loadWorker();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('reserves the header slot so PCM begins at byte 58 and survives the stop-time patch', async () => {
        const sampleRate = 48000;
        // 64 ring slots is plenty for the 20 samples we publish.
        const { sab, control, ring } = makeRing(64);

        // Distinct, easily-checked PCM so a clobber of the first 15 samples
        // (ceil(58 bytes / 4)) is unmistakable. 20 samples > 15.
        const samples = Array.from({ length: 20 }, (_, i) => (i + 1) / 100);
        for (let i = 0; i < samples.length; i++) {
            ring[i] = samples[i]!;
        }
        publishCount(control, samples.length, 0);

        sendToWorker({ type: 'init', sab, sampleRate, tempFile: 'rec-tmp-take.pcm' });
        await waitFor('ready');

        sendToWorker({ type: 'start' });
        // Let one drain tick run, then stop.
        await new Promise((resolve) => setTimeout(resolve, 60));
        sendToWorker({ type: 'stop', expectedFinalSampleCount: samples.length });

        const finalized = await waitFor('finalized');
        const { bytes } = fakeDir.handle.store;
        const { buffer } = bytes;

        // Header occupies the first 58 bytes.
        expect(bytes.length).toBe(WAV_HEADER_BYTES + samples.length * 4);
        const headerView = new DataView(buffer, 0, WAV_HEADER_BYTES);
        expect(headerView.getUint32(0, false)).toBe(0x52494646); // RIFF
        expect(headerView.getUint32(4, true)).toBe(50 + samples.length * 4); // chunk size
        expect(headerView.getUint32(38, false)).toBe(0x66616374); // "fact"
        expect(headerView.getUint32(46, true)).toBe(samples.length); // dwSampleLength
        expect(headerView.getUint32(50, false)).toBe(0x64617461); // "data"
        expect(headerView.getUint32(54, true)).toBe(samples.length * 4); // data size
        expect(finalized).toEqual({
            type: 'finalized',
            channelCount: 1,
            frameCount: samples.length,
            sampleZeroContextFrame: 0,
            sampleRate,
        });

        // PCM payload begins at byte 58 — the FIRST sample must be intact, not
        // overwritten by the header (this is the regression).
        const pcm = readFloatPcm(bytes, WAV_HEADER_BYTES, samples.length);
        for (let i = 0; i < samples.length; i++) {
            expect(pcm[i]).toBeCloseTo(samples[i]!, 5);
        }
        // Spell out the first-sample guarantee that the bug broke.
        expect(pcm[0]).toBeCloseTo(0.01, 5);
    });
});

describe('recordingWorker SyncAccessHandle crash durability', () => {
    class FakeSyncAccessHandle {
        stagedBytes = new Uint8Array(0);
        diskBytes = new Uint8Array(0);
        flushCount = 0;
        closed = false;
        shortWriteBytes: number | null = null;
        events: string[] = [];

        write(input: ArrayBuffer | ArrayBufferView, options?: { at?: number }): number {
            if (this.closed) {
                throw new Error('SyncAccessHandle already closed');
            }
            let bytes: Uint8Array;
            if (input instanceof ArrayBuffer) {
                bytes = new Uint8Array(input);
            } else {
                bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
            }
            if (this.shortWriteBytes !== null) {
                return this.shortWriteBytes;
            }
            const at = options?.at ?? 0;
            const end = at + bytes.byteLength;
            if (end > this.stagedBytes.byteLength) {
                const expanded = new Uint8Array(end);
                expanded.set(this.stagedBytes);
                this.stagedBytes = expanded;
            }
            this.stagedBytes.set(bytes, at);
            this.events.push(`write@${String(at)}:${String(bytes.byteLength)}`);
            return bytes.byteLength;
        }

        flush(): void {
            if (this.closed) {
                throw new Error('SyncAccessHandle already closed');
            }
            this.flushCount += 1;
            this.diskBytes = this.stagedBytes.slice();
            this.events.push('flush');
        }

        close(): void {
            this.closed = true;
            this.events.push('close');
        }
    }

    async function loadSyncWorker(syncHandle: FakeSyncAccessHandle) {
        vi.doUnmock('../../models/RecordingWavLimits');
        vi.resetModules();
        const events: Array<{ type: string; closedAtPost: boolean; message: Record<string, unknown> }> = [];
        const createWritable = vi.fn(() => Promise.reject(new Error('Unexpected createWritable fallback')));
        const handle = {
            createSyncAccessHandle: vi.fn().mockResolvedValue(syncHandle),
            createWritable,
            getFile: () => Promise.reject(new Error('The recording worker must not read the finalized backing')),
        };
        (navigator as unknown as { storage: unknown }).storage = {
            getDirectory: () => Promise.resolve({ getFileHandle: vi.fn().mockResolvedValue(handle) }),
        };
        const onmessageHolder: { fn: ((e: MessageEvent) => void) | null } = { fn: null };
        Object.defineProperty(globalThis, 'self', {
            configurable: true,
            value: {
                set onmessage(fn: ((e: MessageEvent) => void) | null) {
                    onmessageHolder.fn = fn;
                },
                get onmessage() {
                    return onmessageHolder.fn;
                },
                postMessage: (message: Record<string, unknown>) => {
                    events.push({
                        type: String(message.type),
                        closedAtPost: syncHandle.closed,
                        message,
                    });
                },
            },
        });
        await import('../recordingWorker');
        return {
            send: (data: unknown) => onmessageHolder.fn?.({ data } as MessageEvent),
            events,
            createWritable,
            createSyncAccessHandle: handle.createSyncAccessHandle,
        };
    }

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('flushes reserved WAV header and periodic PCM writes to disk even without stop', async () => {
        const syncHandle = new FakeSyncAccessHandle();
        const { send, events, createWritable, createSyncAccessHandle } = await loadSyncWorker(syncHandle);
        let currentMs = 10_000;
        vi.spyOn(performance, 'now').mockImplementation(() => currentMs);

        const { sab, control, ring } = makeRing(64);
        ring.set([0.25, -0.5]);
        publishCount(control, 2, 17);

        send({ type: 'init', sab, sampleRate: 48_000, tempFile: 'rec-tmp-sync.pcm' });
        await vi.waitFor(() => expect(events.some((event) => event.type === 'ready')).toBe(true));
        expect(createSyncAccessHandle).toHaveBeenCalledOnce();
        expect(createWritable).not.toHaveBeenCalled();

        send({ type: 'start' });
        await vi.waitFor(() => expect(syncHandle.stagedBytes.byteLength).toBe(WAV_HEADER_BYTES + 8));
        // Header was flushed immediately; first chunk was written below the 1s periodic interval.
        expect(syncHandle.flushCount).toBe(1);
        expect(syncHandle.diskBytes.byteLength).toBe(WAV_HEADER_BYTES);

        currentMs = 11_050;
        beginRecordingRingWrite(control);
        ring[2] = 0.75;
        ring[3] = -0.125;
        storeRecordingSampleCount(control, 4);
        completeRecordingRingWrite(control);

        await vi.waitFor(() => expect(syncHandle.diskBytes.byteLength).toBe(WAV_HEADER_BYTES + 16));
        expect(syncHandle.flushCount).toBe(2);
        expect(syncHandle.closed).toBe(false);
        expect(Array.from(readFloatPcm(syncHandle.diskBytes, WAV_HEADER_BYTES, 4))).toEqual([0.25, -0.5, 0.75, -0.125]);
        expect(events.some((event) => event.type === 'finalized')).toBe(false);
    });

    it('closes syncHandle before posting finalized on stop and updates header in place', async () => {
        const syncHandle = new FakeSyncAccessHandle();
        const { send, events } = await loadSyncWorker(syncHandle);
        const { sab, control, ring } = makeRing(64);
        ring.set([0.125, -0.25, 0.5, -0.75]);
        publishCount(control, 4, 32);

        send({ type: 'init', sab, sampleRate: 48_000, channelCount: 2, tempFile: 'rec-tmp-sync-stop.pcm' });
        await vi.waitFor(() => expect(events.some((event) => event.type === 'ready')).toBe(true));

        send({ type: 'stop', expectedFinalSampleCount: 4 });
        await vi.waitFor(() => expect(events.some((event) => event.type === 'finalized')).toBe(true));

        const finalizedEvent = events.find((event) => event.type === 'finalized')!;
        expect(finalizedEvent.closedAtPost).toBe(true);
        expect(finalizedEvent.message).toEqual({
            type: 'finalized',
            frameCount: 2,
            channelCount: 2,
            sampleZeroContextFrame: 32,
            sampleRate: 48_000,
        });
        expect(syncHandle.diskBytes.byteLength).toBe(WAV_HEADER_BYTES + 16);
        const header = new DataView(syncHandle.diskBytes.buffer, 0, WAV_HEADER_BYTES);
        expect(header.getUint16(22, true)).toBe(2);
        expect(header.getUint32(46, true)).toBe(2);
        expect(header.getUint32(54, true)).toBe(16);
    });

    it('closes syncHandle before posting error when a short write abandons the take', async () => {
        const syncHandle = new FakeSyncAccessHandle();
        const { send, events } = await loadSyncWorker(syncHandle);
        const { sab, control, ring } = makeRing(64);
        ring.set([0.25, -0.5]);
        publishCount(control, 2, 17);

        send({ type: 'init', sab, sampleRate: 48_000, tempFile: 'rec-tmp-sync-short.pcm' });
        await vi.waitFor(() => expect(events.some((event) => event.type === 'ready')).toBe(true));

        // Reserve header succeeds, then PCM write returns fewer bytes than chunk.byteLength.
        const originalWrite = syncHandle.write.bind(syncHandle);
        let calls = 0;
        syncHandle.write = (input, options) => {
            calls += 1;
            if (calls === 2) {
                return 4;
            }
            return originalWrite(input, options);
        };

        send({ type: 'start' });
        await vi.waitFor(() => expect(events.some((event) => event.type === 'error')).toBe(true));

        const errorEvent = events.find((event) => event.type === 'error')!;
        expect(errorEvent.closedAtPost).toBe(true);
        expect(String(errorEvent.message.message)).toMatch(/short write/i);
        expect(events.some((event) => event.type === 'finalized')).toBe(false);
    });
});

describe('recordingWorker partial take preservation', () => {
    class PartialFakeSyncAccessHandle {
        stagedBytes = new Uint8Array(0);
        diskBytes = new Uint8Array(0);
        closed = false;
        truncatedTo: number | null = null;

        write(input: ArrayBuffer | ArrayBufferView, options?: { at?: number }): number {
            if (this.closed) {
                throw new Error('SyncAccessHandle already closed');
            }
            let bytes: Uint8Array;
            if (input instanceof ArrayBuffer) {
                bytes = new Uint8Array(input);
            } else {
                bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
            }
            const at = options?.at ?? 0;
            const end = at + bytes.byteLength;
            if (end > this.stagedBytes.byteLength) {
                const expanded = new Uint8Array(end);
                expanded.set(this.stagedBytes);
                this.stagedBytes = expanded;
            }
            this.stagedBytes.set(bytes, at);
            return bytes.byteLength;
        }

        truncate(newSize: number): void {
            this.truncatedTo = newSize;
            this.stagedBytes = this.stagedBytes.slice(0, newSize);
        }

        flush(): void {
            this.diskBytes = this.stagedBytes.slice();
        }

        close(): void {
            this.closed = true;
        }
    }

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('preserves chunks 1 and 2 as a valid WAV partial take when chunk 3 fails on FileSystemWritableFileStream', async () => {
        await loadWorker();
        const { sab, control, ring } = makeRing(64);
        ring.set([0.125, -0.25]);
        publishCount(control, 2, 10);

        let pcmWrites = 0;
        beforeWrite = async (input) => {
            if (ArrayBuffer.isView(input)) {
                pcmWrites += 1;
                if (pcmWrites === 3) {
                    throw new DOMException('Quota exceeded', 'QuotaExceededError');
                }
            }
        };

        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-partial-writable.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'start' });
        await vi.waitFor(() => expect(pcmWrites).toBe(1));

        beginRecordingRingWrite(control);
        ring[2] = 0.5;
        ring[3] = -0.75;
        storeRecordingSampleCount(control, 4);
        completeRecordingRingWrite(control);
        await vi.waitFor(() => expect(pcmWrites).toBe(2));

        beginRecordingRingWrite(control);
        ring[4] = 0.9;
        ring[5] = -0.9;
        storeRecordingSampleCount(control, 6);
        completeRecordingRingWrite(control);

        const partial = await waitFor('partial');
        expect(partial).toEqual({
            type: 'partial',
            frameCount: 4,
            channelCount: 1,
            sampleZeroContextFrame: 10,
            sampleRate: 48000,
            reason: 'storage-write-failed',
            message: expect.stringMatching(/Quota exceeded/i),
            headerPatched: true,
        });
        expect(messages.some((m) => m.type === 'finalized' || m.type === 'error')).toBe(false);
        const { bytes } = fakeDir.handle.store;
        expect(bytes.byteLength).toBe(WAV_HEADER_BYTES + 4 * Float32Array.BYTES_PER_ELEMENT);
        expect(Array.from(readFloatPcm(bytes, WAV_HEADER_BYTES, 4))).toEqual([0.125, -0.25, 0.5, -0.75]);
    });

    it('preserves earlier drained chunks without joining samples after a ring overrun', async () => {
        await loadWorker();
        const { sab, control, ring } = makeRing(4);
        ring.set([0.25, -0.5]);
        publishCount(control, 2, 12);

        sendToWorker({ type: 'init', sab, sampleRate: 48000, tempFile: 'rec-tmp-overrun-partial.pcm' });
        await waitFor('ready');
        sendToWorker({ type: 'start' });
        await vi.waitFor(() => expect(fakeDir.handle.store.bytes.byteLength).toBe(WAV_HEADER_BYTES + 8));

        // Lap the 4-slot ring past readHead = 2 (write 8 > 2 + 4).
        beginRecordingRingWrite(control);
        ring.set([0.9, 0.8, 0.7, 0.6]);
        storeRecordingSampleCount(control, 8);
        completeRecordingRingWrite(control);

        const partial = await waitFor('partial');
        expect(partial).toEqual({
            type: 'partial',
            frameCount: 2,
            channelCount: 1,
            sampleZeroContextFrame: 12,
            sampleRate: 48000,
            reason: 'ring-overrun',
            message: expect.stringMatching(/overrun/i),
            headerPatched: true,
        });
        expect(messages.some((m) => m.type === 'finalized' || m.type === 'error')).toBe(false);
        expect(Array.from(readFloatPcm(fakeDir.handle.store.bytes, WAV_HEADER_BYTES, 2))).toEqual([0.25, -0.5]);
    });

    it('closes syncHandle and emits headerPatched: false when both chunk write and header patch fail on a full disk', async () => {
        vi.doUnmock('../../models/RecordingWavLimits');
        vi.resetModules();
        const events: Array<{ type: string; closedAtPost: boolean; message: Record<string, unknown> }> = [];
        const syncHandle = new PartialFakeSyncAccessHandle();
        const originalWrite = syncHandle.write.bind(syncHandle);
        let writeCount = 0;
        syncHandle.write = (input, options) => {
            writeCount += 1;
            // Write 1: reserved header, Write 2: chunk 1, Write 3: chunk 2 fails, Write 4: header patch fails.
            if (writeCount >= 3) {
                throw new Error('ENOSPC: no space left on device');
            }
            return originalWrite(input, options);
        };
        const handle = {
            createSyncAccessHandle: vi.fn().mockResolvedValue(syncHandle),
            createWritable: vi.fn(),
        };
        (navigator as unknown as { storage: unknown }).storage = {
            getDirectory: () => Promise.resolve({ getFileHandle: vi.fn().mockResolvedValue(handle) }),
        };
        const onmessageHolder: { fn: ((e: MessageEvent) => void) | null } = { fn: null };
        Object.defineProperty(globalThis, 'self', {
            configurable: true,
            value: {
                set onmessage(fn: ((e: MessageEvent) => void) | null) {
                    onmessageHolder.fn = fn;
                },
                get onmessage() {
                    return onmessageHolder.fn;
                },
                postMessage: (message: Record<string, unknown>) => {
                    events.push({ type: String(message.type), closedAtPost: syncHandle.closed, message });
                },
            },
        });
        await import('../recordingWorker');

        const { sab, control, ring } = makeRing(64);
        ring.set([0.25, -0.5]);
        publishCount(control, 2, 17);
        onmessageHolder.fn?.({
            data: { type: 'init', sab, sampleRate: 48_000, tempFile: 'rec-tmp-full.pcm' },
        } as MessageEvent);
        await vi.waitFor(() => expect(events.some((e) => e.type === 'ready')).toBe(true));

        onmessageHolder.fn?.({ data: { type: 'start' } } as MessageEvent);
        await vi.waitFor(() => expect(writeCount).toBe(2));

        beginRecordingRingWrite(control);
        ring[2] = 0.75;
        ring[3] = -0.25;
        storeRecordingSampleCount(control, 4);
        completeRecordingRingWrite(control);

        await vi.waitFor(() => expect(events.some((e) => e.type === 'partial')).toBe(true));
        const partialEvent = events.find((e) => e.type === 'partial')!;
        expect(partialEvent.closedAtPost).toBe(true);
        expect(syncHandle.truncatedTo).toBe(WAV_HEADER_BYTES + 2 * Float32Array.BYTES_PER_ELEMENT);
        expect(partialEvent.message).toEqual({
            type: 'partial',
            frameCount: 2,
            channelCount: 1,
            sampleZeroContextFrame: 17,
            sampleRate: 48_000,
            reason: 'storage-write-failed',
            message: expect.stringMatching(/ENOSPC/i),
            headerPatched: false,
        });
        expect(Array.from(readFloatPcm(syncHandle.stagedBytes, WAV_HEADER_BYTES, 2))).toEqual([0.25, -0.5]);
    });
});
