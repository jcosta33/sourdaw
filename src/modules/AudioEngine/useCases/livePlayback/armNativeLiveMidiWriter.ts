/**
 * Open a pass of live MIDI over the span the session is playing (#3892).
 *
 * A looping pass projects the whole region but only admits a capacity-bounded
 * window ahead of the entry position, including the region head when that
 * window crosses the seam. The native store replays retained entries, while
 * the pump clears spent trail and replenishes missing upcoming entries.
 * Each admitted on reserves its real off even beyond that horizon: a later
 * rewrite must remove an off for the native engine to record release debt.
 *
 * ── Clear all, then schedule, in one batch ────────────────────────────────
 *
 * `clear-midi 0..null` wipes every store this pass names, and this pass is
 * refilled to the horizon in the same batch: a batch is one visibility, so a
 * clear split from the notes that replace it would land first and release a
 * note the rewrite only meant to move ({@link AudioGraphScheduleMidiCommand}).
 *
 * A store the outgoing pass named that this one drops is recorded in
 * `nativeLiveMidiWriter.owedClears`, sent in its own batch ahead of this one
 * ({@link settleOwedMidiClears}), and retried by every later arm until the
 * engine takes it or the chain record drops the device.
 */

import { type Track } from '#/modules/Arrangement/stores';

import { applyMidiBatch } from './applyMidiBatch';
import { buildNativeLiveMidiPass } from './buildNativeLiveMidiPass';
import { loopRegionOfPassEnteredAt } from './loopRegionOfPassEnteredAt';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import { recordAbandonedMidiTargets } from './recordAbandonedMidiTargets';
import { reportNativeLiveMidiExclusions } from './reportNativeLiveMidiExclusions';
import { settleOwedMidiClears } from './settleOwedMidiClears';
import { watchNativeLiveMidiEdits } from './watchNativeLiveMidiEdits';

export type ArmNativeLiveMidiWriterInput = Readonly<{
    /** The strips the session's topology built — the only ones a note may address. */
    stripTracks: readonly Track[];
    /**
     * The instances the native engine currently owns, from {@link readAttachedEngineInstanceIds}.
     */
    attachedInstanceIds: ReadonlySet<string>;
    /**
     * The strips the topology batch built with `contributesAudio: true`.
     */
    carriedStripIds: ReadonlySet<string>;
    /** The frame grid this session's notes are placed on. */
    sampleRate: number;
    /** Where this pass begins, on the engine clock. */
    positionSeconds: number;
    /** Wrap count that opened the ongoing loop pass, preserved across in-place re-arms. */
    entryLoopWraps?: number | null;
    /** Current engine wrap count for an in-place re-arm inside an ongoing loop pass. */
    loopWraps?: number | null;
}>;

export async function armNativeLiveMidiWriter(input: ArmNativeLiveMidiWriterInput): Promise<void> {
    const loopRegion = loopRegionOfPassEnteredAt(input.positionSeconds, input.sampleRate);
    const { pass, openingBatch, exclusions } = buildNativeLiveMidiPass({
        stripTracks: input.stripTracks,
        attachedInstanceIds: input.attachedInstanceIds,
        carriedStripIds: input.carriedStripIds,
        sampleRate: input.sampleRate,
        positionSeconds: input.positionSeconds,
        loopRegion,
        entryLoopWraps: input.entryLoopWraps,
        loopWraps: input.loopWraps,
    });
    reportNativeLiveMidiExclusions(exclusions);

    nativeLiveMidiWriter.epoch += 1;
    const epoch = nativeLiveMidiWriter.epoch;
    nativeLiveMidiWriter.pendingRearm = false;
    recordAbandonedMidiTargets(nativeLiveMidiWriter.pass?.targets ?? [], pass.targets);
    nativeLiveMidiWriter.pass = pass;
    watchNativeLiveMidiEdits();
    nativeLiveMidiWriter.inFlightEpoch = epoch;
    try {
        await settleOwedMidiClears(epoch);

        if (nativeLiveMidiWriter.epoch !== epoch || nativeLiveMidiWriter.loopBatchInFlight) {
            return;
        }

        await applyMidiBatch({ pass, batch: openingBatch, epoch });
    } finally {
        if (nativeLiveMidiWriter.inFlightEpoch === epoch) {
            nativeLiveMidiWriter.inFlightEpoch = null;
        }
    }
}
