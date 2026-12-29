/**
 * Telemetry SAB Allocator — manages a single SharedArrayBuffer for all plugin telemetry.
 *
 * Each plugin instance gets a fixed-size slot in the SAB. AudioWorkletProcessors write
 * scalar telemetry directly into their slot — no structured clones, no IPC overhead.
 * The main thread polls from the same memory at rAF/setInterval intervals.
 *
 * Usage:
 *   const slot = telemetryAllocator.allocateSlot();
 *   // send { type: INIT_SAB_MESSAGE_TYPE, sab: slot.sab, byteOffset: slot.byteOffset }
 *   // (from `#/infra/audioWorklet/workletPortMessages`) to the worklet port
 *   // read slot.view[GRINDER_IDX.inputDb] in your poll loop
 *   telemetryAllocator.releaseSlot(slot.byteOffset); // on device removal
 */

import { logger } from '#/infra/logger/appLogger';

/** Scalars reserved per plugin slot — sized for the largest telemetry set (Proof: 25 fields). */
export const FLOATS_PER_SLOT = 32;

/**
 * Index of the per-slot seqlock generation counter, read/written via Atomics on
 * {@link TelemetrySlot.seqView}. It is the last slot index (31), past every
 * field map (Proof's highest field is 24), so it never overlaps telemetry data.
 *
 * A writer (worklet) bumps it to an odd value before publishing the float
 * fields and to the next even value after; a reader samples it before and after
 * its field read and retries while it is odd or changed, so a poll never mixes
 * fields from two different writes (a torn snapshot — e.g. tap0 from a new block
 * with tap5 from the old).
 */
export const TELEMETRY_SEQ_IDX = FLOATS_PER_SLOT - 1;

const MAX_SLOTS = 64;
const BYTES_PER_SLOT = FLOATS_PER_SLOT * Float32Array.BYTES_PER_ELEMENT;

// ── Field index maps ─────────────────────────────────────────────────────────
// These MUST match the write order in each AudioWorkletProcessor.

export const GRINDER_IDX = Object.freeze({
    inputDb: 0,
    preampDb: 1,
    powerAmpDb: 2,
    outputDb: 3,
    gateOpen: 4,
    gateEnvelopeDb: 5,
    sagVoltage: 6,
    latency: 7,
    neuralCpuPercent: 8,
    neuralWarmupProgress: 9,
});

/**
 * Bacteria telemetry slot layout. The 6 band level scalars immediately
 * follow the fixed header so the worklet can blit them with a single
 * `.set(Float32Array)` copy from the Rust engine's `band_levels` array.
 */
export const BACTERIA_BAND_COUNT = 6;
export const BACTERIA_IDX = Object.freeze({
    inputDb: 0,
    outputDb: 1,
    latency: 2,
    bandLevelsBase: 3,
});

export const GLUTEN_IDX = Object.freeze({
    grDb: 0,
    inputDb: 1,
    outputDb: 2,
    crest: 3,
    phaseCorr: 4,
    latency: 5,
});

/**
 * Crust telemetry slot layout. `truePeakExceeded` is published as a float
 * because the slot is a `Float32Array`; the reader turns it back into a boolean.
 */
export const CRUST_IDX = Object.freeze({
    grDb: 0,
    inputDb: 1,
    outputDb: 2,
    lufsIntegrated: 3,
    lufsShortTerm: 4,
    lufsMomentary: 5,
    lra: 6,
    truePeakMax: 7,
    truePeakExceeded: 8,
    latency: 9,
});

/**
 * Scoring slot layout. `active` (0/1) then the mono pitch fields — noteName is
 * derived from noteIndex on the main thread — then the polyphonic string
 * tracker's per-string readings.
 *
 * `polyCount` is how many strings the tracker currently holds (0 = tracker off
 * or not configured). From {@link SCORING_IDX.polyBase} sit
 * {@link SCORING_POLY_STRING_COUNT} triplets of (active 0/1, cents,
 * confidence), one per string slot. The tracker indexes strings low-to-high
 * (E2 first for the guitar set), and the panel labels by that same index.
 *
 * Six triplets fit the pooled slot: polyBase 8 + 18 fields ends at 26, well
 * below the seqlock counter at 31. The Rust tracker's MAX_STRINGS is 8, but
 * only the 6-string guitar and 4-string bass sets exist; if a set ever exceeds
 * the published count the worklet caps what it writes and this layout must
 * grow with it.
 */
export const SCORING_IDX = Object.freeze({
    active: 0,
    frequency: 1,
    cents: 2,
    confidence: 3,
    noteIndex: 4,
    octave: 5,
    midiNote: 6,
    polyCount: 7,
    polyBase: 8,
});

