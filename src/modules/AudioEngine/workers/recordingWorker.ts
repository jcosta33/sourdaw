/// <reference lib="webworker" />

import { RECORDING_RING_CONTROL_BYTES, RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';

import { acquireRingChunk } from '../models/RecordingRingChunk';
import { isRecordingSampleCount } from '../models/RecordingRingProtocol';
import { MAX_MONO_FLOAT32_RIFF_SAMPLES, WAV_HEADER_BYTES } from '../models/RecordingWavLimits';

import type { RecordingAcquireDiagnostic } from '../models/RecordingRingChunk';
/**
 * Recording OPFS Worker — drains the SAB ring buffer to an OPFS temp file
 * during capture, then reports the finalized capture metadata to the main
 * thread on stop.
 *
 * Keeping OPFS writes on this background thread means the main thread sees
 * zero memory growth and zero blocking during recording.
 *
 * Port protocol (self.onmessage):
 *   ← { type: 'init',  sab: SharedArrayBuffer, sampleRate: number,
 *       tempFile: string, channelCount?: 1 | 2 }   (OPFS entry name, minted by the main thread)
 *   → { type: 'ready' }
 *   ← { type: 'start' }
 *   ← { type: 'stop'  }
 *   → { type: 'finalized', frameCount: number, channelCount: 1 | 2,
 *       sampleZeroContextFrame: number | null, sampleRate: number }
 *   → { type: 'error', message: string }                            (on failure)
 *
 * Integrity policy: the main thread mints the temp file's name at session
 * creation and owns the entry through readback and retirement.
 */

const POLL_MS = 50; // drain interval — plenty of margin ahead of worklet writes
const SYNC_FLUSH_INTERVAL_MS = 1_000;

type SyncAccessHandle = {
    write: (buffer: ArrayBufferView | ArrayBuffer, options?: { at?: number }) => number;
    flush: () => void;
    close: () => void;
    truncate?: (newSize: number) => void;
};

type PartialReason = 'storage-write-failed' | 'ring-overrun' | 'worker-error';

type MaybeSyncFileHandle = {
    createSyncAccessHandle?: () => Promise<SyncAccessHandle>;
};

/**
 * Sample rate the WAV header assumes until the `init` message supplies the
 * context's real rate. 48 kHz is the project default, so an early header
 * reservation (before init) sizes its estimates for that rate.
 */
const DEFAULT_RECORDING_SAMPLE_RATE = 48_000;
let workerChannelCount: 1 | 2 = 1;

export function canAppendWavSamples(currentSamples: number, appendedSamples: number): boolean {
    return (
        Number.isInteger(currentSamples) &&
        currentSamples >= 0 &&
        Number.isInteger(appendedSamples) &&
        appendedSamples >= 0 &&
        appendedSamples <= MAX_MONO_FLOAT32_RIFF_SAMPLES - currentSamples
    );
}

/**
 * Build a 58-byte WAV/RIFF header for interleaved 32-bit IEEE-float PCM.
 * The count is scalar samples across all channels. The worker format is set
 * once at init; callers testing the encoding can pass the channel count.
 */
export function buildWavHeader(
    totalSamples: number,
    sampleRate: number,
    channelCount: 1 | 2 = workerChannelCount
): ArrayBuffer {
    if (!Number.isInteger(totalSamples) || totalSamples < 0 || totalSamples > MAX_MONO_FLOAT32_RIFF_SAMPLES) {
        throw new RangeError(`WAV sample count ${String(totalSamples)} is outside the float32 RIFF range`);
    }
    if ((channelCount !== 1 && channelCount !== 2) || totalSamples % channelCount !== 0) {
        throw new RangeError('WAV PCM must contain complete mono or stereo frames');
    }
    if (!isCaptureSampleRate(sampleRate, channelCount)) {
        throw new RangeError(`WAV sample rate ${String(sampleRate)} is invalid`);
    }
    const header = new ArrayBuffer(WAV_HEADER_BYTES);
    const view = new DataView(header);
    const dataBytes = totalSamples * Float32Array.BYTES_PER_ELEMENT;
    const frameBytes = channelCount * Float32Array.BYTES_PER_ELEMENT;

    view.setUint32(0, 0x52494646, false); // "RIFF"
    view.setUint32(4, WAV_HEADER_BYTES - 8 + dataBytes, true);
    view.setUint32(8, 0x57415645, false); // "WAVE"
    view.setUint32(12, 0x666d7420, false); // "fmt "
    view.setUint32(16, 18, true);
    view.setUint16(20, 3, true); // IEEE float
    view.setUint16(22, channelCount, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * frameBytes, true);
    view.setUint16(32, frameBytes, true);
    view.setUint16(34, 32, true);
    view.setUint16(36, 0, true); // cbSize
    view.setUint32(38, 0x66616374, false); // "fact"
    view.setUint32(42, 4, true);
    view.setUint32(46, totalSamples / channelCount, true); // dwSampleLength (frames per channel)
    view.setUint32(50, 0x64617461, false); // "data"
    view.setUint32(54, dataBytes, true);

    return header;
}

let ring: Float32Array | null = null;
let control: Int32Array | null = null;
let localReadHead = 0;
let totalSamplesWritten = 0;
let workerSampleRate = DEFAULT_RECORDING_SAMPLE_RATE;
let sampleZeroContextFrame: number | null = null;
let headerReserved = false;
// Set when a ring overrun abandons the take: no further drains run and no
// finalized receipt is ever produced for the recording.
let takeAbandoned = false;
let ringDiagnostics = false;
let expectedStopCount: number | null = null;

let opfsWritable: FileSystemWritableFileStream | null = null;
let syncHandle: SyncAccessHandle | null = null;
let writeOffset = 0;
let lastFlushAtMs = 0;

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let active = false;
let stopRequested = false;
let initializationPromise: Promise<void> | null = null;
let drainInFlight: Promise<DrainResult> | null = null;

async function initWorker(
    sab: SharedArrayBuffer,
    sampleRate: number,
    tempFile: string,
    options: { channelCount?: 1 | 2; ringDiagnostics?: boolean }
): Promise<void> {
    const channelCount = options.channelCount ?? 1;
    if (channelCount !== 1 && channelCount !== 2) {
        throw new RangeError('Recording requires mono or stereo PCM');
    }
    if (!isCaptureSampleRate(sampleRate, channelCount)) {
        throw new RangeError(`Recording sample rate ${String(sampleRate)} is invalid`);
    }
    control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
    ring = new Float32Array(sab, RECORDING_RING_CONTROL_BYTES);
    if (ring.length === 0 || ring.length % channelCount !== 0) {
        throw new RangeError('Recording ring must hold complete PCM frames');
    }
    ringDiagnostics = options.ringDiagnostics === true;
    expectedStopCount = null;
    workerChannelCount = channelCount;
    localReadHead = 0;
    totalSamplesWritten = 0;
    headerReserved = false;
    takeAbandoned = false;
    stopRequested = false;
    workerSampleRate = sampleRate;
    sampleZeroContextFrame = null;
    opfsWritable = null;
    syncHandle = null;
    writeOffset = 0;
    lastFlushAtMs = 0;

    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(tempFile, { create: true });
    const maybeSyncHandle: MaybeSyncFileHandle = handle;
    if (typeof maybeSyncHandle.createSyncAccessHandle === 'function') {
        syncHandle = await maybeSyncHandle.createSyncAccessHandle();
    } else {
        opfsWritable = await handle.createWritable();
    }
}

type DrainResult = 'drained' | 'empty' | 'retry' | 'failed';

function createAcquireDiagnostic(ringSize: number): RecordingAcquireDiagnostic | undefined {
    if (!ringDiagnostics) {
        return undefined;
    }
    return {
        stage: 'preflight',
        predicate: null,
        before: { snapshot: null, predicate: null },
        after: null,
        readFrom: localReadHead,
        ringSize,
        beforeCount: null,
        afterCount: null,
    };
}

function acquireWorkerRing(
    ring: Float32Array,
    control: Int32Array,
    phase: 'poll' | 'final'
): ReturnType<typeof acquireRingChunk> {
    const diagnostic = createAcquireDiagnostic(ring.length);
    const acquired = acquireRingChunk(ring, control, localReadHead, diagnostic ?? ring.length);
    if (acquired.status === 'protocol-error') {
        abandonTake(
            'Recording ring protocol became invalid; take abandoned',
            diagnostic && { diagnostic, localReadHead, totalSamplesWritten, phase, stopRequested, expectedStopCount }
        );
    }
    return acquired;
}

function nowMs(): number {
    const perf: Partial<Performance> | undefined = typeof performance === 'undefined' ? undefined : performance;
    if (perf && typeof perf.now === 'function') {
        return perf.now();
    }
    return Date.now();
}

async function reserveWavHeaderSlot(): Promise<void> {
    if (syncHandle) {
        const reservedHeader = buildWavHeader(0, workerSampleRate, workerChannelCount);
        const written = syncHandle.write(reservedHeader, { at: 0 });
        if (written !== WAV_HEADER_BYTES) {
            throw new Error(
                `Recording storage short header write: wrote ${String(written)} of ${String(WAV_HEADER_BYTES)} bytes`
            );
        }
        syncHandle.flush();
        writeOffset = WAV_HEADER_BYTES;
        lastFlushAtMs = nowMs();
        return;
    }
    if (opfsWritable) {
        await opfsWritable.write(new ArrayBuffer(WAV_HEADER_BYTES));
    }
}

async function writePcmChunk(chunk: Uint8Array<ArrayBuffer>): Promise<void> {
    if (syncHandle) {
        const written = syncHandle.write(chunk, { at: writeOffset });
        if (written !== chunk.byteLength) {
            throw new Error(
                `Recording storage short write: wrote ${String(written)} of ${String(chunk.byteLength)} bytes`
            );
        }
        writeOffset += written;
        const currentMs = nowMs();
        if (currentMs - lastFlushAtMs >= SYNC_FLUSH_INTERVAL_MS) {
            syncHandle.flush();
            lastFlushAtMs = currentMs;
        }
        return;
    }
    if (opfsWritable) {
        await opfsWritable.write(chunk);
    }
}

function validateDrainedSampleZero(acquiredSampleZeroContextFrame: number | null, chunkLength: number): boolean {
    if (acquiredSampleZeroContextFrame === null) {
        if (chunkLength > 0 || totalSamplesWritten > 0) {
            abandonTake('Recording sample-zero frame receipt was missing from a nonempty take; take abandoned');
            return false;
        }
        return true;
    }
    if (sampleZeroContextFrame === null) {
        sampleZeroContextFrame = acquiredSampleZeroContextFrame;
        return true;
    }
    if (sampleZeroContextFrame !== acquiredSampleZeroContextFrame) {
        abandonTake('Recording sample-zero frame receipt changed during capture; take abandoned');
        return false;
    }
    return true;
}

async function validateDrainedChunkSize(chunkSamples: number): Promise<boolean> {
    if (chunkSamples % workerChannelCount !== 0) {
        abandonTake('Recording ring contained an incomplete PCM frame; take abandoned');
        return false;
    }
    if (!canAppendWavSamples(totalSamplesWritten, chunkSamples)) {
        await finalizePartialTake(
            'worker-error',
            `Recording exceeds the float32 RIFF limit of ${String(MAX_MONO_FLOAT32_RIFF_SAMPLES)} samples; take abandoned`
        );
        return false;
    }
    return true;
}

async function drain(phase: 'poll' | 'final'): Promise<DrainResult> {
    if (!ring || !control || (!opfsWritable && !syncHandle) || takeAbandoned) {
        return 'failed';
    }

    // Reserve the WAV header slot before the first PCM byte lands, so the PCM
    // payload starts at byte WAV_HEADER_BYTES. The header is patched in place on
    // stop; without this reservation it would overwrite the first ~15 samples.
    if (!headerReserved) {
        await reserveWavHeaderSlot();
        headerReserved = true;
    }

    // Acquire-read the published samples out of the ring (handles wrap-around).
    const acquired = acquireWorkerRing(ring, control, phase);
    if (acquired.status === 'retry') {
        return 'retry';
    }
    if (acquired.status === 'overrun') {
        await finalizePartialTake(
            'ring-overrun',
            `Recording ring overrun: ${String(acquired.currentWrite - localReadHead)} samples from ${String(localReadHead)} were overwritten before they could be drained; take abandoned`
        );
        return 'failed';
    }
    if (acquired.status === 'protocol-error') {
        return 'failed';
    }
    const { chunk, nextReadHead, sampleZeroContextFrame: acquiredSampleZeroContextFrame } = acquired;
    if (!validateDrainedSampleZero(acquiredSampleZeroContextFrame, chunk.length)) {
        return 'failed';
    }
    if (chunk.length === 0) {
        return 'empty';
    }

    const chunkSamples = chunk.byteLength / Float32Array.BYTES_PER_ELEMENT;
    if (!(await validateDrainedChunkSize(chunkSamples))) {
        return 'failed';
    }
    const nextTotalSamples = totalSamplesWritten + chunkSamples;
    await writePcmChunk(chunk);
    localReadHead = nextReadHead;
    totalSamplesWritten = nextTotalSamples;
    return 'drained';
}

async function runDrain(phase: 'poll' | 'final'): Promise<DrainResult> {
    if (drainInFlight) {
        return drainInFlight;
    }
    const running = drain(phase).catch(async (error: unknown) => {
        await finalizePartialTake(
            'storage-write-failed',
            `Recording storage write failed: ${error instanceof Error ? error.message : String(error)}`
        );
        return 'failed' as const;
    });
    drainInFlight = running;
    const result = await running;
    if (drainInFlight === running) {
        drainInFlight = null;
    }
    return result;
}

function closeSyncHandleSafely(handle: SyncAccessHandle, context: string): void {
    try {
        handle.close();
    } catch (error: unknown) {
        console.debug(context, error);
    }
}

function patchSyncHandlePartialHeader(
    activeSyncHandle: SyncAccessHandle,
    header: ArrayBuffer,
    samplesWritten: number
): boolean {
    let headerPatched = false;
    try {
        const expectedBytes = WAV_HEADER_BYTES + samplesWritten * Float32Array.BYTES_PER_ELEMENT;
        try {
            activeSyncHandle.truncate?.(expectedBytes);
        } catch (truncateError: unknown) {
            console.debug('Recording sync handle truncate failed during partial finalization', truncateError);
        }
        const written = activeSyncHandle.write(header, { at: 0 });
        if (written === WAV_HEADER_BYTES) {
            activeSyncHandle.flush();
            headerPatched = true;
        }
    } catch (error: unknown) {
        console.debug('Recording sync handle header patch failed during partial finalization', error);
    } finally {
        closeSyncHandleSafely(activeSyncHandle, 'Recording sync handle close failed during partial finalization');
    }
    return headerPatched;
}

async function finalizePartialTake(reason: PartialReason, message: string): Promise<void> {
    if (takeAbandoned) {
        return;
    }
    takeAbandoned = true;
    active = false;
    if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
    if (totalSamplesWritten <= 0 || sampleZeroContextFrame === null || totalSamplesWritten % workerChannelCount !== 0) {
        if (syncHandle) {
            closeSyncHandleSafely(syncHandle, 'Recording sync handle close failed during partial cleanup');
            syncHandle = null;
        }
        self.postMessage({ type: 'error', message });
        return;
    }
    const frameCount = totalSamplesWritten / workerChannelCount;
    const header = buildWavHeader(totalSamplesWritten, workerSampleRate);
    if (syncHandle) {
        const activeSyncHandle = syncHandle;
        syncHandle = null;
        const headerPatched = patchSyncHandlePartialHeader(activeSyncHandle, header, totalSamplesWritten);
        self.postMessage({
            type: 'partial',
            frameCount,
            channelCount: workerChannelCount,
            sampleZeroContextFrame,
            sampleRate: workerSampleRate,
            reason,
            message,
            headerPatched,
        });
        return;
    }
    if (opfsWritable) {
        const activeWritable = opfsWritable;
        opfsWritable = null;
        try {
            await activeWritable.write({ type: 'write', position: 0, data: header });
            await activeWritable.close();
            self.postMessage({
                type: 'partial',
                frameCount,
                channelCount: workerChannelCount,
                sampleZeroContextFrame,
                sampleRate: workerSampleRate,
                reason,
                message,
                headerPatched: true,
            });
        } catch {
            self.postMessage({ type: 'error', message });
        }
        return;
    }
    self.postMessage({ type: 'error', message });
}

/**
 * Defined drop policy for a lapped reader: the overwritten interval can never
 * be recovered, so the take is abandoned. Stop draining and notify the main
 * thread on the established error channel — it tears the session down on
 * 'error'. The main thread owns the abandoned take's temp file: it minted the
 * name, and this worker is terminated on 'error' before any removal here
 * could run. Abandoned history is never finalized.
 */
function abandonTake(message: string, ringReceipt?: object): void {
    if (takeAbandoned) {
        return;
    }
    takeAbandoned = true;
    active = false;
    if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
    if (syncHandle) {
        try {
            syncHandle.close();
        } catch (error: unknown) {
            console.debug('Recording sync handle close failed during abandon', error);
        }
        syncHandle = null;
    }
    if (ringReceipt) {
        self.postMessage({ type: 'error', message, ringReceipt });
        return;
    }
    self.postMessage({ type: 'error', message });
}

function startPolling(): void {
    if (stopRequested || active) {
        return;
    }
    active = true;
    const tick = async (): Promise<void> => {
        if (!active) {
            return;
        }
        await runDrain('poll');
        // A drain can abandon the take (ring overrun); stop the poll loop then.
        if (!active) {
            return;
        }
        pollTimer = setTimeout(() => {
            void tick();
        }, POLL_MS);
    };
    void tick();
}

function validateStoppedCapture(expectedFinalSampleCount: number, finalDrain: DrainResult): boolean {
    if (takeAbandoned) {
        return false;
    }
    if (finalDrain === 'retry') {
        abandonTake('Recording ring publication was unstable after the producer stopped; take abandoned');
        return false;
    }
    if (!isRecordingSampleCount(expectedFinalSampleCount) || localReadHead !== expectedFinalSampleCount) {
        abandonTake(
            `Recording stopped at ${String(expectedFinalSampleCount)} published samples but drained ${String(localReadHead)}; take abandoned`
        );
        return false;
    }
    if (totalSamplesWritten > 0 && sampleZeroContextFrame === null) {
        abandonTake('Recording sample-zero frame receipt was missing from a nonempty take; take abandoned');
        return false;
    }
    return !takeAbandoned;
}

async function finalizeWavHandle(
    activeSyncHandle: SyncAccessHandle | null,
    activeWritable: FileSystemWritableFileStream | null,
    header: ArrayBuffer
): Promise<void> {
    if (activeSyncHandle) {
        const written = activeSyncHandle.write(header, { at: 0 });
        if (written !== WAV_HEADER_BYTES) {
            throw new Error(
                `Recording storage short header write: wrote ${String(written)} of ${String(WAV_HEADER_BYTES)} bytes`
            );
        }
        activeSyncHandle.flush();
        activeSyncHandle.close();
        syncHandle = null;
        return;
    }
    if (activeWritable) {
        await activeWritable.write({ type: 'write', position: 0, data: header });
        await activeWritable.close();
        opfsWritable = null;
    }
}

async function stopWorker(expectedFinalSampleCount: number): Promise<void> {
    if (stopRequested) {
        return;
    }
    stopRequested = true;
    expectedStopCount = expectedFinalSampleCount;
    active = false;
    if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }

    await initializationPromise;
    if (drainInFlight) {
        await drainInFlight;
    }
    if (takeAbandoned) {
        return;
    }
    const finalDrain = await runDrain('final');
    if (!validateStoppedCapture(expectedFinalSampleCount, finalDrain)) {
        return;
    }

    const activeSyncHandle = syncHandle;
    const activeWritable = opfsWritable;
    if (!activeSyncHandle && !activeWritable) {
        abandonTake('OPFS writable missing on stop');
        return;
    }

    // Patch the reserved header in the original handle/stream. Opening a preserving
    // writer would copy all existing PCM into a second file.
    const header = buildWavHeader(totalSamplesWritten, workerSampleRate);
    try {
        await finalizeWavHandle(activeSyncHandle, activeWritable, header);
    } catch (error: unknown) {
        if (activeSyncHandle) {
            await finalizePartialTake(
                'storage-write-failed',
                `Recording storage finalization failed: ${error instanceof Error ? error.message : String(error)}`
            );
            return;
        }
        throw error;
    }

    self.postMessage({
        type: 'finalized',
        frameCount: totalSamplesWritten / workerChannelCount,
        channelCount: workerChannelCount,
        sampleZeroContextFrame,
        sampleRate: workerSampleRate,
    });
}

