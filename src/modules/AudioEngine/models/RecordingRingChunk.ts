import { isRecordingSampleCount, readRecordingPublication } from './RecordingRingProtocol';

import type { RecordingPublication, RecordingReadDiagnostic } from './RecordingRingProtocol';

export type RecordingAcquireDiagnostic = {
    stage: 'preflight' | 'before-copy' | 'after-copy';
    predicate: string | null;
    before: RecordingReadDiagnostic;
    after: RecordingReadDiagnostic | null;
    readFrom: number;
    ringSize: number;
    beforeCount: number | null;
    afterCount: number | null;
};

/**
 * The result of an acquire-read of the recording ring.
 *
 * `overrun` means the producer lapped this reader before it drained: the
 * requested interval's start was overwritten, so no intact chunk exists.
 * `currentWrite` is the head observed under the acquire fence, for diagnostics.
 */
export type AcquiredRingChunk =
    | {
          status: 'ok';
          chunk: Uint8Array<ArrayBuffer>;
          nextReadHead: number;
          sampleZeroContextFrame: number | null;
      }
    | { status: 'overrun'; currentWrite: number }
    | { status: 'retry' }
    | { status: 'protocol-error' };

function recordAcquirePredicate(diagnostic: RecordingAcquireDiagnostic | undefined, predicate: string | null): void {
    if (diagnostic) {
        diagnostic.predicate = predicate;
    }
}

function recordAcquireBefore(diagnostic: RecordingAcquireDiagnostic | undefined, sampleCount: number): void {
    if (diagnostic) {
        diagnostic.beforeCount = sampleCount;
    }
}

function recordAcquireAfter(diagnostic: RecordingAcquireDiagnostic | undefined, sampleCount: number): void {
    if (diagnostic) {
        diagnostic.afterCount = sampleCount;
    }
}

function beginAcquire(diagnostic: RecordingAcquireDiagnostic | undefined): void {
    if (diagnostic) {
        diagnostic.stage = 'before-copy';
    }
}

function beginConfirmation(diagnostic: RecordingAcquireDiagnostic | undefined): void {
    if (diagnostic) {
        diagnostic.stage = 'after-copy';
        diagnostic.after = { snapshot: null, predicate: null };
    }
}

/**
 * Acquire-read of the SPSC ring's currently-published samples.
 *
 * A stable even publication sequence brackets the snapshot. The consumer reads
 * the full cumulative count before and after copying, accepting PCM only when
 * neither the sequence nor count changed. This prevents a producer from
 * overwriting part of an in-flight copy while preserving nonblocking polling.
 *
 * The drained samples are copied into a fresh, `ArrayBuffer`-backed `Uint8Array`
 * (not a view over the `SharedArrayBuffer` ring): `FileSystemWritableFileStream`
 * only accepts non-shared `BufferSource`, and decoupling from the ring lets the
 * producer keep writing while this chunk is in flight to OPFS.
 *
 * If the producer lapped the reader — `writeHead - readFrom` exceeds the ring
 * capacity, i.e. the requested start predates the oldest surviving sample — the
 * interval no longer exists in the ring. Reading it modulo capacity would
 * silently return newer samples in place of the lost history, so the read
 * fails with `overrun` instead of returning duplicated PCM. A read starting
 * exactly at `writeHead - capacity` (the oldest surviving sample) succeeds.
 *
 * Exported so the acquire ordering, wrap-around copy, and overrun detection are
 * testable without OPFS.
 */
function readAcquirePublication(
    control: Int32Array,
    diagnostic: RecordingAcquireDiagnostic | undefined
): RecordingPublication {
    beginAcquire(diagnostic);
    const publication = readRecordingPublication(control, diagnostic?.before);
    if (publication.status !== 'stable') {
        recordAcquirePredicate(diagnostic, diagnostic?.before.predicate ?? null);
    }
    return publication;
}

