import { type LoopAudioScheduleLifetime } from '../../models/LoopAudioScheduleLifetime';
import { type SourceWithFade } from '../../models/SourceWithFade';
import { type TempoChange } from '../../stores/tempoMapStore';
import { scheduledAudioPartKeys } from '../scheduling/scheduledAudioPartKeys';

import { cutSource } from './cutSource';

/** The scheduler retains this capture's lifecycle, never its implementation state. */
export type AutomaticPunchCapture = {
    readonly outBeat: number;
    readonly read: () =>
        | { status: 'retired' | 'pending' }
        | { status: 'open'; startContextSeconds: number }
        | {
              status: 'bounded';
              startContextSeconds: number;
              ending: {
                  contextSeconds: number;
                  beatAtContextSeconds: (seconds: number) => number;
                  midiPosition: { beat: number; passIndex: number };
              };
          };
    readonly ready: () => boolean;
    readonly dispose: () => void;
};

/**
 * Stop every source in the pool through its optional fade, and drop the
 * references.
 *
 * Without `stopAtTime` the sources stop one 5 ms ramp after the current clock —
 * the teardown semantic, applied to every source whatever its compensation,
 * because a teardown owes nothing past the clock. With it, the sources are
 * fenced at that audio instant with the ramp ending there: the scheduled loop
 * wrap (#4656) fires before the playhead reaches loopEnd, so the sources that
 * must not sound past the seam (the whole-arrangement frozen-track buffers) are
 * cut sample-accurately at the seam instead of a grain after it. A time already
 * behind the clock degrades to an immediate stop. An already-stopped node is
 * skipped silently.
 *
 * Each source's fence is the seam plus that source's own compensation
 * (#4784): loop-end material on a compensated track is scheduled its
 * compensation late, so it is still due for that long past the seam — cutting
 * every source at the seam itself silences the last `compensation` seconds of
 * the loop. A source without a recorded compensation — MIDI, metronome, or
 * anything scheduled on the plain clock — fences at the seam unchanged.
 *
 * A fence whose instant is still ahead is kept referenced on the session's
 * pending-fence list, because the pool is emptied either way and nothing else
 * holds the source: a teardown firing inside the fence window must still be
 * able to cut the spared tail, which it does with the same immediate semantic.
 * Entries whose instant has passed name sources that already stopped
 * themselves and are dropped.
 */
export function stopActiveSources(sources: AudioBufferSourceNode[], ctx: BaseAudioContext, stopAtTime?: number): void {
    const now = ctx.currentTime;
    for (const src of sources as SourceWithFade[]) {
        const stopAt =
            stopAtTime === undefined ? now + 0.005 : Math.max(stopAtTime + (src.compensationSeconds ?? 0), now);
        cutSource(src, ctx, stopAt);
        if (stopAtTime !== undefined && stopAt > now) {
            schedulerSession.pendingFences.push({ source: src, stopAt });
        }
    }
    sources.length = 0;
    if (stopAtTime === undefined) {
        for (const fence of schedulerSession.pendingFences) {
            if (fence.stopAt > now) {
                cutSource(fence.source, ctx);
            }
        }
        schedulerSession.pendingFences.length = 0;
        return;
    }
    schedulerSession.pendingFences = schedulerSession.pendingFences.filter((fence) => fence.stopAt > now);
}