type WorkerMessage =
    | {
          type: 'init';
          sab: SharedArrayBuffer;
          sampleRate: number;
          tempFile: string;
          channelCount?: 1 | 2;
          ringDiagnostics?: boolean;
      }
    | { type: 'start' }
    | { type: 'stop'; expectedFinalSampleCount: number };

function isCaptureSampleRate(value: number, channelCount: 1 | 2): boolean {
    return Number.isInteger(value) && value > 0 && value * channelCount * Float32Array.BYTES_PER_ELEMENT <= 0xffff_ffff;
}

self.onmessage = ({ data }: MessageEvent<WorkerMessage>): void => {
    switch (data.type) {
        case 'init':
            initializationPromise = initWorker(data.sab, data.sampleRate, data.tempFile, data);
            void initializationPromise
                .then(() => {
                    if (!stopRequested) {
                        self.postMessage({ type: 'ready' });
                    }
                    return null;
                })
                .catch((error: unknown) => {
                    abandonTake(
                        `Recording storage initialization failed: ${error instanceof Error ? error.message : String(error)}`
                    );
                });
            break;
        case 'start':
            startPolling();
            break;
        case 'stop':
            void stopWorker(data.expectedFinalSampleCount).catch((error: unknown) => {
                abandonTake(
                    `Recording storage finalization failed: ${error instanceof Error ? error.message : String(error)}`
                );
            });
            break;
    }
};