/** Per-string triplets the Scoring slot publishes (the guitar set's size). */
export const SCORING_POLY_STRING_COUNT = 6;

export const PROOF_IDX = Object.freeze({
    inputLufs: 0,
    outputLufs: 1,
    outputStLufs: 2,
    integratedLufs: 3,
    truePeakDb: 4,
    lra: 5,
    correlation: 6,
    limiterGrDb: 7,
    dynGr0: 8,
    dynGr1: 9,
    dynGr2: 10,
    dynGr3: 11,
    tap0PeakL: 12,
    tap0PeakR: 13,
    tap1PeakL: 14,
    tap1PeakR: 15,
    tap2PeakL: 16,
    tap2PeakR: 17,
    tap3PeakL: 18,
    tap3PeakR: 19,
    tap4PeakL: 20,
    tap4PeakR: 21,
    tap5PeakL: 22,
    tap5PeakR: 23,
    latency: 24,
});

export const CRUMBS_IDX = Object.freeze({
    activeVoices: 0,
    peakLeft: 1,
    peakRight: 2,
});

export const TOASTER_IDX = Object.freeze({
    lifecycle: 0,
});

// ── Wide slot layout: Fermenter ──────────────────────────────────────────────
//
// Fermenter's telemetry is a 128-sample oscilloscope waveform plus two peak
// scalars — 130 floats, which does not fit the pooled 32-float slot. It gets a
// dedicated SharedArrayBuffer (see {@link createWideTelemetrySlot}) laid out as
// a *superset* of the pooled slot rather than a new shape: floats 0..30 are the
// same scalar header any slot has, {@link TELEMETRY_SEQ_IDX} (31) carries the
// seqlock generation exactly as it does in every other telemetry SAB, and the
// waveform follows it. Keeping the counter at one fixed index for every
// telemetry SAB in the engine is what lets the worklet-side writer
// (worklets/telemetrySeqlock.ts) and {@link createTelemetryReader} be shared
// verbatim instead of forked per layout — the scalar indices 2..30 are unused
// headroom, not padding hiding a different protocol.

/** Oscilloscope samples Fermenter publishes per telemetry block. */
export const FERMENTER_SCOPE_SAMPLES = 128;

export const FERMENTER_IDX = Object.freeze({
    peakL: 0,
    peakR: 1,
    lifecycle: 2,
    activeVoices: 3,
    /** First waveform sample — immediately past the seqlock counter. */
    scopeBase: FLOATS_PER_SLOT,
});

/** Total floats in a Fermenter telemetry SAB: scalar header + counter + waveform. */
export const FERMENTER_SLOT_FLOATS = FLOATS_PER_SLOT + FERMENTER_SCOPE_SAMPLES;

export type TelemetrySlot = {
    sab: SharedArrayBuffer;
    byteOffset: number;
    view: Float32Array;
    /**
     * Int32 view over the same slot bytes, used with Atomics on
     * {@link TELEMETRY_SEQ_IDX} for the seqlock. Float32 and Int32 share a 4-byte
     * stride, so this index aligns 1:1 with the Float32 `view` indices.
     */
    seqView: Int32Array;
};

// ── Seqlock reader ───────────────────────────────────────────────────────────

/**
 * Bound the seqlock retry so a misbehaving or stalled writer can never hang a
 * main-thread poll. At the 16 ms / rAF poll rates the nodes use, a snapshot that
 * loses this many races in a row is pathological, not routine.
 */
export const TELEMETRY_SEQ_MAX_RETRIES = 8;

export type CreateTelemetryReaderInput<TSnapshot> = {
    /** The device's telemetry slot — supplies both the float view and the counter. */
    slot: TelemetrySlot;
    /**
     * Projects the raw slot floats into the device's snapshot shape. Called once
     * per attempt, so it must be pure — no side effects the retry would repeat.
     */
    project: (view: Float32Array) => TSnapshot;
};

type ValidatedTelemetrySnapshot<TSnapshot> = {
    snapshot: TSnapshot;
    /** The settled (even) generation the snapshot was validated against. */
    generation: number;
};

/**
 * One bounded seqlock read: returns the projected snapshot with the even
 * generation it validated against, or `null` when the retry budget is spent
 * without a clean read.
 */
