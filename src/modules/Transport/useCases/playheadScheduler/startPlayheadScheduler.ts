import { logger } from '#/infra/logger/appLogger';
import { readLastObservationSequence } from '#/infra/ordering/observationSequence';
import { trackStore, takeLaneStore, activeRecordingRef } from '#/modules/Arrangement/stores';
import {
    startRecording,
    captureRecordingCommitRetirement,
    updateClip,
    discardRecording,
    commitRecording,
    stageRecordingTake,
    observeRecordingPassEntry,
} from '#/modules/Arrangement/useCases';
import {
    stopAllScheduled,
    startAudioRecording,
    getAudioContext,
    createNativeRecordingCaptureClock,
    getCompensationDelay,
    readAudioEngine,
    scheduleAdjustmentLayers,
    cacheAudioBuffer,
    refreshSidechainAlignment,
} from '#/modules/AudioEngine/useCases';
import { startAutomationRecording, applyModulation, applyModulationToEngine } from '#/modules/Automation/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { BEAT_EPSILON, getTempoAtBeat, secondsBetweenBeats } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';
import { updateTransportState } from '../../repositories/transport/updateTransportState';
import { playheadClockRef, releasePlayheadClockHold } from '../../stores/playheadClockRef';
import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { soundedLoopSeamRef } from '../../stores/soundedLoopSeamRef';
import { tempoMapStore, type TempoChange } from '../../stores/tempoMapStore';
import { transportStore } from '../../stores/transportStore';
import { evaluateFollowActions } from '../evaluateFollowActions';
import {
    appliedAutomationBases,
    appliedAutomationWriteSequences,
} from '../scheduling/applyAutomation/appliedAutomationBases';
import { applyAutomation } from '../scheduling/applyAutomation/applyAutomation';
import { applyVcaGains } from '../scheduling/applyAutomation/applyVcaGains';
import { deviceReadBeatByTrack } from '../scheduling/applyAutomation/deviceReadBeatByTrack';
import { discardStaleStoredMoves } from '../scheduling/discardStaleStoredMoves';
import { forgetHeldNoteExpression } from '../scheduling/forgetHeldNoteExpression';
import { resetMetronomeBeat } from '../scheduling/resetMetronomeBeat';
import { scheduleAudioClips } from '../scheduling/scheduleAudioClips';
import { scheduleMetronome } from '../scheduling/scheduleMetronome';
import { scheduleMidiNotes } from '../scheduling/scheduleMidiNotes';
import { commitRecoveredAudioRecording } from '../transportControls/commitRecoveredAudioRecording';
import { createAutomaticPunchEnding } from '../transportControls/createAutomaticPunchEnding';
import { createRecordingCaptureClocks } from '../transportControls/createRecordingCaptureClocks';
import { isTakeTargetTrack } from '../transportControls/isTakeTargetTrack';
import { panicYeastRuntime } from '../transportControls/panicYeastRuntime';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { advancePreviewRelocationEpoch } from './advancePreviewRelocationEpoch';
import { advanceSchedulerDiscontinuityEpoch } from './advanceSchedulerDiscontinuityEpoch';
import { beatAtSecondsFromAnchor } from './beatAtSecondsFromAnchor';
import { closeAutomaticPunch } from './closeAutomaticPunch';
import { createLoopAudioSchedule } from './createLoopAudioSchedule';
import { createNativeRecordingPassClock } from './createNativeRecordingPassClock';
import { disposePlayheadScheduler } from './disposePlayheadScheduler';
import { initialEmissionRetirements } from './initialEmissionRetirements';
import { nativeRecordingEntry } from './nativeRecordingEntry';
import { opensPunchIn } from './opensPunchIn';
import { type PreparedInitialBrowserPlayback } from './prepareInitialBrowserPlayback';
import {
    INITIAL_HIGH_WATER_OFFSET_BEATS,
    projectLoopSeamWindow,
    SCHEDULE_AHEAD_SECONDS,
} from './projectLoopSeamWindow';
import { readNativeEngineCursorBeats } from './readNativeEngineCursorBeats';
import { retireSupersededMidiMedia } from './retireSupersededMidiMedia';
import { schedulerLookAheadBeats } from './schedulerLookAheadBeats';
import { schedulerSession, stopActiveSources } from './schedulerSession';
import { schedulerTimingDiagnostics } from './schedulerTimingDiagnostics';

import type { LiveYeastIteration } from '../scheduling/processLiveYeastTrackBlock';
import type { SchedulerCancellation } from '../scheduling/schedulerCancellation';

function loopSignatureOf(state: { isLooping: boolean; loopStart: number; loopEnd: number }): string {
    return `${state.isLooping ? 1 : 0}:${state.loopStart}:${state.loopEnd}`;
}

function positiveModulo(value: number, divisor: number): number {
    return ((value % divisor) + divisor) % divisor;
}

function haveSameTempoChanges(left: readonly TempoChange[], right: readonly TempoChange[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index++) {
        const previous = left[index];
        const current = right[index];
        if (
            !previous ||
            !current ||
            previous.id !== current.id ||
            previous.beat !== current.beat ||
            previous.tempo !== current.tempo ||
            previous.curve !== current.curve
        ) {
            return false;
        }
    }
    return true;
}

/**
 * #4656 — one loop seam, detected while the look-ahead horizon crosses loopEnd
 * and scheduled ahead of the audio clock instead of after the playhead has
 * passed it. The tick emits two windows: the dying pass's remainder (clipped
 * at the loop end) and the incoming pass's opening window at audio times
 * continuing from the seam instant, so the loop-start downbeat is requested
 * before it is due and nothing past loopEnd is ever scheduled while looping.
 */
type LoopSeamEmission = {
    /** The audio-clock instant both passes pivot on. */
    seamAudioTime: number;
    /** The dying pass's position at `now`; emits its remaining window. */
    passPosition: number;
    /** The dying pass's scheduling high-water mark; its window opens there. */
    passHighWater: number;
    /** Half-open end of the dying pass's window, at the loop end. */
    passUpTo: number;
    /** Half-open end of the incoming pass's window, on its own beats. */
    wrappedUpTo: number;
    /**
     * The dying pass is the one a late wrap opened at `loopStart` this tick:
     * its window is a relocation and its punch scan opens at `loopStart`.
     */
    afterLateWrap: boolean;
};

type SchedulerWorkerTick = {
    type: 'tick';
    generation: number;
    sequence: number;
    scheduledAtMs: number;
    sentAtMs: number;
};

// Window and Worker timestamps share the High Resolution Time monotonic clock,
// but browser privacy quantization can round two adjacent reads differently.
// One millisecond is well below the scheduler grain while still rejecting
// genuinely future-dated messages.
const CLOCK_PRECISION_TOLERANCE_MS = 1;

function highResolutionEpochMs(): number {
    return performance.timeOrigin + performance.now();
}

function isSchedulerWorkerTick(value: unknown, receivedAtMs: number): value is SchedulerWorkerTick {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    return (
        'type' in value &&
        value.type === 'tick' &&
        'generation' in value &&
        typeof value.generation === 'number' &&
        Number.isSafeInteger(value.generation) &&
        value.generation > 0 &&
        'sequence' in value &&
        typeof value.sequence === 'number' &&
        Number.isSafeInteger(value.sequence) &&
        value.sequence > 0 &&
        'scheduledAtMs' in value &&
        typeof value.scheduledAtMs === 'number' &&
        Number.isFinite(value.scheduledAtMs) &&
        'sentAtMs' in value &&
        typeof value.sentAtMs === 'number' &&
        Number.isFinite(value.sentAtMs) &&
        value.sentAtMs >= value.scheduledAtMs &&
        value.sentAtMs <= receivedAtMs + CLOCK_PRECISION_TOLERANCE_MS
    );
}

/**
 * How far behind the live position the MIDI high-water mark is rewound when a
 * window has to be re-emitted. The normal gate is the half-open interval
 * `[lastScheduledBeat, scheduleUpTo)`. Rewinding by this amount also re-opens
 * notes infinitesimally before the live position after their scheduled voices
 * have been stopped.
 *
 * Only the tempo/loop-edit re-emit uses it. The loop-wrap and follow-action
 * paths are relocations, not re-emissions: they anchor on the destination beat
 * itself (`loopStart`, `jumpToPosition`) because the gate is already inclusive
 * there, and an extra nudge below would emit the destination twice.
 */
const REEMIT_EPSILON_BEATS = 0.0001;

function resolveClosedMidiPassIndex(boundary: { planned?: boolean; laterClosedPasses?: number }): number {
    const countedPasses = playheadWrapCountRef.current - activeRecordingRef.startWrapCount;
    if (boundary.planned) {
        return countedPasses;
    }
    return countedPasses - 1 - (boundary.laterClosedPasses ?? 0);
}

function applyMidiPassIdentity(input: {
    stagedTake: Parameters<typeof stageRecordingTake>[0];
    lane:
        | { takes: readonly { id: string; clipId: string; sourceOffsetBeats?: number; recordingPassIndex?: number }[] }
        | undefined;
    clipId: string;
    passIndex: number;
    boundary: { planned?: boolean; laterClosedPasses?: number };
}): void {
    input.stagedTake.recordingPassIndex = input.passIndex;
    // MIDI wraps stage only after the pass closes (at the sounded seam,
    // a late wrap, or a jump), so the wrap count names the closed pass
    // less any later passes closed on the same tick. If a pass take
    // already exists for that index, retime it instead of doubling it.
    // A late wrap that crossed several seams counted them all before
    // staging its passes in order, so the earlier ones close the
    // passes before the last counted.
    const closedPassIndex = resolveClosedMidiPassIndex(input.boundary);
    const stagedPassTake = input.lane?.takes.find(
        (take) =>
            take.clipId === input.clipId &&
            take.sourceOffsetBeats !== undefined &&
            take.recordingPassIndex === closedPassIndex
    );
    if (stagedPassTake) {
        input.stagedTake.replacedTakeId = stagedPassTake.id;
        input.stagedTake.recordingPassIndex = closedPassIndex;
    }
}

/**
 * Stage the wrap take for every armed track with a clip that is actively
 * recording. Audio loop wraps stage at the look-ahead horizon (`planned: true`,
 * one seam early) while MIDI loop wraps stage only when a pass closes — at the
 * sounded seam instant, a late wrap, or a jump — so an edit inside the
 * look-ahead never leaves a phantom MIDI pass.
 */
