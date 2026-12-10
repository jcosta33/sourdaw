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
export function acquireRingChunk(
    ring: Float32Array,
    control: Int32Array,
    readFrom: number,
    maxSamples = ring.length,
    diagnostic?: RecordingAcquireDiagnostic
): AcquiredRingChunk {
    if (!isRecordingSampleCount(readFrom) || ring.length === 0) {
        if (diagnostic) diagnostic.predicate = '!isRecordingSampleCount(readFrom) || ring.length === 0';
        return { status: 'protocol-error' };
    }

    if (diagnostic) diagnostic.stage = 'before-copy';
    const before = readRecordingPublication(control, diagnostic?.before);
    if (before.status !== 'stable') {
        if (diagnostic) diagnostic.predicate = diagnostic.before.predicate;
        return before;
    }
    if (diagnostic) diagnostic.beforeCount = before.sampleCount;
    const pending = before.sampleCount - readFrom;
    if (pending < 0) {
        if (diagnostic) diagnostic.predicate = 'before.sampleCount - readFrom < 0';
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

    if (diagnostic) {
        diagnostic.stage = 'after-copy';
        diagnostic.after = { snapshot: null, predicate: null };
    }
    const confirmation = confirmCopy(
        before,
        readRecordingPublication(control, diagnostic?.after ?? undefined),
        readFrom,
        ringSize,
        diagnostic
    );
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
    readFrom: number,
    ringSize: number,
    diagnostic?: RecordingAcquireDiagnostic
): Exclude<AcquiredRingChunk, { status: 'ok' }> | undefined {
    if (after.status !== 'stable') {
        if (diagnostic) diagnostic.predicate = diagnostic.after?.predicate ?? null;
        return after;
    }
    if (diagnostic) diagnostic.afterCount = after.sampleCount;
    const afterAvailable = after.sampleCount - readFrom;
    if (afterAvailable < 0) {
        if (diagnostic) diagnostic.predicate = 'after.sampleCount - readFrom < 0';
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