function sampleTelemetrySnapshot<TSnapshot>(
    slot: TelemetrySlot,
    project: (view: Float32Array) => TSnapshot
): ValidatedTelemetrySnapshot<TSnapshot> | null {
    const { view, seqView } = slot;
    for (let attempt = 0; attempt <= TELEMETRY_SEQ_MAX_RETRIES; attempt++) {
        const before = Atomics.load(seqView, TELEMETRY_SEQ_IDX);
        const snapshot = project(view);
        const after = Atomics.load(seqView, TELEMETRY_SEQ_IDX);
        if (before === after && (before & 1) === 0) {
            return { snapshot, generation: before };
        }
    }
    return null;
}

/**
 * Build the torn-free reader for one device slot (audit RT-2).
 *
 * The worklet publishes its fields under a generation counter (odd while
 * writing, even when settled — see worklets/telemetrySeqlock.ts). Each read
 * samples the counter before and after the projection and retries while it is
 * odd or moved, so a poll landing mid-write never mixes fields from two blocks.
 *
 * **Guarantee: a torn snapshot is never returned, in any case.** When the retry
 * budget runs out — a writer stalled or died with the counter stuck odd — the
 * reader returns the last snapshot that *passed* validation rather than the
 * projection that just failed it. Stale-but-consistent is the right failure
 * mode for a meter; handing the UI permanently torn cross-field data is not.
 * Before anything has validated, it returns the projection of a zeroed slot —
 * exactly what a freshly-allocated, never-written slot reads as, which is a
 * single consistent generation by construction.
 *
 * The retained snapshot is one value held in this closure, so it cannot grow
 * and it dies with the reader. Readers are built per node from that node's own
 * slot, and `allocateSlot()` mints fresh views every time, so a recycled slot
 * index can never inherit the previous tenant's cached snapshot.
 */
export function createTelemetryReader<TSnapshot>({
    slot,
    project,
}: CreateTelemetryReaderInput<TSnapshot>): () => TSnapshot {
    const { view } = slot;
    // Built once, here on the main thread, so no poll ever allocates it. Sized
    // from the slot's own view so a wide layout (Fermenter) zero-projects its
    // whole payload, not just the first FLOATS_PER_SLOT of it.
    let lastConsistent = project(new Float32Array(view.length));

    return (): TSnapshot => {
        const sample = sampleTelemetrySnapshot(slot, project);
        if (sample) {
            lastConsistent = sample.snapshot;
            return sample.snapshot;
        }
        // Budget spent without a clean read. The last projection failed
        // validation, so it may be torn — discard it and hand back the newest
        // snapshot known to be internally consistent. The next poll
        // (16 ms / one frame) retries from scratch.
        return lastConsistent;
    };
}

/**
 * Build a telemetry reader for a measurement with no meaningful prior value:
 * it returns `null` until a read validates a snapshot from a nonzero, even
 * generation, then keeps serving the last validated snapshot on retry
 * exhaustion exactly like {@link createTelemetryReader}.
 *
 * A freshly allocated slot is zero-filled with generation 0 — even, so
 * {@link createTelemetryReader} accepts its projection as a valid snapshot.
 * For a meter whose zero is a reading (0.0 LUFS, 0.0 dBTP — an overshoot),
 * that zero cannot be told from a real silent snapshot. This reader makes the
 * wait for a publish part of the read, so a first read that starts at a
 * settled generation 2 but loses the race to a writer that opens generation 3
 * and stays odd through the retry budget still returns `null` (nothing was
 * ever validated) rather than a zero seed. The signed counter can wrap through
 * zero after a publish, so zero is accepted once a nonzero generation has
 * validated. A slot belongs to one reader for its lifetime.
 */
export function createSettledTelemetryReader<TSnapshot>({
    slot,
    project,
}: CreateTelemetryReaderInput<TSnapshot>): () => TSnapshot | null {
    let lastValidated: TSnapshot | null = null;
    let hasValidatedPublish = false;

    return (): TSnapshot | null => {
        const sample = sampleTelemetrySnapshot(slot, project);
        if (!sample || (sample.generation === 0 && !hasValidatedPublish)) {
            return lastValidated;
        }
        hasValidatedPublish = true;
        lastValidated = sample.snapshot;
        return sample.snapshot;
    };
}

// ── Allocator ────────────────────────────────────────────────────────────────

class TelemetryAllocator {
    private sab: SharedArrayBuffer | null = null;
    private freeSlots: number[] = [];
    /**
     * Membership set for the free list, so a release can tell "this slot is
     * out" from "this slot is already back".
     *
     * Held beside `freeSlots` rather than replacing it because allocation order
     * matters to nothing and `pop()` is what the existing reuse test pins, but
     * an `indexOf` scan per release would be O(n) on a hot-ish path.
     */
    private freeSlotIndices = new Set<number>();