function stageLoopWrapTakes(
    current: TransportState,
    passEndContextSeconds: number,
    boundary: {
        planned?: boolean;
        startBeat?: number;
        endBeat?: number;
        nextPassStartBeat?: number;
        deferredClock?: boolean;
        laterClosedPasses?: number;
    } = {},
    kinds: 'all' | 'audio' | 'midi' = 'all'
): Array<NonNullable<ReturnType<typeof stageRecordingTake>>> {
    const finalizeClocks: Array<NonNullable<ReturnType<typeof stageRecordingTake>>> = [];
    // A punch can open or close inside this tick; its entry snapshot is stale.
    // The owner ref records exactly which clips still cross this boundary.
    const recordingClipIds = new Set(activeRecordingRef.current);
    if (recordingClipIds.size === 0) {
        return finalizeClocks;
    }
    const armedTracks = trackStore.value?.tracks.filter((time) => time.armed) ?? [];
    for (const track of armedTracks) {
        if ((kinds === 'audio' && track.kind !== 'audio') || (kinds === 'midi' && track.kind === 'audio')) {
            continue;
        }
        // The take must reference the clip that is actually recording
        // this pass. A synthesized clipId matches no clip in the
        // store, and comp resolution silently skips a take whose
        // clip lookup fails — so loop-recorded takes never reached
        // the comp at all. One clip records across every pass until
        // stopRecording; each wrap take names that clip.
        const recordingClip = track.clips.find((clip) => recordingClipIds.has(clip.id));
        if (!recordingClip) {
            continue;
        }
        const lane = takeLaneStore.value?.lanes.find((length) => length.trackId === track.id);
        const takeNum = (lane?.takes.length ?? 0) + 1;
        // Each pass needs its own identity inside the one
        // continuously recorded clip: every wrap take names the
        // same clipId and bounds, so without a per-take source
        // offset comp resolution would read the first pass's PCM
        // for every take. The initial take (from `startRecording`)
        // is pass 1 at the clip origin; each take already minted
        // for THIS recording marks one more completed pass.
        //
        // Pass 1's media span depends on where recording began:
        // started before the loop, the run-up precedes it, so pass 1
        // begins `loopStart - clip.startBeat` into the buffer and
        // spans a full loop length; started inside the loop, there
        // is no run-up and the first pass is short — it ends when
        // the playhead wraps at loopEnd, so its media length is
        // `loopEnd - clip.startBeat` and pass 2 begins right after
        // it. Later passes always span the full loop length. The
        // offset stays relative to the clip's media origin, which
        // is why the finalization-time latency shift of
        // `clip.startBeat` cannot invalidate it.
        const priorPassTakes = lane?.takes.filter((take) => recordingClipIds.has(take.clipId)).length ?? 0;
        const passIndex = Math.max(0, priorPassTakes - 1);
        const loopLength = current.loopEnd - current.loopStart;
        const runUpBeats = Math.max(0, current.loopStart - recordingClip.startBeat);
        const startedInsideLoop =
            recordingClip.startBeat > current.loopStart && recordingClip.startBeat < current.loopEnd;
        const firstPassStart = runUpBeats;
        const firstPassLength = startedInsideLoop ? current.loopEnd - recordingClip.startBeat : loopLength;
        const sourceOffsetBeats =
            firstPassStart + (passIndex === 0 ? 0 : firstPassLength + (passIndex - 1) * loopLength);
        // Every wrap take is provisional: the whole recording — audio
        // or MIDI — commits as the one entry its terminal callback (or
        // `stopRecording`) opens rather than one entry per pass.
        const stagedTake: Parameters<typeof stageRecordingTake>[0] = {
            trackId: track.id,
            clipId: recordingClip.id,
            name: `Take ${takeNum}`,
            startBeat: boundary.startBeat ?? current.loopStart,
            endBeat: boundary.endBeat ?? current.loopEnd,
            sourceOffsetBeats,
            plannedPassEnd: boundary.planned,
            nextPassStartBeat: boundary.nextPassStartBeat,
            passEndContextSeconds: boundary.deferredClock ? undefined : passEndContextSeconds,
        };
        if (track.kind === 'midi') {
            applyMidiPassIdentity({ stagedTake, lane, clipId: recordingClip.id, passIndex, boundary });
        }
        const finalizeClock = stageRecordingTake(stagedTake);
        if (boundary.deferredClock && finalizeClock) {
            finalizeClocks.push(finalizeClock);
        }
    }
    return finalizeClocks;
}