// §28.1 / §107.1 — Coalesce scheduler mutables into a single holder so
// the active playback session lives behind one handle. Mutation is still
// only done from within the playheadScheduler lifecycle files; the holder
// object prevents importers from rebinding any of these via `export let`.
export const schedulerSession = {
    worker: null as Worker | null,
    loopAudioSchedule: null as LoopAudioScheduleLifetime | null,
    lastTickTime: 0,
    accumulatedPosition: 0,
    lastScheduledBeat: -1,
    scheduledAudioClips: new Set<string>(),
    clearScheduledAudioClips(): void {
        this.scheduledAudioClips.clear();
        scheduledAudioPartKeys.clearScheduledPartMetadata(this.scheduledAudioClips);
    },
    scheduledFrozenTracks: new Set<string>(),
    activeAudioSources: [] as AudioBufferSourceNode[],
    // Loop-seam fences whose stop instant is still ahead of the clock (#4784).
    // The fence empties the source pool, so this list is the only reference to
    // the spared tails; a teardown firing inside the window cuts them from here
    // (`stopActiveSources` without a stop time). Entries are dropped once their
    // instant passes and the sources have stopped themselves.
    pendingFences: [] as Array<{ source: SourceWithFade; stopAt: number }>,
    punchRecordingActive: false,
    automaticPunch: null as AutomaticPunchCapture | null,
    onStopRequested: null as (() => void) | null,
    /** Observe a terminal audio pass on the audible carrier before capture readers detach. */
    observeNativeRecordingClock: null as (() => boolean) | null,
    // Re-entrancy guard. `tick` is async and awaits the Yeast Worker round-trip
    // (scheduleMidiNotes); if that awaited work outruns the fixed worker interval
    // (`scheduleGrainMs`, default 10ms), the next worker message would start a
    // second `tick` while the first is still suspended, and both would mutate the
    // shared session mutables (accumulatedPosition, lastScheduledBeat, the dedup
    // Sets, playheadPositionRef) concurrently. The flag makes overlapping worker
    // ticks no-op until the in-flight tick resolves.
    tickInFlight: false,
    // Every start/stop/dispose creates a new scheduler generation. A suspended
    // async tick may still resume after its worker is terminated, so post-await
    // work must prove it belongs to the live generation before it schedules.
    generation: 0,
    // Semantic timeline identity is deliberately independent of async work
    // cancellation. Loop wraps and jumps advance this without cancelling the
    // live scheduler generation; restarts/replacements advance both.
    discontinuityEpoch: 0,
    previewRelocationEpoch: 0,
    /** Timing in force when the scheduler committed the anchor for programme. */
    browserPreviewClock: null as {
        relocationEpoch: number;
        loop: { start: number; end: number } | null;
        tempo: number;
        tempoChanges: readonly TempoChange[] | null;
    } | null,
    /** The armed Library preview rechecks its carrier and playback continuity. */
    observeTempoPreviewClock: null as (() => void) | null,
    // Last-seen tempo-map identity and loop-region signature. A mid-playback edit
    // to either changes the beat→time alignment of already-scheduled clips, but
    // the dedup Set would keep them suppressed; we detect the change and invalidate.
    lastTempoMapChanges: null as TempoChange[] | null,
    lastLoopSignature: '',
    // The loop seam the scheduler has scheduled but the playhead has not
    // reached yet (#4656): the audio instant both passes pivot on, plus where
    // the dying pass — the one still audible — stood when the seam tick ran.
    // While set and `seamAudioTime` is still ahead of the clock, the published
    // position integrates the dying pass forward from that anchor instead of
    // showing the incoming pass's negative-phase integration (see
    // startPlayheadScheduler).
    pendingSeam: null as {
        seamAudioTime: number;
        destinationBeat: number;
        endBeat: number;
        /** Song time from the map that emitted this seam, retained until it sounds. */
        destinationSongSeconds?: number;
        anchorAudioTime: number;
        anchorPosition: number;
        stagedAudioClipIds?: Set<string>;
    } | null,
    // The audio-clock instant the most recent loop wrap pivoted on (#4784), or
    // `null` when no wrap has happened in this session. For one compensation
    // window after it, the audio a compensated track is fed is still the dying
    // pass's tail — the compensated device read maps back across the region
    // onto it (applyAutomation). Cleared by a tempo-map or loop-region edit
    // (whose teardown cuts the tail) and by every new scheduler session.
    lastLoopSeamAudioTime: null as number | null,
    // Initial emissions still preparing, across every scheduler session. A
    // refused punch-in start retires its provisional clip with a store write,
    // and that write breaks the programme witness of whichever emission is
    // preparing, not only its own session's: a Play pressed after a Pause can
    // be preparing while the paused session's start is refused (#5998).
    pendingInitialEmissions: new Set<symbol>(),
    // Retirements held until no initial emission is preparing. Each decides
    // whether it still owns its capture when it runs, not when it was queued.
    deferredStartRetirements: [] as Array<() => void>,
};