export function acquireRingChunk(
    ring: Float32Array,
    control: Int32Array,
    readFrom: number,
    limitOrDiagnostic: number | RecordingAcquireDiagnostic = ring.length
): AcquiredRingChunk {
    const diagnostic = typeof limitOrDiagnostic === 'number' ? undefined : limitOrDiagnostic;
    const maxSamples = typeof limitOrDiagnostic === 'number' ? limitOrDiagnostic : ring.length;
    if (!isRecordingSampleCount(readFrom) || ring.length === 0) {
        recordAcquirePredicate(diagnostic, '!isRecordingSampleCount(readFrom) || ring.length === 0');
        return { status: 'protocol-error' };
    }

    const before = readAcquirePublication(control, diagnostic);
    if (before.status !== 'stable') {
        return before;
    }
    recordAcquireBefore(diagnostic, before.sampleCount);
    const pending = before.sampleCount - readFrom;
    if (pending < 0) {
        recordAcquirePredicate(diagnostic, 'before.sampleCount - readFrom < 0');
        return { status: 'protocol-error' };
    }
    if (pending === 0) {
        return {
            status: 'ok',
            chunk: new Uint8Array(0),
            nextReadHead: readFrom,
            sampleZeroContextFrame: before.sampleZeroContextFrame,
        };
    }
    // Lapped reader: sample `readFrom` was overwritten before it could be
    // drained, so the requested interval is gone. Never read it modulo
    // capacity — that would present newer samples as the original take.
    if (pending > ring.length) {
        return { status: 'overrun', currentWrite: before.sampleCount };
    }

    return copyAvailableChunk(ring, control, before, { readFrom, maxSamples, diagnostic });
}

function copyAvailableChunk(
    ring: Float32Array,
    control: Int32Array,
    before: Extract<RecordingPublication, { status: 'stable' }>,
    {
        readFrom,
        maxSamples,
        diagnostic,
    }: { readFrom: number; maxSamples: number; diagnostic?: RecordingAcquireDiagnostic }
): AcquiredRingChunk {
    const pending = before.sampleCount - readFrom;
    // Copy out of the ring into an owned, non-shared ArrayBuffer (handles
    // wrap-around). The backing buffer is allocated explicitly as `ArrayBuffer`
    // so its static type never widens to `ArrayBufferLike` — that lets the byte
    // view below satisfy `FileSystemWritableFileStream.write`'s non-shared
    // `BufferSource` requirement with no `as`-cast.
    const available = Math.min(pending, maxSamples);
    const backing = new ArrayBuffer(available * Float32Array.BYTES_PER_ELEMENT);
    const samples = new Float32Array(backing);
    const ringSize = ring.length;
    for (let index = 0; index < available; index++) {
        samples[index] = ring[(readFrom + index) % ringSize] ?? 0;
    }

    beginConfirmation(diagnostic);
    const confirmation = confirmCopy(before, readRecordingPublication(control, diagnostic?.after ?? undefined), {
        readFrom,
        ringSize,
        diagnostic,
    });
    if (confirmation) {
        return confirmation;
    }
    return {
        status: 'ok',
        chunk: new Uint8Array(backing),
        nextReadHead: readFrom + available,
        sampleZeroContextFrame: before.sampleZeroContextFrame,
    };
}

function confirmCopy(
    before: Extract<RecordingPublication, { status: 'stable' }>,
    after: RecordingPublication,
    { readFrom, ringSize, diagnostic }: { readFrom: number; ringSize: number; diagnostic?: RecordingAcquireDiagnostic }
): Exclude<AcquiredRingChunk, { status: 'ok' }> | undefined {
    if (after.status !== 'stable') {
        recordAcquirePredicate(diagnostic, diagnostic?.after?.predicate ?? null);
        return after;
    }
    recordAcquireAfter(diagnostic, after.sampleCount);
    const afterAvailable = after.sampleCount - readFrom;
    if (afterAvailable < 0) {
        recordAcquirePredicate(diagnostic, 'after.sampleCount - readFrom < 0');
        return { status: 'protocol-error' };
    }
    if (afterAvailable > ringSize) {
        return { status: 'overrun', currentWrite: after.sampleCount };
    }
    if (
        after.sequence !== before.sequence ||
        after.sampleCount !== before.sampleCount ||
        after.sampleZeroContextFrame !== before.sampleZeroContextFrame
    ) {
        return { status: 'retry' };
    }
    return undefined;
}