export function startPlayheadScheduler(): void;
export function startPlayheadScheduler(
    preparedInitial: PreparedInitialBrowserPlayback,
    onRoll?: (contextSeconds: number, beat: number) => void
): Promise<boolean>;
export function startPlayheadScheduler(
    preparedInitial?: PreparedInitialBrowserPlayback,
    onRoll?: (contextSeconds: number, beat: number) => void
): void | Promise<boolean>;
export function startPlayheadScheduler(
    preparedInitial?: PreparedInitialBrowserPlayback,
    onRoll?: (contextSeconds: number, beat: number) => void
): void | Promise<boolean> {
    const state = transportStore.value;
    if (!state) {
        return undefined;
    }

    if (
        preparedInitial &&
        (!preparedInitial.isCurrent() || schedulerSession.discontinuityEpoch !== preparedInitial.epoch)
    ) {
        return Promise.resolve(false);
    }
    if (!preparedInitial) {
        releasePlayheadClockHold(schedulerSession.generation);
        schedulerSession.generation += 1;
    }
    advanceSchedulerDiscontinuityEpoch();
    const schedulerGeneration = schedulerSession.generation;
    let initialEmissionPending = preparedInitial !== undefined;
    let preparedMidi: Awaited<ReturnType<PreparedInitialBrowserPlayback['prepareMidiWindows']>> = null;
    schedulerSession.tickInFlight = false;
    const cancellation: SchedulerCancellation = {
        generation: schedulerGeneration,
        get discontinuityEpoch() {
            return schedulerSession.discontinuityEpoch;
        },
        isCurrent: () =>
            schedulerSession.generation === schedulerGeneration &&
            transportStore.value?.isPlaying === true &&
            (!initialEmissionPending || (preparedMidi?.isCurrent() ?? preparedInitial?.isCurrent()) === true),
        yeastRouteLineage: preparedInitial?.yeastRouteLineage ?? new Map<string, LiveYeastIteration>(),
    };

    startAutomationRecording();

    const ctx = getAudioContext();
    schedulerSession.loopAudioSchedule?.reset();
    const loopAudioSchedule = createLoopAudioSchedule({ context: ctx, isCurrent: cancellation.isCurrent });
    schedulerSession.loopAudioSchedule = loopAudioSchedule;
    const captureClock = createNativeRecordingPassClock();
    const rootIdentity = captureProjectRootIdentity();
    const idleNativeClock = createNativeRecordingCaptureClock({
        identity: rootIdentity,
        isCurrent: () => captureProjectRootIdentity() === rootIdentity,
    });
    const readCapture = () => recordingLifecycle.readNativeCaptureClock() ?? idleNativeClock.read(ctx);
    schedulerSession.observeNativeRecordingClock = () => {
        const current = transportStore.value;
        return current ? captureClock.observe(current, readCapture(), true) : false;
    };

    // Drop any scheduler state inherited from a previous session before this
    // one starts ticking. A play pressed during pausePlayback's recording-flush
    // window skips the pause teardown (the stale continuation bails when
    // isPlaying flipped back), so without this the dedup Sets would keep the
    // frozen track scheduled in the old session suppressed — silent for the
    // whole new session — while the old frozen source keeps playing out of
    // sync with the restarted playhead. For every caller that came through a
    // full teardown (stop/dispose already cleared these) this is a no-op.
    schedulerSession.scheduledAudioClips.clear();
    schedulerSession.scheduledFrozenTracks.clear();
    schedulerSession.lastLoopSeamAudioTime = null;
    stopActiveSources(schedulerSession.activeAudioSources, ctx);
    // The expression changes the previous playback parked belong to notes that playback started: this one
    // starts none of them, and would post them against whatever sounds at their beats.
    forgetHeldNoteExpression();

    // Browser admission chooses its anchor after the first tick's asynchronous
    // prerequisites. Ordinary scheduling keeps sampling the real audio clock.
    let initialSchedulingAnchor: number | undefined;
    schedulerSession.lastTickTime = ctx.currentTime;
    schedulerSession.accumulatedPosition = state.playheadPosition;
    if (!preparedInitial) {
        playheadClockRef.beat = state.playheadPosition;
        playheadClockRef.audioTimeSeconds = ctx.currentTime;
    }
    playheadPositionRef.current = state.playheadPosition;
    const initialCapture = readCapture();
    captureClock.observe(state, initialCapture);
    if (initialCapture.carrier === 'browser' && activeRecordingRef.current.length > 0) {
        observeRecordingPassEntry(state.playheadPosition, ctx.currentTime, true);
    }
    // A new roll begins at this store position, so its wrap history starts
    // here too: the count must describe the same epoch the store position
    // does, or a backwards capture bounds at the wrong traversal.
    playheadClockRef.generation = schedulerGeneration;
    schedulerSession.browserPreviewClock = null;
    playheadWrapCountRef.current = 0;
    playheadClockRef.pendingLoopSeam = null;
    schedulerSession.lastScheduledBeat = state.playheadPosition - INITIAL_HIGH_WATER_OFFSET_BEATS;
    schedulerSession.lastTempoMapChanges = tempoMapStore.value?.changes ?? null;
    schedulerSession.lastLoopSignature = loopSignatureOf(state);
    schedulerSession.pendingSeam = null;
    playheadClockRef.pendingLoopSeam = null;
    soundedLoopSeamRef.current = null;
    resetMetronomeBeat(state.playheadPosition);

    let previousTempo = state.tempo;
    let previousFrozenMidiOwners = new Map<string, string>();
    const grainMs = state.scheduleGrainMs;
    schedulerTimingDiagnostics.reset(grainMs);
    // When this session's last tick settled, on the clock the Worker stamps
    // `sentAtMs` with, and whether that tick ran longer than the grain. Scoped
    // to the session so a restart never inherits them.
    let lastTickSettledAtMs = Number.NEGATIVE_INFINITY;
    let lastTickOverran = false;

    async function tick(initial = false): Promise<void> {
        // Second line of defence, not the primary filter: `worker.onmessage`
        // already drops a message whose generation is not the live one, so on
        // the message path this is unreachable. It covers the gap between that
        // check and this body — a retirement landing in between, or any future
        // caller that reaches `tick` without going through `onmessage`. Bail
        // before touching `tickInFlight`, because the flag then belongs to
        // whichever session is live: `runTick` bails on the same generation
        // check, and the `finally` below refuses to release a flag owned by
        // another generation, so a claim made here would stay stuck true and
        // every tick of the live session would be skipped at the in-flight
        // guard — the playhead freezes while the transport still reads playing.
        if (schedulerSession.generation !== schedulerGeneration) {
            return;
        }
        // A prior tick is still awaiting its scheduling work (the Yeast Worker
        // round-trip in particular). Starting now would let two ticks mutate the
        // shared session mutables across one another's awaits. Skip this worker
        // tick; the in-flight tick already advances the playhead and the next
        // worker message resumes steady scheduling once it resolves.
        if (schedulerSession.tickInFlight) {
            schedulerTimingDiagnostics.recordTickSkipped();
            return;
        }
        schedulerSession.tickInFlight = true;
        const tickStartedAtMs = highResolutionEpochMs();
        try {
            await runTick(initial);
        } finally {
            if (schedulerSession.generation === schedulerGeneration) {
                lastTickSettledAtMs = highResolutionEpochMs();
                const tickDurationMs = lastTickSettledAtMs - tickStartedAtMs;
                lastTickOverran = tickDurationMs > grainMs;
                schedulerTimingDiagnostics.recordTickSettled(tickDurationMs);
                schedulerSession.tickInFlight = false;
            }
        }
    }

    async function runTick(initial = false): Promise<void> {
        if (!cancellation.isCurrent()) {
            return;
        }
        const current = transportStore.value;
        if (!current?.isPlaying) {
            return;
        }

        let now = ctx.currentTime;
        if (!initial && initialSchedulingAnchor !== undefined && now < initialSchedulingAnchor) {
            return;
        }
        schedulerSession.observeTempoPreviewClock?.();
        const nativeCaptureBeat = readNativeEngineCursorBeats();
        const captureRead = readCapture();
        const browserCapture = captureRead.carrier === 'browser';
        const soundedSeam = schedulerSession.pendingSeam;
        if (browserCapture && soundedSeam && now >= soundedSeam.seamAudioTime) {
            recordingLifecycle.observeCaptureClock(
                soundedSeam.destinationBeat,
                soundedSeam.seamAudioTime,
                true,
                undefined,
                soundedSeam.destinationSongSeconds
            );
        }
        const priorTempo = previousTempo;
        previousTempo = current.tempo;
        const priorChanges = schedulerSession.lastTempoMapChanges ?? [];
        // The previous tick's clock instant, before the overwrite below. A
        // pending seam re-anchors on it (below): the main integration then
        // carries the re-anchored position across this tick's own `deltaSec`,
        // landing exactly on `now`. Integrating the anchor all the way to `now`
        // first counted the previous-tick-to-now span twice — notes re-emitted
        // after the edit fired one grain early and the loop wrapped one grain
        // early.
        const previousTickTime = schedulerSession.lastTickTime;
        // The song position is a function of the audio clock, so the tick
        // advances by all of the audio time since the last one. A suspended
        // context does not leap: `suspend()` stops `currentTime`, which only
        // ever reads the frame after the last rendered block. A gap wider than
        // the look-ahead is a running context whose main thread was late (GC,
        // a long task, throttled worker messages) while the audio already
        // scheduled kept playing, and every emission after it must stay on the
        // clock those sources follow.
        const deltaSec = initial ? 0 : Math.max(0, now - schedulerSession.lastTickTime);
        schedulerSession.lastTickTime = now;

        // Read the live tempo-map reference (stable across ticks unless the store
        // is replaced by an edit) for change detection; fall back to [] only for
        // the actual tempo lookups so an absent map never spuriously invalidates.
        const liveChanges = tempoMapStore.value?.changes ?? null;
        const changes = liveChanges ?? [];

        // A mid-playback tempo-map or loop-region edit changes the beat→time
        // alignment of clips, but the dedup Set still marks them scheduled and
        // would never re-emit them at the new rate. Loop-wrap already clears the
        // Set; this covers the edit-while-playing case. Re-emit by clearing the
        // dedup Sets and tearing down the stale-aligned active sources, exactly as
        // the wrap path does. A pending seam is re-anchored on the dying pass
        // (below); otherwise the playhead and the metronome stay where they are.
        const loopSignature = loopSignatureOf(current);
        const tempoMapChanged =
            schedulerSession.lastTempoMapChanges !== liveChanges && !haveSameTempoChanges(priorChanges, changes);
        schedulerSession.lastTempoMapChanges = liveChanges;
        const loopChanged = schedulerSession.lastLoopSignature !== loopSignature;
        let rackDiscontinuity = false;
        // #4905 — set when a wrap arm runs this tick (the seam-edit re-anchor
        // below or the late wrap further down): the dying pass crossed loopEnd,
        // and the wrap replaced the scanned position before the punch checks
        // below.
        let lateWrap = false;
        let lateWrapSeamAudioTime: number | null = null;
        // The seams the late wrap crossed, one pass apart from the first: more
        // than one after a stall longer than a pass, or a region shorter than
        // a tick. Each is a wrap the audio played and a pass the recorder took.
        let lateWrapSeams = 1;
        let lateWrapPassSeconds = 0;
        // Set by the late wrap proper (not the seam-edit re-anchor): the
        // playhead re-entered the region this tick, so the window it opens is
        // projected against the loop end like any other.
        let lateWrapReenteredRegion = false;
        // A scheduled seam whose instant passed before this tick's late wrap or
        // newly scheduled seam replaced it: the audio wrapped there, and its pass
        // take was staged at detection, so the replacement only counts it. The
        // follow-action jump counts the seam it supersedes itself.
        let supersededSoundedSeams = 0;
        const soundedMidiSeams: Array<{
            seamAudioTime: number;
            startBeat: number;
            endBeat: number;
            nextPassStartBeat: number;
            passIndex: number;
        }> = [];
        function recordSoundedMidiSeam(
            seam: NonNullable<typeof schedulerSession.pendingSeam>,
            passIndex: number
        ): void {
            if (activeRecordingRef.current.length === 0) {
                return;
            }
            soundedMidiSeams.push({
                seamAudioTime: seam.seamAudioTime,
                startBeat: seam.destinationBeat,
                endBeat: seam.endBeat,
                nextPassStartBeat: seam.destinationBeat,
                passIndex,
            });
            soundedLoopSeamRef.current = {
                generation: schedulerGeneration,
                passIndex,
                loopStart: seam.destinationBeat,
                loopEnd: seam.endBeat,
            };
        }
        function supersedePendingSeam(): void {
            const pending = schedulerSession.pendingSeam;
            if (pending !== null && now >= pending.seamAudioTime) {
                supersededSoundedSeams = 1;
                recordSoundedMidiSeam(pending, playheadWrapCountRef.current + 1);
            }
        }
        let editPassEndBeat: number | undefined;
        let capturedEditBoundary: { endBeat: number; nextPassStartBeat: number } | null = null;
        let loopEditRetiredSeam = false;
        // Set when an edit's teardown cuts the look-ahead: the window that
        // re-emits it opens where playback stands (or at the loop start), and
        // like a jump's it must restore the stored controllers in force there.
        let reemitAfterEdit = false;
        const baseTempoChanged = current.tempo !== priorTempo && changes.length === 0;
        let soundedSeamBeat: number | null = null;
        if (tempoMapChanged || baseTempoChanged || loopChanged) {
            loopAudioSchedule.reset();
            if (soundedSeam && now >= soundedSeam.seamAudioTime) {
                soundedSeamBeat = beatAtSecondsFromAnchor(
                    priorChanges,
                    soundedSeam.destinationBeat,
                    now - soundedSeam.seamAudioTime,
                    priorTempo
                );
            }
            if (tempoMapChanged || baseTempoChanged) {
                // Pending input follows the effective beat/time epoch. Owners
                // whose first frame already sounded keep their frozen epoch.
                // After a sounded seam, the old map carries its incoming pass
                // up to this tick's teardown. The new browser tempo is adopted
                // here, not when its optimistic store publication first appears.
                const epochBeat = soundedSeamBeat ?? playheadClockRef.beat;
                if (browserCapture) {
                    recordingLifecycle.observeCaptureClock(
                        epochBeat,
                        soundedSeamBeat === null ? playheadClockRef.audioTimeSeconds : now,
                        true,
                        now,
                        secondsBetweenBeats(changes, 0, epochBeat, current.tempo)
                    );
                }
            }
            schedulerSession.lastLoopSignature = loopSignature;
            // A wrap tail the fence was sparing is gone with the teardown, and
            // the region the seam pivoted on may be the one this edit replaced:
            // the device read must not map back across it (#4784).
            schedulerSession.lastLoopSeamAudioTime = null;
            stopAllScheduled();
            // The notes it silenced are over: the re-emitted window carries none of them on.
            forgetHeldNoteExpression();
            // The teardown stops notes, not pedals or controllers (a controller
            // is state), so the stored moves still queued for the cut look-ahead
            // would apply at their old frames after the re-emitted window: drop
            // them on every device stored playback posted to. The re-emitted
            // window restores the values in force where it opens and lifts a
            // pedal only where nothing is in force, so a pedal the lane holds
            // down is never lifted and pressed again.
            discardStaleStoredMoves();
            reemitAfterEdit = true;
            stopActiveSources(schedulerSession.activeAudioSources, ctx);
            schedulerSession.scheduledAudioClips.clear();
            schedulerSession.scheduledFrozenTracks.clear();
            // MIDI notes have no dedup Set — they are gated by the monotonic
            // high-water mark, which `stopAllScheduled`'s allNotesOff does not
            // move. Without rewinding it, every note already emitted into the
            // current look-ahead is silenced here and then blocked from
            // re-emission (`unswungStartBeat < lastScheduledBeat`), so a
            // tempo or loop edit drops a window of notes outright while audio
            // clips re-align (audit MD-5). Rewinding to the live position
            // re-opens exactly the window that was just cut, at the new rate.
            // The metronome is unaffected: it dedups on its own `lastBeat` and
            // on already-fired click times, neither of which this touches.
            //
            // A pending loop seam is anchored against the map this edit just
            // replaced: its seam instant, its dying-pass anchor, and the
            // incoming pass's negative-phase integration all describe the old
            // timeline. Keeping it publishes the old anchor under the new map
            // and strands the scheduler in negative phase once the stale
            // instant passes; rewinding the high-water mark onto the
            // negative-phase position below would re-open the emission window
            // at the incoming phase, so the dying pass's remaining material —
            // just cut by the teardown — would never re-emit. Re-anchor on the
            // dying pass instead: integrate its anchored position to the
            // PREVIOUS tick's instant through the NEW map and resume there —
            // the main integration below then advances it by this tick's
            // `deltaSec` onto `now`, exactly as an ordinary tick would have
            // before the seam was detected. Integrating the anchor all the way
            // to `now` counted the previous-tick-to-now span twice: notes
            // re-emitted after the edit fired one grain early and the loop
            // wrapped one grain early. That keeps the published clock inside
            // [loopStart, loopEnd]. An edit that lands after the stale seam
            // instant has already carried the pass boundary — fall through to
            // an ordinary wrap.
            if (schedulerSession.pendingSeam !== null && soundedSeamBeat !== null) {
                // A completed seam cannot be cancelled into the dying pass.
                // Re-anchor backwards by the span the main integration below
                // will advance, so the adopted epoch lands exactly on `now`.
                const completedSeam = schedulerSession.pendingSeam;
                schedulerSession.pendingSeam = null;
                playheadClockRef.pendingLoopSeam = null;
                playheadWrapCountRef.current += 1;
                recordSoundedMidiSeam(completedSeam, playheadWrapCountRef.current);
                if (loopChanged) {
                    loopEditRetiredSeam = true;
                    if (
                        current.isLooping &&
                        current.loopEnd > current.loopStart &&
                        soundedSeamBeat >= current.loopEnd
                    ) {
                        editPassEndBeat = soundedSeamBeat;
                    }
                }
                schedulerSession.accumulatedPosition = beatAtSecondsFromAnchor(
                    changes,
                    soundedSeamBeat,
                    -deltaSec,
                    current.tempo
                );
                schedulerSession.lastScheduledBeat = soundedSeamBeat - REEMIT_EPSILON_BEATS;
            } else if (schedulerSession.pendingSeam !== null) {
                const { anchorAudioTime, anchorPosition } = schedulerSession.pendingSeam;
                const audiblePositionAtEdit = beatAtSecondsFromAnchor(
                    priorChanges,
                    playheadClockRef.beat,
                    now - playheadClockRef.audioTimeSeconds,
                    priorTempo
                );
                if (loopChanged && current.isLooping && current.loopEnd > current.loopStart) {
                    loopEditRetiredSeam = true;
                }
                if (browserCapture && activeRecordingRef.current.length > 0) {
                    observeRecordingPassEntry(audiblePositionAtEdit, now, false, true);
                    if (loopChanged && current.isLooping && current.loopEnd > current.loopStart) {
                        capturedEditBoundary = {
                            endBeat: audiblePositionAtEdit,
                            nextPassStartBeat: current.loopStart,
                        };
                    }
                }
                schedulerSession.pendingSeam = null;
                playheadClockRef.pendingLoopSeam = null;
                const dyingPositionAtPreviousTick = beatAtSecondsFromAnchor(
                    changes,
                    anchorPosition,
                    previousTickTime - anchorAudioTime,
                    current.tempo
                );
                if (
                    current.isLooping &&
                    current.loopEnd > current.loopStart &&
                    dyingPositionAtPreviousTick >= current.loopEnd
                ) {
                    // #4905 — this arm carries the same wrap law as the late
                    // wrap: the dying pass crossed loopEnd before the edit, the
                    // re-anchored position below is the incoming pass's, and a
                    // region at or below the look-ahead never presents a scan
                    // at or past the punch-out beat afterwards — a punch
                    // recording open across the wrap is due at the wrap itself.
                    // Its pass-span takes stage with the late wrap's, after the
                    // punch checks below, not here.
                    lateWrap = true;
                    lateWrapSeamAudioTime = now;
                    editPassEndBeat = audiblePositionAtEdit;
                    const loopLength = current.loopEnd - current.loopStart;
                    schedulerSession.accumulatedPosition =
                        current.loopStart + positiveModulo(dyingPositionAtPreviousTick - current.loopStart, loopLength);
                    // The gate is inclusive at its lower bound, so `loopStart`
                    // exactly — the same anchor the wrap paths use.
                    schedulerSession.lastScheduledBeat = current.loopStart;
                    resetMetronomeBeat(schedulerSession.accumulatedPosition);
                    advanceSchedulerDiscontinuityEpoch();
                    rackDiscontinuity = true;
                } else {
                    schedulerSession.accumulatedPosition = dyingPositionAtPreviousTick;
                    schedulerSession.lastScheduledBeat = dyingPositionAtPreviousTick - REEMIT_EPSILON_BEATS;
                }
            } else {
                schedulerSession.lastScheduledBeat = schedulerSession.accumulatedPosition - REEMIT_EPSILON_BEATS;
            }
        }

        if (browserCapture && loopChanged && activeRecordingRef.current.length > 0) {
            observeRecordingPassEntry(schedulerSession.accumulatedPosition, now, true);
        }
        const currentTempo = getTempoAtBeat(changes, schedulerSession.accumulatedPosition, current.tempo);
        // Advance through the tempo map, not at the tick-start tempo (#4658).
        // `beatAtSecondsFromAnchor` inverts `secondsBetweenBeats` over this
        // tick's elapsed span, so a tick crossing a tempo change moves the
        // position the exact integrated distance instead of the whole span at
        // the left-endpoint rate — the position no longer accumulates the
        // crossing error, and at every tick `accumulatedPosition` equals the
        // tempo map's beat at the current audio time. With a flat map this is
        // exactly the old `accumulated + deltaSec * beatsPerSecond`.
        let newPosition = beatAtSecondsFromAnchor(
            changes,
            schedulerSession.accumulatedPosition,
            deltaSec,
            current.tempo
        );
        if (browserCapture && activeRecordingRef.current.length > 0) {
            observeRecordingPassEntry(newPosition, now);
        }
        // Where this tick's window opens, before the advance below commits
        // `newPosition`. Punch-in needs it to tell "rolled across the punch
        // point during this tick" from "was already inside the region when the
        // transport started". A relocation restarts the window at its
        // destination, so re-anchor this alongside `lastScheduledBeat`.
        let tickStartPosition = schedulerSession.accumulatedPosition;
        // The dying pass's own window opening. The seam branch below repoints
        // `tickStartPosition` at the incoming pass's `loopStart`, but a punch
        // decided on a seam tick belongs to the dying pass and anchors on the
        // window that was open when its region was crossed.
        const dyingTickStartPosition = tickStartPosition;

        const lookAheadBeats = schedulerLookAheadBeats(currentTempo);
        // The horizon used to DETECT the seam. The emitted window is derived
        // from the committed position further down — a follow action may still
        // relocate the transport past this point, and its window opens at the
        // destination, not here.
        let seam: LoopSeamEmission | null = null;

        // Both wrap paths only fire for a playhead inside (or before) the
        // region. A playhead already at or past loopEnd plays straight through
        // untouched: that is the native engine's stated meaning of a locate
        // past loopEnd (scheduler.rs frames_until_loop_end) and
        // projectRollPosition (#4117).
        const insideLoopRegion =
            current.isLooping &&
            current.loopEnd > current.loopStart &&
            schedulerSession.accumulatedPosition < current.loopEnd;
        // The scheduled seam hands a pass over one look-ahead early, so it can
        // only serve a region longer than that look-ahead: in a shorter one the
        // horizon crosses again the moment the wrapped position rises clear of
        // loopEnd minus the look-ahead, and the seam branch re-arms on
        // consecutive ticks — advancing the discontinuity epoch and panicking
        // the rack many times per physical wrap. Such regions keep the old
        // post-crossing wrap: exactly one discontinuity per boundary.
        let projectedSeam = preparedInitial?.seam ?? null;
        if (!initial || !preparedInitial) {
            projectedSeam = projectLoopSeamWindow(
                current,
                changes,
                schedulerSession.accumulatedPosition,
                newPosition,
                lookAheadBeats,
                now
            );
        }

        if (insideLoopRegion && newPosition >= current.loopEnd) {
            // Late wrap: the playhead itself crossed loopEnd this tick. Only
            // reachable when a main-thread stall outran the look-ahead, a
            // region is no longer than the look-ahead (or an edit moved the
            // region onto the playhead) — the scheduled seam below otherwise
            // wraps one look-ahead before this can happen. Behaviour is the
            // old post-crossing wrap: stop the stale look-ahead, wrap, re-emit
            // from the seam. The overshoot is measured in audio time from the
            // seam, folded into one pass and re-entered at loopStart through
            // the map, so a tempo change past the seam is never charged to it.
            lateWrap = true;

            const loopLength = current.loopEnd - current.loopStart;
            // A loop edit that retired an unsounded seam starts its new region
            // at the edit instant. Its reprojected position cannot make a
            // boundary sound before the edit that created that region.
            let seamAudioTime = now;
            if (capturedEditBoundary === null && !loopEditRetiredSeam) {
                seamAudioTime += secondsBetweenBeats(changes, newPosition, current.loopEnd, current.tempo);
            }
            lateWrapSeamAudioTime = seamAudioTime;
            lateWrapReenteredRegion = true;
            // Every pass after the first seam costs the loop's own integrated
            // span, never the map past loopEnd, so the playhead lands where the
            // audio clock is in the current pass and each seam on the way
            // counts.
            lateWrapPassSeconds = secondsBetweenBeats(changes, current.loopStart, current.loopEnd, current.tempo);
            const secondsPastFirstSeam = now - seamAudioTime;
            lateWrapSeams = 1 + Math.max(0, Math.floor(secondsPastFirstSeam / lateWrapPassSeconds));
            const lastSeamAudioTime = seamAudioTime + (lateWrapSeams - 1) * lateWrapPassSeconds;
            // #4784 — the wrap the device read maps back across for one
            // compensation window: for that long the audio a compensated track
            // is fed is still the dying pass's tail.
            schedulerSession.lastLoopSeamAudioTime = lastSeamAudioTime;
            const wrappedPastSeam = beatAtSecondsFromAnchor(
                changes,
                current.loopStart,
                Math.max(0, now - lastSeamAudioTime),
                current.tempo
            );
            newPosition = current.loopStart + positiveModulo(wrappedPastSeam - current.loopStart, loopLength);
            advanceSchedulerDiscontinuityEpoch(!reemitAfterEdit);
            rackDiscontinuity = true;
            // Anchor the next window at the seam itself. The gate is inclusive
            // at its lower bound, so `loopStart` exactly — nudging below it
            // would re-open the seam a second time.
            schedulerSession.lastScheduledBeat = current.loopStart;
            tickStartPosition = current.loopStart;
            resetMetronomeBeat(newPosition);
            stopAllScheduled();
            // The notes it silenced are over: the window opening at the loop start
            // carries none of them on.
            forgetHeldNoteExpression();
            // Stops notes, not pedals or controllers: drop the stored moves still
            // queued for the old position, as the edit teardown above does; the
            // window opening at the loop start restores what is in force there.
            discardStaleStoredMoves();
            // Fenced at the seam, each source by its own compensation: the
            // loop-end tail a compensated source is still due outlives the seam
            // instant (#4784). An uncompensated source is cut at the seam
            // unchanged.
            stopActiveSources(schedulerSession.activeAudioSources, ctx, seamAudioTime);
            schedulerSession.scheduledAudioClips.clear();
            schedulerSession.scheduledFrozenTracks.clear();
            supersedePendingSeam();
            schedulerSession.pendingSeam = null;
            playheadClockRef.pendingLoopSeam = null;
        } else if (projectedSeam) {
            // #4656 — scheduled seam: the look-ahead horizon reaches the seam
            // while the playhead is still short of it. Wrap the scheduling
            // window, not the playhead. The old code ran the horizon past
            // loopEnd, scheduled post-loop material, and only wrapped after
            // the overshoot — so the loop-start downbeat was requested up to
            // one grain behind the audio clock on every pass, and post-loop
            // sources were cut mid-sound at the wrap. Here the tick emits two
            // windows: the dying pass's remainder, clipped at loopEnd, and the
            // incoming pass's opening window at audio times continuing from
            // the seam instant — putting the downbeat ahead of the clock and
            // never scheduling anything past the seam.
            const seamAudioTime = now + projectedSeam.secondsToSeam;
            // The incoming pass's own position at `now`. Before the seam it is
            // negative-phase — the beat the incoming pass will have been at,
            // read backwards from loopStart — and the scheduling helpers turn
            // it into exact seam-continuing times: `now + seconds(
            // wrappedPositionNow → beat)` collapses to `seamAudioTime +
            // seconds(loopStart → beat)`. After the seam (stalled tick) it is
            // the ordinary overshoot position.
            const wrappedPositionNow = projectedSeam.wrappedPositionNow;
            // The same look-ahead the dying pass's window would have had,
            // continued into the incoming pass from the seam instant and
            // clipped at loopEnd. Longer ticks then re-detect the seam each
            // pass instead of scheduling across it.
            const wrappedUpTo = projectedSeam.wrappedUpTo;

            advanceSchedulerDiscontinuityEpoch(!reemitAfterEdit);
            rackDiscontinuity = true;
            tickStartPosition = current.loopStart;
            // The handover between the two windows happens between their
            // emissions below — the dying pass's events belong to the pass
            // that is ending and must be emitted against its own position and
            // its own dedup keys first. Only then are the sources fenced at
            // the seam instant, the dedup keys cleared for the incoming pass,
            // and the metronome re-anchored at loopStart.
            supersedePendingSeam();
            schedulerSession.pendingSeam = {
                seamAudioTime,
                destinationBeat: current.loopStart,
                endBeat: current.loopEnd,
                destinationSongSeconds: secondsBetweenBeats(changes, 0, current.loopStart, current.tempo),
                anchorAudioTime: now,
                anchorPosition: newPosition,
            };
            // #4784 — recorded at detection, not when the instant arrives, so
            // the device read maps back across the region for exactly the
            // compensation window (the reader ignores it while the seam is
            // still ahead). A jump that supersedes this seam clears it below.
            schedulerSession.lastLoopSeamAudioTime = seamAudioTime;
            seam = {
                seamAudioTime,
                passPosition: newPosition,
                passHighWater: schedulerSession.lastScheduledBeat,
                passUpTo: current.loopEnd,
                wrappedUpTo,
                afterLateWrap: lateWrap,
            };
            newPosition = wrappedPositionNow;
        }

        const tracks = trackStore.value?.tracks ?? [];
        const currentFrozenMidiOwners = new Map<string, string>();
        for (const track of tracks) {
            if (track.kind === 'midi' && track.freezeState.status === 'frozen' && track.freezeState.frozenBufferId) {
                currentFrozenMidiOwners.set(track.id, `${track.id}:${track.freezeState.frozenBufferId}`);
            }
        }
        const changedMidiMediaTrackIds = new Set<string>();
        for (const trackId of new Set([...previousFrozenMidiOwners.keys(), ...currentFrozenMidiOwners.keys()])) {
            if (previousFrozenMidiOwners.get(trackId) !== currentFrozenMidiOwners.get(trackId)) {
                changedMidiMediaTrackIds.add(trackId);
            }
        }
        const unfrozeMidiMedia = tracks.some(
            (track) =>
                track.kind === 'midi' &&
                !currentFrozenMidiOwners.has(track.id) &&
                previousFrozenMidiOwners.has(track.id)
        );
        previousFrozenMidiOwners = currentFrozenMidiOwners;
        // On a scheduled-seam tick the audible transport is still finishing the
        // dying pass, so the follow-action scan covers its remaining advance —
        // the same window a non-seam tick would scan — rather than the incoming
        // pass's negative-phase position.
        const { jumpToPosition: rawJumpToPosition, shouldStop } = evaluateFollowActions(
            tracks,
            schedulerSession.accumulatedPosition,
            seam ? seam.passPosition : newPosition
        );
        const jumpToPosition = rawJumpToPosition;

        if (shouldStop) {
            schedulerSession.onStopRequested?.();
            return;
        }

        let capturedJumpBoundary: { endBeat: number; nextPassStartBeat: number } | null = null;
        let jumpClosedRecordingPasses = 0;
        if (jumpToPosition !== null) {
            loopAudioSchedule.reset();
            const pending = schedulerSession.pendingSeam;
            if (pending !== null && activeRecordingRef.current.length > 0) {
                let endingBeat = newPosition;
                if (seam) {
                    endingBeat = seam.passPosition;
                } else if (now < pending.seamAudioTime) {
                    endingBeat = beatAtSecondsFromAnchor(
                        changes,
                        pending.anchorPosition,
                        now - pending.anchorAudioTime,
                        current.tempo
                    );
                }
                if (browserCapture) {
                    observeRecordingPassEntry(endingBeat, now, false, true);
                }
                capturedJumpBoundary = { endBeat: endingBeat, nextPassStartBeat: jumpToPosition };
                // The relocation ends the pass it interrupts, after the pass the
                // superseded seam already closed when its instant has passed
                // uncounted.
                if (now >= pending.seamAudioTime) {
                    recordSoundedMidiSeam(pending, playheadWrapCountRef.current + supersededSoundedSeams + 1);
                }
                jumpClosedRecordingPasses = now >= pending.seamAudioTime ? 2 : 1;
            }
            // The relocation supersedes the seam this tick may have scheduled.
            seam = null;
            schedulerSession.pendingSeam = null;
            playheadClockRef.pendingLoopSeam = null;
            // And the wrap it was to pivot on never happened — the fence below
            // is the teardown semantic, so the device read must not map back
            // across a region on the strength of this record (#4784).
            schedulerSession.lastLoopSeamAudioTime = null;
            newPosition = jumpToPosition;
            if (browserCapture && activeRecordingRef.current.length > 0) {
                observeRecordingPassEntry(newPosition, now, true);
            }
            advanceSchedulerDiscontinuityEpoch();
            rackDiscontinuity = true;
            schedulerSession.lastScheduledBeat = newPosition;
            tickStartPosition = newPosition;
            resetMetronomeBeat(newPosition);
            stopAllScheduled();
            // The notes it silenced are over: the window opening at the destination
            // carries none of them on.
            forgetHeldNoteExpression();
            // Stops notes, not pedals or controllers: drop the stored moves still
            // queued for the old position, as the edit teardown above does; the
            // window opening at the destination restores what is in force there.
            discardStaleStoredMoves();
            stopActiveSources(schedulerSession.activeAudioSources, ctx);
            schedulerSession.scheduledAudioClips.clear();
            schedulerSession.scheduledFrozenTracks.clear();
        } else if (lateWrapReenteredRegion) {
            // The pass a late wrap opened can already reach its own loop end
            // within one look-ahead. It hands over at that seam as any pass
            // does: its window stops at loopEnd and the next pass's opening
            // window continues from the seam instant, ahead of the clock,
            // instead of one window running on past loopEnd.
            const nextSeam = projectLoopSeamWindow(
                current,
                changes,
                current.loopStart,
                newPosition,
                lookAheadBeats,
                now
            );
            if (nextSeam) {
                const seamAudioTime = now + nextSeam.secondsToSeam;
                schedulerSession.pendingSeam = {
                    seamAudioTime,
                    destinationBeat: current.loopStart,
                    endBeat: current.loopEnd,
                    destinationSongSeconds: secondsBetweenBeats(changes, 0, current.loopStart, current.tempo),
                    anchorAudioTime: now,
                    anchorPosition: newPosition,
                };
                schedulerSession.lastLoopSeamAudioTime = seamAudioTime;
                seam = {
                    seamAudioTime,
                    passPosition: newPosition,
                    passHighWater: schedulerSession.lastScheduledBeat,
                    passUpTo: current.loopEnd,
                    wrappedUpTo: nextSeam.wrappedUpTo,
                    afterLateWrap: true,
                };
                newPosition = nextSeam.wrappedPositionNow;
            }
        }

        // Late policy. After a main-thread stall the window's start can be
        // behind the clock: the events between it and the playhead fell due
        // while no tick ran. How far behind is measured in the audio time from
        // the window start to the playhead, in the pass the playhead is in.
        // Up to one look-ahead overdue, the window keeps its start and those
        // events are emitted at once, at most a look-ahead late, which is the
        // lateness any tick already tolerates. Further behind, a burst of stale
        // events is not replayed and the grid stays on the audio clock, so the
        // window opens at the playhead: a click, a note-on or a stored
        // controller move whose time passed is dropped, while an audio clip or
        // frozen track sounding there joins mid-buffer at its due content. That
        // skipping window is a relocation of the scheduling window: the stored
        // controllers, and the channel bend the sounding notes follow, are
        // chased to their value at the playhead, and the Yeast runtime, whose
        // input lost the skipped span's releases, is panicked.
        // A tick no longer than the look-ahead never skips: its window starts no
        // earlier than the last tick's position (less a re-emit epsilon), so
        // it is at most that tick's span overdue. A window still ahead of the
        // playhead is not overdue at all; only one behind it pays for the
        // integration.
        const windowPosition = seam ? seam.passPosition : newPosition;
        const skipsStalledSpan =
            deltaSec > SCHEDULE_AHEAD_SECONDS &&
            schedulerSession.lastScheduledBeat < windowPosition &&
            secondsBetweenBeats(changes, schedulerSession.lastScheduledBeat, windowPosition, current.tempo) >
                SCHEDULE_AHEAD_SECONDS;
        if (skipsStalledSpan) {
            schedulerSession.lastScheduledBeat = windowPosition;
            if (seam) {
                seam.passHighWater = windowPosition;
            }
            if (!rackDiscontinuity) {
                advanceSchedulerDiscontinuityEpoch();
                rackDiscontinuity = true;
            } else {
                advancePreviewRelocationEpoch();
            }
        }

        if (rackDiscontinuity) {
            await panicYeastRuntime();
            if (!cancellation.isCurrent()) {
                return;
            }
        }

        schedulerSession.accumulatedPosition = newPosition;

        // The audio-clock instant the published position is for — sampled at
        // this tick's start, so the anchor stays exact even though the commit
        // lands after the awaits above. `captureGestureBeat` projects from this
        // pair, which is why it must be published with the position and never
        // on its own.
        //
        // A scheduled seam publishes the audible position, not the scheduler's
        // integration: on the seam tick itself the dying pass is still what
        // sounds, and until the seam instant arrives the incoming pass's
        // position is negative-phase — before loopStart — which no reader may
        // see. The published clock follows the dying pass through that window,
        // integrated from where the seam tick saw it and clamped at loopEnd —
        // always a valid positive-phase position — and resumes the map-exact
        // position at the seam. Scheduling decisions — punch, follow actions,
        // the windows themselves — stay on `newPosition` above: they are about
        // material *this* scheduler emitted, against its own clock (ADR 0039).
        // Counted beside the seam's own wrap, for the same reason: the
        // destination is the first position of the pass the count now names.
        playheadWrapCountRef.current += supersededSoundedSeams + jumpClosedRecordingPasses;
        if (schedulerSession.pendingSeam !== null && now >= schedulerSession.pendingSeam.seamAudioTime) {
            const completedSeam = schedulerSession.pendingSeam;
            schedulerSession.pendingSeam = null;
            playheadClockRef.pendingLoopSeam = null;
            // The seam instant has passed: the pass the published clock has
            // shown until now ended, and `publishedBeat` below is the first
            // wrapped one. Counting here — not at the look-ahead seam
            // detection — keeps the count on the same page as the cursor a
            // reader sees beside it.
            playheadWrapCountRef.current += 1;
            recordSoundedMidiSeam(completedSeam, playheadWrapCountRef.current);
        }
        let publishedBeat = newPosition;
        if (seam) {
            publishedBeat = seam.passPosition;
        } else if (schedulerSession.pendingSeam !== null) {
            // Still-future seam: the incoming pass's integration is negative
            // phase until the seam instant arrives, so publish the dying
            // pass's continued position instead.
            publishedBeat = Math.min(
                current.loopEnd,
                beatAtSecondsFromAnchor(
                    changes,
                    schedulerSession.pendingSeam.anchorPosition,
                    now - schedulerSession.pendingSeam.anchorAudioTime,
                    current.tempo
                )
            );
        }
        function publishClock(): boolean {
            if (!current || !transportStore.value?.isPlaying || !cancellation.isCurrent()) {
                return false;
            }
            playheadClockRef.beat = publishedBeat;
            playheadClockRef.audioTimeSeconds = now;
            schedulerSession.browserPreviewClock = {
                relocationEpoch: schedulerSession.previewRelocationEpoch,
                loop: current.isLooping ? { start: current.loopStart, end: current.loopEnd } : null,
                tempo: current.tempo,
                tempoChanges: liveChanges,
            };
            // A late wrap (or the seam-edit re-anchor) commits its wrapped position
            // this tick, so the published beat above is the first wrapped one and
            // the wrap count moves with it, before a seam the wrapped pass
            // already reaches is published under the pass after it. A scheduled
            // seam counts where its instant arrives, or where a later branch
            // supersedes it — see the pendingSeam clear above.
            if (lateWrap) {
                playheadWrapCountRef.current += lateWrapSeams;
            }
            const pending = schedulerSession.pendingSeam;
            playheadClockRef.pendingLoopSeam = null;
            if (pending) {
                playheadClockRef.pendingLoopSeam = {
                    generation: schedulerGeneration,
                    anchorBeat: publishedBeat,
                    anchorAudioTimeSeconds: now,
                    tempo: current.tempo,
                    tempoMapChanges: changes,
                    audioTimeSeconds: pending.seamAudioTime,
                    loopStart: current.loopStart,
                    loopEnd: current.loopEnd,
                    passIndex: playheadWrapCountRef.current + 1,
                };
            }
            releasePlayheadClockHold(schedulerGeneration);
            if (browserCapture && jumpToPosition !== null) {
                recordingLifecycle.observeCaptureClock(
                    publishedBeat,
                    now,
                    true,
                    undefined,
                    secondsBetweenBeats(changes, 0, publishedBeat, current.tempo)
                );
            } else if (browserCapture && lateWrap && lateWrapSeamAudioTime !== null) {
                recordingLifecycle.observeCaptureClock(
                    editPassEndBeat === undefined ? current.loopStart : publishedBeat,
                    lateWrapSeamAudioTime,
                    true,
                    undefined,
                    secondsBetweenBeats(
                        changes,
                        0,
                        editPassEndBeat === undefined ? current.loopStart : publishedBeat,
                        current.tempo
                    )
                );
            }
            if (browserCapture) {
                recordingLifecycle.observeCaptureClock(publishedBeat, now, false);
            }
            // The cursor follows the transport that is producing the sound. While
            // the native engine is that transport it reports where it actually
            // rendered to — loop wraps included — and this integration is only the
            // scheduling clock; the rest of the time there is no engine reading and
            // the two are the same number.
            playheadPositionRef.current = nativeCaptureBeat ?? publishedBeat;

            // Sync to AudioEngine for real-time DSP (SAB-backed).
            //
            // The beat goes over with the seconds it maps to. A worklet cannot
            // integrate the tempo map — it does not have one — so publishing only
            // the beat and the tempo in force leaves every seconds-domain reader
            // dividing one by the other, which is the flat conversion that drifts
            // across a tempo change.
            readAudioEngine().setTransportInfo(
                publishedBeat,
                secondsBetweenBeats(changes, 0, publishedBeat, current.tempo),
                currentTempo,
                current.isPlaying,
                current.loopStart,
                current.loopEnd,
                current.isLooping
            );
            return true;
        }
        if (!initial && !publishClock()) {
            return;
        }

        const recordingAdmissions: Promise<unknown>[] = [];
        const initialRecordingAnchors: Array<{ contextSeconds: number; songSeconds: number }> = [];
        let openedRecording = false;
        // On a scheduled-seam tick the audible transport is still finishing the
        // dying pass, so the punch checks scan its position — the same window a
        // non-seam tick would scan — rather than the incoming pass's
        // negative-phase position. And because no later tick ever revisits the
        // dying pass's last look-ahead band, a punch-out the dying pass reaches
        // before the seam instant is due at the seam instant itself.
        const punchScanBeat = seam ? seam.passPosition : newPosition;
        let punchScanWindowStart = tickStartPosition;
        if (seam && !seam.afterLateWrap) {
            punchScanWindowStart = dyingTickStartPosition;
        }
        if (opensPunchIn(current, punchScanBeat)) {
            openedRecording = true;
            schedulerSession.punchRecordingActive = true;
            // Anchor the punched clip where capture actually begins. The tick is
            // already up to one grain past the region start when the crossing is
            // detected, so `punchInBeat` is the right anchor when the transport
            // rolled across it during this tick. When playback *started* inside
            // the region the capture begins at the entry beat instead, and
            // anchoring at `punchInBeat` would displace the take backwards by
            // the whole distance already covered, leaving the tail silent.
            // `punchScanWindowStart` is the scanned pass's own window opening
            // beat, so the max of the two is the first beat this recording can
            // contain. `startRecording`'s default (the transport store's
            // playhead) is wrong on both paths — nothing writes it during
            // playback.
            const punchAnchorBeat = Math.max(current.punchInBeat, punchScanWindowStart);
            const captureClocks = createRecordingCaptureClocks(
                ctx,
                (beat) =>
                    secondsBetweenBeats(
                        tempoMapStore.value?.changes ?? [],
                        0,
                        beat,
                        transportStore.value?.tempo ?? current.tempo
                    ),
                undefined,
                true
            );
            const openingContextSeconds = now;
            const punch = createAutomaticPunchEnding(
                current.punchOutBeat,
                () => {
                    if (initial && initialSchedulingAnchor === undefined) {
                        return null;
                    }
                    return {
                        beat: punchAnchorBeat,
                        contextSeconds:
                            (initial ? initialSchedulingAnchor! : openingContextSeconds) +
                            secondsBetweenBeats(changes, publishedBeat, punchAnchorBeat, current.tempo),
                    };
                },
                captureClocks
            );
            schedulerSession.automaticPunch?.dispose();
            schedulerSession.automaticPunch = punch;
            let clips: ReturnType<typeof startRecording>;
            let nativeEntry: ReturnType<typeof nativeRecordingEntry> | null = null;
            if (
                captureRead.carrier === 'native' &&
                captureRead.status === 'available' &&
                captureRead.snapshot.forwardAuthorized !== false
            ) {
                nativeEntry = nativeRecordingEntry(captureRead.snapshot);
            }
            try {
                if (browserCapture) {
                    if (initial) {
                        clips = startRecording(
                            punchAnchorBeat,
                            () => initialSchedulingAnchor ?? null,
                            undefined,
                            punch.read
                        );
                    } else {
                        clips = startRecording(punchAnchorBeat, undefined, undefined, punch.read);
                    }
                } else {
                    clips = startRecording(punchAnchorBeat, undefined, nativeEntry, punch.read);
                }
            } catch (error) {
                captureClocks.dispose();
                punch.dispose();
                schedulerSession.automaticPunch = null;
                schedulerSession.punchRecordingActive = false;
                throw error;
            }
            updateTransportState({ isRecording: true });

            captureClocks.register();
            // Only tracks `startRecording` opened a take on capture: a frozen
            // armed track is no take target, so it never asks for the input.
            const armedTracks = trackStore.value?.tracks.filter(isTakeTargetTrack) ?? [];
            for (const track of armedTracks) {
                if (track.kind === 'midi') {
                    const recClip = clips.find((context) => context.trackId === track.id);
                    if (recClip) {
                        captureRecordingCommitRetirement(recClip.id);
                        // Input-latency compensation shifts a recorded note
                        // earlier by the round-trip time. With the clip origin
                        // sitting exactly on the anchor, a note played on the
                        // punch downbeat has nowhere to go: the clip-relative
                        // beat clamps at 0 and the note is stored uncompensated,
                        // late by the round trip, unrecoverably. A media lead-in
                        // of the same size moves the clip's media origin earlier
                        // (`origin = startBeat - midiOffsetBeats`) while leaving
                        // `startBeat` on the punch point, so the compensation is
                        // representable and the clip still begins where the user
                        // asked. Derived exactly as the manual record path does
                        // (handleWebMidiNoteOff), so both agree on the origin.
                        const totalLatencySec =
                            (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getCompensationDelay(track.id);
                        const leadInBeats = (totalLatencySec * currentTempo) / 60;
                        if (leadInBeats > 0) {
                            updateClip(recClip.id, (clip) => ({ ...clip, midiOffsetBeats: leadInBeats }));
                        }
                    }
                }
                if (track.kind === 'audio') {
                    const recClip = clips.find((context) => context.trackId === track.id);
                    const retireCommit = recClip ? captureRecordingCommitRetirement(recClip.id) : () => {};
                    const latencySeconds =
                        (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getCompensationDelay(track.id);
                    const captureClock = captureClocks.create(track.id, latencySeconds);
                    if (recClip) {
                        captureClock.bind(recClip.id);
                    }
                    const ownsCapture = (): boolean =>
                        captureClocks.isOwnerCurrent() && captureClock.nativeHistory.isOwnerCurrent();
                    const captureAnchor = recClip &&
                        (browserCapture || nativeEntry) && {
                            provisionalStartBeat: recClip.startBeat,
                            songSeconds: secondsBetweenBeats(
                                changes,
                                0,
                                nativeEntry?.beat ?? playheadClockRef.beat,
                                current.tempo
                            ),
                            contextSeconds: nativeEntry?.contextSeconds ?? playheadClockRef.audioTimeSeconds,
                            latencySeconds:
                                (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getCompensationDelay(track.id),
                        };
                    if (initial && browserCapture && captureAnchor) {
                        initialRecordingAnchors.push(captureAnchor);
                    }
                    // A start that never opened retires its provisional clip.
                    // When that leaves this punch pass with no live capture,
                    // REC goes dark so Record arms again instead of stopping.
                    // `punchRecordingActive` stays set, so later ticks inside
                    // the region do not reopen the punch (and ask for the
                    // input again); the punch-out retires it as before. A
                    // pass a stop, seek or punch-out already closed has no
                    // active clips left, and its REC is not this start's to
                    // touch.
                    const retireUnstartedCapture = (): void => {
                        if (!recClip) {
                            return;
                        }
                        const passStillOpen = activeRecordingRef.current.includes(recClip.id);
                        discardRecording(recClip.id);
                        if (passStillOpen && activeRecordingRef.current.length === 0) {
                            updateTransportState({ isRecording: false });
                        }
                    };
                    const recordingStopsAtAdmission = recordingLifecycle.recordingStopCount;
                    const admission = Promise.resolve(
                        startAudioRecording(
                            track.id,
                            (result) => {
                                captureClocks.remove(track.id);
                                if (!ownsCapture()) {
                                    retireCommit();
                                    notifyUser(
                                        'Punch-in recording stopped — the take was not kept on this branch.',
                                        'warning'
                                    );
                                    return;
                                }
                                if (result.kind === 'failed') {
                                    retireCommit();
                                    // A capture that dies mid-punch (ring overrun,
                                    // worker crash, a WAV that never decoded) must
                                    // not strand an empty provisional clip on the
                                    // arrangement or stay silent about it (#4265).
                                    notifyUser('Punch-in recording failed — the partial take was discarded.', 'error');
                                    if (recClip) {
                                        discardRecording(recClip.id);
                                    }
                                    return;
                                }
                                const { buffer } = result;
                                const bufferId = `rec-${crypto.randomUUID()}`;
                                cacheAudioBuffer({ buffer, bufferId });
                                const sampleZeroContextSeconds = result.sampleZeroContextFrame / result.sampleRate;
                                if (captureClock.nativeOwned || !captureClock.frozen) {
                                    captureClock.freeze(sampleZeroContextSeconds, buffer.duration);
                                }
                                if (
                                    recClip &&
                                    captureClock.nativeOwned &&
                                    (!captureClock.nativeHistory.isProjectionKnown() || !captureClock.relocation)
                                ) {
                                    void commitRecoveredAudioRecording(
                                        { ...recClip, audioBufferId: bufferId },
                                        beatAtSecondsFromAnchor(changes, 0, buffer.duration, current.tempo),
                                        ownsCapture
                                    );
                                    return;
                                }
                                if (recClip) {
                                    // The punched clip is finalized by the punch-out
                                    // `stopRecording`, so the commit carries the live
                                    // clip with only its media reference attached —
                                    // and it is the recording's single history entry.
                                    const liveClip = trackStore.value?.tracks
                                        .flatMap((time) => time.clips)
                                        .find((clip) => clip.id === recClip.id);
                                    const finalizedClip = liveClip ?? recClip;
                                    const recordedClip = { ...finalizedClip, audioBufferId: bufferId };
                                    // Sample zero belongs to the producer's clock.
                                    // The callback can arrive after a wrap, tempo
                                    // edit, or stop has replaced the published pair.
                                    const occurrence = captureClock.relocation ?? captureAnchor;
                                    if (!occurrence) {
                                        void commitRecoveredAudioRecording(
                                            { ...recClip, audioBufferId: bufferId },
                                            beatAtSecondsFromAnchor(changes, 0, buffer.duration, current.tempo),
                                            ownsCapture
                                        );
                                        return;
                                    }
                                    const capture = {
                                        provisionalStartBeat: captureAnchor
                                            ? captureAnchor.provisionalStartBeat
                                            : finalizedClip.startBeat,
                                        sourceContextOriginSeconds:
                                            result.sampleZeroContextFrame / result.sampleRate - latencySeconds,
                                        mediaOriginSeconds:
                                            occurrence.songSeconds +
                                            sampleZeroContextSeconds -
                                            occurrence.contextSeconds -
                                            latencySeconds,
                                    };
                                    // The user-facing stop awaits this through the
                                    // lifecycle; the scheduler itself never blocks on
                                    // it. A failed commit retires the provisional
                                    // result rather than leaving it with no entry,
                                    // and says so the way the punch capture-failure
                                    // sibling does.
                                    recordingLifecycle.trackCommit(
                                        commitRecording(
                                            recordedClip,
                                            { ...capture, sourceDurationSeconds: buffer.duration },
                                            { shouldExecute: ownsCapture }
                                        ).catch((error: unknown) => {
                                            if (
                                                error instanceof Error &&
                                                error.name === 'RecordingCommitOwnershipRefusal'
                                            ) {
                                                notifyUser(
                                                    'Recording changed while it was finishing; your current edit was kept.',
                                                    'warning'
                                                );
                                                return;
                                            }
                                            if (error instanceof Error && error.name === 'RecordingRootMovedRefusal') {
                                                notifyUser(
                                                    'Punch-in recording stopped — the take was not kept on this branch.',
                                                    'warning'
                                                );
                                                return;
                                            }
                                            logger.error(
                                                new Error('Punch-in recording commit failed', { cause: error })
                                            );
                                            if (ownsCapture()) {
                                                notifyUser(
                                                    'Punch-in recording failed — the take was discarded. Try recording again.',
                                                    'error'
                                                );
                                                discardRecording(recordedClip.id);
                                            } else {
                                                notifyUser(
                                                    'Punch-in recording failed — the take was not kept on this branch.',
                                                    'error'
                                                );
                                            }
                                        })
                                    );
                                }
                            },
                            track.inputId,
                            captureClock.setReader
                        )
                    )
                        .then((started) => {
                            if (started) {
                                return;
                            }
                            // A refused start never runs the terminal, so its
                            // provisional clip and take would be left with no
                            // buffer and no history entry (#4265). The recorder
                            // resolves `false` only when a stop moved its start
                            // generation or the track is already recording; an
                            // input that failed to open rejects into the `.catch`
                            // below (#6009).
                            captureClocks.remove(track.id);
                            retireCommit();
                            initialEmissionRetirements.defer(() => {
                                if (ownsCapture()) {
                                    retireUnstartedCapture();
                                }
                            });
                        })
                        .catch((error: unknown) => {
                            captureClocks.remove(track.id);
                            retireCommit();
                            logger.error(new Error('Punch-in audio recording failed to start', { cause: error }));
                            // Decided when the failure arrives: a start whose
                            // recording a stop gesture closed after it was
                            // admitted (Pause, Stop, Record off, or a seek while
                            // recording) stays quiet, even once the musician is
                            // rolling again. A punch-out, a loop wrap or a
                            // runtime repair closes nothing through that route,
                            // so the musician is told. After a seek, only a
                            // pass the seek lands inside opens a start that can
                            // report.
                            const stoppedByMusician =
                                recordingLifecycle.recordingStopCount !== recordingStopsAtAdmission;
                            initialEmissionRetirements.defer(() => {
                                if (!ownsCapture()) {
                                    return;
                                }
                                if (!stoppedByMusician) {
                                    notifyUser('Punch-in recording failed to start — the take was discarded.', 'error');
                                }
                                retireUnstartedCapture();
                            });
                        });
                    if (initial) {
                        recordingAdmissions.push(admission);
                    }
                }
            }
        }

        const punch = schedulerSession.automaticPunch;
        if (schedulerSession.punchRecordingActive && punch?.ready()) {
            await closeAutomaticPunch(punch, cancellation.isCurrent);
            if (!cancellation.isCurrent()) {
                return;
            }
        }

        const browserCaptureKinds = browserCapture ? 'all' : 'midi';
        if (initial && preparedInitial) {
            // Recording creates provisional clips and takes synchronously. Take
            // the emission witness immediately after those owned writes, before
            // waiting on microphone admission or external MIDI preparation.
            if (!openedRecording && !cancellation.isCurrent()) {
                return;
            }
            let finalizePassClocks: Array<NonNullable<ReturnType<typeof stageRecordingTake>>> = [];
            if (seam && browserCapture) {
                finalizePassClocks = stageLoopWrapTakes(
                    current,
                    seam.seamAudioTime,
                    { planned: true, deferredClock: true },
                    'audio'
                );
            }
            const midiPreparation = preparedInitial.prepareMidiWindows();
            const [midi] = await Promise.all([midiPreparation, ...recordingAdmissions]);
            preparedMidi = midi;
            if (!preparedMidi || !cancellation.isCurrent()) {
                return;
            }
            now = ctx.currentTime + SCHEDULE_AHEAD_SECONDS;
            initialSchedulingAnchor = now;
            schedulerSession.lastTickTime = now;
            for (const anchor of initialRecordingAnchors) {
                anchor.contextSeconds = now;
                anchor.songSeconds = secondsBetweenBeats(changes, 0, publishedBeat, current.tempo);
            }
            if (seam && preparedInitial.seam) {
                seam.seamAudioTime = now + preparedInitial.seam.secondsToSeam;
                schedulerSession.pendingSeam = {
                    seamAudioTime: seam.seamAudioTime,
                    anchorAudioTime: now,
                    anchorPosition: seam.passPosition,
                    destinationBeat: current.loopStart,
                    endBeat: current.loopEnd,
                    destinationSongSeconds: secondsBetweenBeats(changes, 0, current.loopStart, current.tempo),
                };
                schedulerSession.lastLoopSeamAudioTime = seam.seamAudioTime;
            }
            loopAudioSchedule.refill({ transport: current, changes, position: publishedBeat, audioTime: now });
            if (!publishClock()) {
                return;
            }
            onRoll?.(now, publishedBeat);
            if (!cancellation.isCurrent()) {
                return;
            }
            if (seam && finalizePassClocks.some((finalize) => !finalize(seam.seamAudioTime))) {
                throw new Error('Initial recording pass no longer owns its capture clock');
            }
        }

        const eventSchedulingAnchor = now;
        if (!initial) {
            loopAudioSchedule.refill({ transport: current, changes, position: publishedBeat, audioTime: now });
        }
        const dyingBufferPool = loopAudioSchedule.poolAt(now);
        const incomingBufferPool = seam ? loopAudioSchedule.poolAt(seam.seamAudioTime, true) : null;
        let windowBufferPool = dyingBufferPool;
        if (schedulerSession.pendingSeam) {
            windowBufferPool = loopAudioSchedule.poolAt(schedulerSession.pendingSeam.seamAudioTime, true);
        }
        const bufferInput = { transport: current, changes, position: publishedBeat, audioTime: now };
        function retireMidiMedia(pool: typeof dyingBufferPool): boolean {
            if (loopAudioSchedule.active || !cancellation.isCurrent()) {
                return false;
            }
            return retireSupersededMidiMedia(
                trackStore.value?.tracks.filter((track) => track.kind === 'midi') ?? [],
                ctx,
                pool?.audio ?? schedulerSession.scheduledAudioClips,
                pool?.frozen ?? schedulerSession.scheduledFrozenTracks,
                pool?.sources ?? schedulerSession.activeAudioSources
            );
        }
        function reconcileCompletedMidiTrack(
            pool: typeof dyingBufferPool,
            fromBeat: number,
            toBeat: number,
            position: number,
            trackId: string
        ): void {
            if (
                !current ||
                loopAudioSchedule.active ||
                !cancellation.isCurrent() ||
                !changedMidiMediaTrackIds.has(trackId)
            ) {
                return;
            }
            const track = trackStore.value?.tracks.find(
                (candidate) => candidate.id === trackId && candidate.kind === 'midi'
            );
            if (!track) {
                return;
            }
            const audio = pool?.audio ?? schedulerSession.scheduledAudioClips;
            const frozen = pool?.frozen ?? schedulerSession.scheduledFrozenTracks;
            const sources = pool?.sources ?? schedulerSession.activeAudioSources;
            // Finish this track's media handoff before a later MIDI rack can
            // await. The final whole-window pass remains responsible for every
            // other track; these dedup sets keep this emission single-shot.
            scheduleAudioClips(
                fromBeat,
                toBeat,
                position,
                audio,
                frozen,
                sources,
                current,
                initial ? initialSchedulingAnchor : undefined,
                { mediaOwnerTransition: unfrozeMidiMedia, onlyTrackId: trackId }
            );
            retireSupersededMidiMedia([track], ctx, audio, frozen, sources);
        }
        let mediaOwnerTransition: boolean;
        const initialMidiEmissions: Promise<void>[] = [];
        const initialEmissionErrors: unknown[] = [];
        function observeInitialMidi(emission: Promise<void>): void {
            initialMidiEmissions.push(
                emission.catch((error: unknown) => {
                    initialEmissionErrors.push(error);
                })
            );
        }
        const previouslyNative = captureClock.isNative;
        captureClock.observe(current, readCapture());
        // A cutover can leave an already scheduled browser seam with no new
        // emission this tick. Give its audio pass the browser owner exactly once.
        if (previouslyNative && browserCapture && !seam && schedulerSession.pendingSeam) {
            stageLoopWrapTakes(current, schedulerSession.pendingSeam.seamAudioTime, { planned: true }, 'audio');
        }
        if (!openedRecording && activeRecordingRef.current.length > 0 && soundedMidiSeams.length > 0) {
            const laterClosedAfterSounded =
                (capturedJumpBoundary !== null ? 1 : 0) +
                (lateWrap && lateWrapSeamAudioTime !== null && capturedJumpBoundary === null ? lateWrapSeams : 0);
            for (const [index, entry] of soundedMidiSeams.entries()) {
                stageLoopWrapTakes(
                    current,
                    entry.seamAudioTime,
                    {
                        startBeat: entry.startBeat,
                        endBeat: entry.endBeat,
                        nextPassStartBeat: entry.nextPassStartBeat,
                        laterClosedPasses: laterClosedAfterSounded + (soundedMidiSeams.length - 1 - index),
                    },
                    'midi'
                );
            }
        }
        soundedLoopSeamRef.current = null;
        if (capturedJumpBoundary !== null) {
            stageLoopWrapTakes(current, now, capturedJumpBoundary, browserCaptureKinds);
        }
        if (capturedEditBoundary !== null) {
            stageLoopWrapTakes(current, now, capturedEditBoundary, 'audio');
        }
        // #4905 — a wrap tick's pass-span takes are staged after the punch
        // checks above, on the same law as the seam path: a punch-out due at the
        // wrap finalizes its recording this tick, and a take staged before that
        // finalization would name the punch clip with a full pass span it never
        // recorded.
        function stageLateWrapPassTakes(wrappedPassStartBeat: number): void {
            if (
                !current ||
                !lateWrap ||
                lateWrapSeamAudioTime === null ||
                activeRecordingRef.current.length === 0 ||
                capturedJumpBoundary !== null
            ) {
                return;
            }
            // One take per seam crossed: the recorder kept capturing through
            // every pass the audio played, and each closes at its own seam.
            for (let seamIndex = 0; seamIndex < lateWrapSeams; seamIndex++) {
                stageLoopWrapTakes(
                    current,
                    lateWrapSeamAudioTime + seamIndex * lateWrapPassSeconds,
                    {
                        endBeat: editPassEndBeat,
                        nextPassStartBeat: editPassEndBeat === undefined ? undefined : wrappedPassStartBeat,
                        laterClosedPasses: lateWrapSeams - 1 - seamIndex,
                    },
                    capturedEditBoundary !== null ? 'midi' : browserCaptureKinds
                );
            }
        }
        if (seam) {
            // Staged here rather than in the detection branch, after the punch
            // checks above: a punch-out due at the seam instant finalizes its
            // recording this tick, and a take staged before that finalization
            // would name the punch clip with a full pass span it never
            // recorded. A recording that continues across the seam — no punch
            // out, or a punch-out past the loop end — still gets its pass-span
            // take here, so the staging moment moves but the staged takes do
            // not. The passes a late wrap closed this tick come first.
            if (seam.afterLateWrap) {
                stageLateWrapPassTakes(seam.passPosition);
            }
            if (!initial && browserCapture) {
                stageLoopWrapTakes(current, seam.seamAudioTime, { planned: true }, 'audio');
            }
            // Dying pass: the window remainder up to the seam, emitted against
            // the position the dying pass holds at `now`, so its last events
            // land at their own grid times — all at or before the seam instant.
            scheduleMetronome(seam.passHighWater, seam.passUpTo, seam.passPosition, current, eventSchedulingAnchor);
            const retainDyingFrozen = loopAudioSchedule.watchFrozenMidiWindow(
                dyingBufferPool,
                seam.passHighWater,
                seam.passUpTo
            );
            const dyingMidi = retainDyingFrozen(
                scheduleMidiNotes(
                    seam.passHighWater,
                    seam.passUpTo,
                    seam.passPosition,
                    dyingBufferPool?.frozen ?? schedulerSession.scheduledFrozenTracks,
                    dyingBufferPool?.sources ?? schedulerSession.activeAudioSources,
                    current,
                    currentTempo,
                    cancellation,
                    // An edit's re-emit (it opens where the cut look-ahead began), a
                    // stall's skip and a late wrap (it opens at the loop start) make
                    // this window a relocation; an ordinary seam tick continues.
                    reemitAfterEdit || skipsStalledSpan || seam.afterLateWrap,
                    initial ? preparedMidi?.midiWindow(seam.passHighWater, seam.passUpTo) : undefined,
                    initial ? initialSchedulingAnchor : undefined,
                    eventSchedulingAnchor,
                    (trackId) =>
                        reconcileCompletedMidiTrack(
                            dyingBufferPool,
                            seam.passHighWater,
                            seam.passUpTo - BEAT_EPSILON,
                            seam.passPosition,
                            trackId
                        )
                )
            );
            if (initial) {
                observeInitialMidi(dyingMidi);
            } else {
                await dyingMidi;
            }
            if (!cancellation.isCurrent()) {
                return;
            }
            mediaOwnerTransition = retireMidiMedia(dyingBufferPool) || unfrozeMidiMedia;
            // Audio clips read their window end inclusively, so shave one beat
            // epsilon: a clip sitting exactly on loopEnd is post-loopEnd
            // material and must not be started by the dying pass — the seam
            // instant it would start at is the instant the incoming pass's own
            // events are due.
            if (!loopAudioSchedule.active) {
                scheduleAudioClips(
                    seam.passHighWater,
                    seam.passUpTo - BEAT_EPSILON,
                    seam.passPosition,
                    dyingBufferPool?.audio ?? schedulerSession.scheduledAudioClips,
                    dyingBufferPool?.frozen ?? schedulerSession.scheduledFrozenTracks,
                    dyingBufferPool?.sources ?? schedulerSession.activeAudioSources,
                    current,
                    initial ? initialSchedulingAnchor : undefined,
                    { mediaOwnerTransition }
                );
            } else {
                loopAudioSchedule.recoverMappedWindow(dyingBufferPool, seam.passHighWater, seam.passUpTo, bufferInput);
            }
            // Incoming pass: the window past the seam, emitted against the
            // incoming pass's own position at `now`, so its first beat lands
            // exactly at the seam instant — ahead of the audio clock on every
            // non-stalled pass, and sample-accurate through the tempo map.
            // Before it runs, the handover between the two windows:
            //
            // The fence and the dedup clears sit here, not in the detection
            // branch, because the dying window's emission above is material
            // still to play — its events land at or before the seam instant —
            // and it must run against the dying pass's OWN dedup keys. Only
            // the incoming window may repopulate those keys: cleared one tick
            // early, the dying window's calls re-schedule the frozen tracks
            // and the clips spanning the seam at the dying position — an
            // immediate mid-buffer duplicate layered over its own fenced
            // source, whose key then blocks the incoming pass from ever
            // re-anchoring them. Sources sounding across the seam are cut at
            // the seam instant itself, not one grain late — each by its own
            // compensation (#4784): a compensated source's loop-end tail is
            // still due for that long past the seam, and the incoming pass's
            // window holds until it is done.
            stopActiveSources(schedulerSession.activeAudioSources, ctx, seam.seamAudioTime);
            schedulerSession.scheduledAudioClips.clear();
            schedulerSession.scheduledFrozenTracks.clear();
            // The dying window's emission walked the metronome's beat up to
            // its last beat before loopEnd, and `scheduleMetronome` gates on
            // `lastBeat` — left standing, that gate would swallow every
            // incoming-pass click the dying pass's beats outrank. Re-open the
            // window at loopStart. The dying window never clicks at loopEnd,
            // so the seam instant is the incoming pass's: its loopStart beat
            // clicks there with its own accent, or nothing does when
            // loopStart is not a beat.
            resetMetronomeBeat(current.loopStart);
            scheduleMetronome(current.loopStart, seam.wrappedUpTo, newPosition, current, eventSchedulingAnchor);
            // The incoming pass opens at the loop start: a relocation, so the
            // stored controllers are restored to what is in force there. The
            // dying window above already posted everything up to the seam, which
            // is why this path lifts nothing frameless.
            const retainIncomingFrozen = loopAudioSchedule.watchFrozenMidiWindow(
                incomingBufferPool,
                current.loopStart,
                seam.wrappedUpTo
            );
            const incomingMidi = retainIncomingFrozen(
                scheduleMidiNotes(
                    current.loopStart,
                    seam.wrappedUpTo,
                    newPosition,
                    incomingBufferPool?.frozen ?? schedulerSession.scheduledFrozenTracks,
                    incomingBufferPool?.sources ?? schedulerSession.activeAudioSources,
                    current,
                    currentTempo,
                    cancellation,
                    true,
                    initial ? preparedMidi?.midiWindow(current.loopStart, seam.wrappedUpTo) : undefined,
                    initial ? initialSchedulingAnchor : undefined,
                    eventSchedulingAnchor,
                    (trackId) =>
                        reconcileCompletedMidiTrack(
                            incomingBufferPool,
                            current.loopStart,
                            seam.wrappedUpTo,
                            newPosition,
                            trackId
                        )
                )
            );
            if (initial) {
                observeInitialMidi(incomingMidi);
            } else {
                await incomingMidi;
            }
            if (!cancellation.isCurrent()) {
                return;
            }
            mediaOwnerTransition = retireMidiMedia(incomingBufferPool) || unfrozeMidiMedia;
            if (!loopAudioSchedule.active) {
                scheduleAudioClips(
                    current.loopStart,
                    seam.wrappedUpTo,
                    newPosition,
                    incomingBufferPool?.audio ?? schedulerSession.scheduledAudioClips,
                    incomingBufferPool?.frozen ?? schedulerSession.scheduledFrozenTracks,
                    incomingBufferPool?.sources ?? schedulerSession.activeAudioSources,
                    current,
                    initial ? initialSchedulingAnchor : undefined,
                    { mediaOwnerTransition }
                );
            } else {
                loopAudioSchedule.recoverMappedWindow(
                    incomingBufferPool,
                    current.loopStart,
                    seam.wrappedUpTo,
                    bufferInput
                );
            }
            schedulerSession.lastScheduledBeat = seam.wrappedUpTo;
        } else {
            stageLateWrapPassTakes(newPosition);
            // The window opens at the committed position — after any follow
            // action relocation — exactly as the pre-seam code emitted it.
            const scheduleUpTo = newPosition + lookAheadBeats;
            scheduleMetronome(
                schedulerSession.lastScheduledBeat,
                scheduleUpTo,
                schedulerSession.accumulatedPosition,
                current,
                eventSchedulingAnchor
            );
            // A late wrap, a follow-action jump, an edit's re-emit and a stall's
            // skip open this window at their destination, so it restores the
            // stored controllers there too.
            const retainWindowFrozen = loopAudioSchedule.watchFrozenMidiWindow(
                windowBufferPool,
                schedulerSession.lastScheduledBeat,
                scheduleUpTo
            );
            const windowMidi = retainWindowFrozen(
                scheduleMidiNotes(
                    schedulerSession.lastScheduledBeat,
                    scheduleUpTo,
                    schedulerSession.accumulatedPosition,
                    windowBufferPool?.frozen ?? schedulerSession.scheduledFrozenTracks,
                    windowBufferPool?.sources ?? schedulerSession.activeAudioSources,
                    current,
                    currentTempo,
                    cancellation,
                    lateWrap || jumpToPosition !== null || reemitAfterEdit || skipsStalledSpan,
                    initial ? preparedMidi?.midiWindow(schedulerSession.lastScheduledBeat, scheduleUpTo) : undefined,
                    initial ? initialSchedulingAnchor : undefined,
                    eventSchedulingAnchor,
                    (trackId) =>
                        reconcileCompletedMidiTrack(
                            windowBufferPool,
                            schedulerSession.lastScheduledBeat,
                            scheduleUpTo,
                            schedulerSession.accumulatedPosition,
                            trackId
                        )
                )
            );
            if (initial) {
                observeInitialMidi(windowMidi);
            } else {
                await windowMidi;
            }
            if (!cancellation.isCurrent()) {
                return;
            }
            mediaOwnerTransition = retireMidiMedia(windowBufferPool) || unfrozeMidiMedia;
            if (!loopAudioSchedule.active) {
                scheduleAudioClips(
                    schedulerSession.lastScheduledBeat,
                    scheduleUpTo,
                    schedulerSession.accumulatedPosition,
                    windowBufferPool?.audio ?? schedulerSession.scheduledAudioClips,
                    windowBufferPool?.frozen ?? schedulerSession.scheduledFrozenTracks,
                    windowBufferPool?.sources ?? schedulerSession.activeAudioSources,
                    current,
                    initial ? initialSchedulingAnchor : undefined,
                    {
                        mediaOwnerTransition,
                        rollingSchedulingAnchor: !initial && !current.isLooping ? eventSchedulingAnchor : undefined,
                    }
                );
            } else {
                loopAudioSchedule.recoverMappedWindow(
                    windowBufferPool,
                    schedulerSession.lastScheduledBeat,
                    scheduleUpTo,
                    bufferInput
                );
            }
            schedulerSession.lastScheduledBeat = scheduleUpTo;
        }
        loopAudioSchedule.fence();
        // Prepared MIDI has no external await: both passes and all audio were
        // emitted in this turn. Observe its error receipts only after emission.
        if (initial) {
            await Promise.all(initialMidiEmissions);
            if (initialEmissionErrors.length > 0) {
                throw initialEmissionErrors[0];
            }
            if (!cancellation.isCurrent()) {
                return;
            }
        }
        // applyAutomation runs first and returns the tracks whose fader gain it
        // composed (VCA multiplier folded in); applyVcaGains then drives only the
        // VCA-member tracks it did NOT write, so the two never race the fader.
        // These appliers drive what is audible, so they follow the published
        // clock — the dying pass on a seam tick and while the seam is still
        // pending — not the scheduler's negative-phase integration.
        const beforeAutomation = readLastObservationSequence();
        const gainAutomatedTrackIds = applyAutomation(publishedBeat);
        applyVcaGains(gainAutomatedTrackIds);
        // FX-5 — same per-tick recompute discipline applyAutomation uses for its
        // compensation: a latency change anywhere (native plugin push, device
        // added/removed/bypassed) moves the sidechain key alignment within one
        // grain instead of holding a stale value for the rest of the session.
        refreshSidechainAlignment();
        applyModulation(publishedBeat);
        // Hand modulation the values applyAutomation just applied, so a
        // param both automated and modulated combines onto the value the engine
        // actually holds rather than a separately recomputed raw curve value.
        // deviceReadBeatByTrack keeps indexAutomatedBases's clip gate and curve
        // read on the same compensated clock applyAutomation used for its own
        // device-family lanes this tick (#4684).
        applyModulationToEngine(publishedBeat, schedulerSession.discontinuityEpoch, appliedAutomationBases, {
            deviceReadBeats: deviceReadBeatByTrack,
            didWriteAutomation: (deviceId, parameterId) =>
                (appliedAutomationWriteSequences.get(deviceId)?.get(parameterId) ?? 0) > beforeAutomation,
        });
        scheduleAdjustmentLayers(publishedBeat);
    }

    function startWorker(): void {
        if (!cancellation.isCurrent()) {
            return;
        }
        let worker = schedulerSession.worker;
        if (!worker) {
            worker = new Worker(new URL('../../workers/schedulerWorker.ts', import.meta.url), {
                type: 'module',
            });
            schedulerSession.worker = worker;
        }
        worker.onmessage = (event: MessageEvent) => {
            const receivedAtMs = highResolutionEpochMs();
            const message: unknown = event.data;
            if (
                !isSchedulerWorkerTick(message, receivedAtMs) ||
                message.generation !== schedulerGeneration ||
                schedulerSession.generation !== schedulerGeneration
            ) {
                return;
            }
            schedulerTimingDiagnostics.recordTickMessage(
                message.sequence,
                message.scheduledAtMs,
                message.sentAtMs,
                receivedAtMs
            );
            // After a tick that ran longer than the grain, every message the
            // Worker sent before that tick settled was queued behind it, and is
            // dropped: running a full tick for each, back to back, never lets
            // the main thread back to the event loop once per-tick work exceeds
            // the grain (#6823). The cost under overload is that the catch-up
            // tick starts at the first Worker message after settlement, up to
            // one grain later than running a queued message at once; that idle
            // gap is what returns the thread to the event loop. After a tick
            // inside the grain, every message is admitted.
            if (lastTickOverran && message.sentAtMs < lastTickSettledAtMs) {
                schedulerTimingDiagnostics.recordTickSkippedBehindOverrun();
                return;
            }
            tick().catch((error: unknown) => {
                logger.error(new Error('Transport scheduler tick failed', { cause: error }));
            });
        };
        worker.postMessage({ type: 'start', interval: grainMs, generation: schedulerGeneration });
    }
    if (!preparedInitial) {
        startWorker();
        return undefined;
    }
    const cancelInitialEmission = () => {
        if (preparedInitial.ownsSession()) {
            loopAudioSchedule.reset();
            stopActiveSources(schedulerSession.activeAudioSources, ctx);
            stopAllScheduled();
        }
    };
    // Opened just before the emission so nothing between can strand it open.
    const closeInitialEmission = initialEmissionRetirements.open();
    const settleInitialEmission = () => {
        initialEmissionPending = false;
        closeInitialEmission();
    };
    return tick(true).then(
        () => {
            if (!preparedMidi?.isCurrent() || !cancellation.isCurrent()) {
                cancelInitialEmission();
                settleInitialEmission();
                return false;
            }
            settleInitialEmission();
            startWorker();
            return true;
        },
        (error: unknown) => {
            cancelInitialEmission();
            settleInitialEmission();
            logger.error(new Error('Initial playback emission failed', { cause: error }));
            return false;
        }
    );
}

// Vite HMR: dispose all scheduler holders before this module is replaced so a
// reload never leaves an orphaned worker ticking against stale closures or a
// pool of GainNodes bound to a discarded AudioContext. Registered here — not in
// disposePlayheadScheduler.ts — because this is the scheduler module in the
// production import graph (via transportControls), so the hook actually runs;
// editing any module this file imports (schedulerSession, the scheduling
// helpers) invalidates this module and fires the hook, matching the coverage
// the pre-split monolith had.
import.meta.hot?.dispose(() => {
    disposePlayheadScheduler();
});