    private ensureInit(): SharedArrayBuffer {
        if (!this.sab) {
            this.sab = new SharedArrayBuffer(MAX_SLOTS * BYTES_PER_SLOT);
            for (let index = MAX_SLOTS - 1; index >= 0; index--) {
                this.freeSlots.push(index);
                this.freeSlotIndices.add(index);
            }
        }
        return this.sab;
    }

    allocateSlot(): TelemetrySlot | null {
        const sab = this.ensureInit();
        const slotIndex = this.freeSlots.pop();
        if (slotIndex === undefined) {
            logger.warn('[TelemetryAllocator] No free telemetry slots (max 64 active plugins)');
            return null;
        }
        this.freeSlotIndices.delete(slotIndex);
        const byteOffset = slotIndex * BYTES_PER_SLOT;
        const view = new Float32Array(sab, byteOffset, FLOATS_PER_SLOT);
        const seqView = new Int32Array(sab, byteOffset, FLOATS_PER_SLOT);
        view.fill(0);
        return { sab, byteOffset, view, seqView };
    }

    /**
     * Slots currently handed out.
     *
     * Exists so "this render returned the pool to the occupancy it started at"
     * is an assertable property. Before it, `freeSlots` was private with no
     * accessor, so the offline leak this pairs with — every metered device an
     * export builds taking a slot that nothing ever gives back — was invisible
     * to any test and only observable as meters reading zero after roughly
     * sixty-four devices' worth of exports.
     *
     * Reads zero before the first allocation, when the SAB has not been minted
     * yet and nothing is out.
     */
    occupiedSlotCount(): number {
        if (!this.sab) {
            return 0;
        }
        return MAX_SLOTS - this.freeSlots.length;
    }

    /**
     * Return a slot to the pool.
     *
     * **A release of a slot that is already free is refused.** Without the
     * membership check a double release pushed one index onto the free list
     * twice and the next two allocations handed two devices the same bytes, so
     * each overwrote the other's telemetry. That was unreachable while nothing
     * called `destroy()`; the offline render teardown is the second caller that
     * makes it reachable, so the check lands with it.
     *
     * A byte offset that never named a pool slot — a wide slot's `0`, a
     * negative, a non-stride value — is ignored, as before.
     */
    releaseSlot(byteOffset: number): void {
        const slotIndex = byteOffset / BYTES_PER_SLOT;
        if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= MAX_SLOTS) {
            return;
        }
        if (this.freeSlotIndices.has(slotIndex)) {
            return;
        }
        this.freeSlots.push(slotIndex);
        this.freeSlotIndices.add(slotIndex);
    }
}

export const telemetryAllocator = new TelemetryAllocator();

export type CreateWideTelemetrySlotInput = {
    /** Total floats in the layout. Must exceed {@link TELEMETRY_SEQ_IDX}. */
    floats: number;
    /** Device name, for the diagnostic thrown when the layout is too small. */
    deviceName: string;
};

/**
 * Mint a standalone telemetry SAB for a device whose payload does not fit the
 * pooled {@link FLOATS_PER_SLOT} slot (today: Fermenter's 128-sample scope).
 *
 * It is deliberately NOT part of the 64-slot pool: the pool's slot stride is
 * what makes `releaseSlot(byteOffset)` reversible, and a wide buffer has no
 * index in it. A wide slot is owned outright by its node and reclaimed by GC
 * when the node drops it — never pass its `byteOffset` (always 0) to
 * `releaseSlot`, which would free pool slot 0 out from under its real tenant.
 *
 * The returned shape is an ordinary {@link TelemetrySlot}, so the shared
 * seqlock reader and the worklet-side writer work on it unchanged.
 */
export function createWideTelemetrySlot({ floats, deviceName }: CreateWideTelemetrySlotInput): TelemetrySlot | null {
    if (floats <= TELEMETRY_SEQ_IDX) {
        logger.warn(
            `[TelemetryAllocator] ${deviceName} wide slot of ${String(floats)} floats cannot hold the seqlock counter at index ${String(TELEMETRY_SEQ_IDX)}`
        );
        return null;
    }
    if (typeof SharedArrayBuffer === 'undefined') {
        // Not cross-origin-isolated. Fermenter's audio path does not depend on
        // the slot, so the caller degrades to a flat scope rather than failing
        // the device — see createFermenterNode.
        return null;
    }
    const sab = new SharedArrayBuffer(floats * Float32Array.BYTES_PER_ELEMENT);
    return {
        sab,
        byteOffset: 0,
        view: new Float32Array(sab, 0, floats),
        seqView: new Int32Array(sab, 0, floats),
    };
}
