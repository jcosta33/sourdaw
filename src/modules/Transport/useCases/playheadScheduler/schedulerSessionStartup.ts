import { logger } from '#/infra/logger/appLogger';
import { observeRecordingPassEntry } from '#/modules/Arrangement/useCases';
import { createNativeRecordingCaptureClock, getAudioContext, stopAllScheduled } from '#/modules/AudioEngine/useCases';
import { startAutomationRecording } from '#/modules/Automation/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import { type TransportState } from '../../models/TransportState';
import { playheadClockRef, releasePlayheadClockHold } from '../../stores/playheadClockRef';
import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { soundedLoopSeamRef } from '../../stores/soundedLoopSeamRef';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { transportStore } from '../../stores/transportStore';
import { forgetHeldNoteExpression } from '../scheduling/forgetHeldNoteExpression';
import { forgetHeldSynthVoices } from '../scheduling/forgetHeldSynthVoices';
import { resetMetronomeBeat } from '../scheduling/resetMetronomeBeat';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { advanceSchedulerDiscontinuityEpoch } from './advanceSchedulerDiscontinuityEpoch';
import { createLoopAudioSchedule } from './createLoopAudioSchedule';
import { createNativeRecordingPassClock } from './createNativeRecordingPassClock';
import { getOwnedRecordingClipIds } from './getOwnedRecordingClipIds';
import { initialEmissionRetirements } from './initialEmissionRetirements';
import { loopSignatureOf } from './loopSignatureOf';
import { punchAudioPrearm } from './prearmPunchAudioInputs';
import { type PreparedInitialBrowserPlayback } from './prepareInitialBrowserPlayback';
import { INITIAL_HIGH_WATER_OFFSET_BEATS } from './projectLoopSeamWindow';
import { schedulerSession, stopActiveSources } from './schedulerSession';
import { type SchedulerLoopAudioSchedule, type SchedulerRuntime } from './schedulerSessionContext';
import { schedulerTimingDiagnostics } from './schedulerTimingDiagnostics';
import { createSchedulerWorkerLifecycle } from './schedulerWorkerLifecycle';

import type { LiveYeastIteration } from '../scheduling/liveYeastNoteContract';
import type { SchedulerCancellation } from '../scheduling/schedulerCancellation';

function createSchedulerRuntime(input: {
    state: TransportState;
    preparedInitial: PreparedInitialBrowserPlayback | undefined;
    onRoll: ((contextSeconds: number, beat: number) => void) | undefined;
    cancellation: SchedulerCancellation;
    schedulerGeneration: number;
}): SchedulerRuntime {
    const { state, preparedInitial, onRoll, cancellation, schedulerGeneration } = input;
    startAutomationRecording();

    const ctx = getAudioContext();
    schedulerSession.loopAudioSchedule?.reset();
    const loopAudioSchedule: SchedulerLoopAudioSchedule = createLoopAudioSchedule({
        context: ctx,
        isCurrent: cancellation.isCurrent,
    });
    schedulerSession.loopAudioSchedule = loopAudioSchedule;
    const captureClock = createNativeRecordingPassClock();
    const rootIdentity = captureProjectRootIdentity();
    const idleNativeClock = createNativeRecordingCaptureClock({
        identity: rootIdentity,
        isCurrent: () => captureProjectRootIdentity() === rootIdentity,
    });
    function readCapture(): ReturnType<typeof idleNativeClock.read> {
        return recordingLifecycle.readNativeCaptureClock() ?? idleNativeClock.read(ctx);
    }
    schedulerSession.observeNativeRecordingClock = () => {
        const current = transportStore.value;
        return current ? captureClock.observe(current, readCapture(), true) : false;
    };

    const runtime: SchedulerRuntime = {
        schedulerGeneration,
        cancellation,
        ctx,
        loopAudioSchedule,
        captureClock,
        readCapture,
        initialEmissionPending: preparedInitial !== undefined,
        preparedMidi: null,
        initialSchedulingAnchor: undefined,
        previousTempo: state.tempo,
        previousFrozenMidiOwners: new Map<string, string>(),
        grainMs: state.scheduleGrainMs,
        lastTickSettledAtMs: Number.NEGATIVE_INFINITY,
        lastTickOverran: false,
        preparedInitial,
        onRoll,
        tick: async () => {},
        startWorker: () => {},
    };
    const lifecycle = createSchedulerWorkerLifecycle(runtime);
    runtime.tick = lifecycle.tick;
    runtime.startWorker = lifecycle.startWorker;
    return runtime;
}

function initializeSchedulerSessionState(
    runtime: SchedulerRuntime,
    state: TransportState,
    preparedInitial: PreparedInitialBrowserPlayback | undefined
): void {
    const { captureClock, ctx, readCapture, schedulerGeneration } = runtime;

    // Drop any scheduler state inherited from a previous session before this
    // one starts ticking. A play pressed during pausePlayback's recording-flush
    // window skips the pause teardown (the stale continuation bails when
    // isPlaying flipped back), so without this the dedup Sets would keep the
    // frozen track scheduled in the old session suppressed — silent for the
    // whole new session — while the old frozen source keeps playing out of
    // sync with the restarted playhead. For every caller that came through a
    // full teardown (stop/dispose already cleared these) this is a no-op.
    punchAudioPrearm.clear();
    schedulerSession.clearScheduledAudioClips();
    schedulerSession.scheduledFrozenTracks.clear();
    schedulerSession.lastLoopSeamAudioTime = null;
    stopActiveSources(schedulerSession.activeAudioSources, ctx);
    // The expression changes the previous playback parked belong to notes that playback started: this one
    // starts none of them, and would post them against whatever sounds at their beats.
    forgetHeldNoteExpression();

    // Browser admission chooses its anchor after the first tick's asynchronous
    // prerequisites. Ordinary scheduling keeps sampling the real audio clock.
    schedulerSession.lastTickTime = ctx.currentTime;
    schedulerSession.accumulatedPosition = state.playheadPosition;
    const initialCapture = readCapture();
    if (!preparedInitial) {
        playheadClockRef.beat = state.playheadPosition;
        playheadClockRef.audioTimeSeconds = ctx.currentTime;
        if (initialCapture.carrier === 'browser' && getOwnedRecordingClipIds().length > 0) {
            observeRecordingPassEntry(state.playheadPosition, ctx.currentTime, true);
        }
    }
    playheadPositionRef.current = state.playheadPosition;
    captureClock.observe(state, initialCapture);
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

    runtime.previousTempo = state.tempo;
    runtime.previousFrozenMidiOwners = new Map<string, string>();
    runtime.grainMs = state.scheduleGrainMs;
    schedulerTimingDiagnostics.reset(runtime.grainMs);
    // When this session's last tick settled, on the clock the Worker stamps
    // `sentAtMs` with, and whether that tick ran longer than the grain. Scoped
    // to the session so a restart never inherits them.
    runtime.lastTickSettledAtMs = Number.NEGATIVE_INFINITY;
    runtime.lastTickOverran = false;
}

function startPreparedSchedulerSession(
    runtime: SchedulerRuntime,
    preparedInitial: PreparedInitialBrowserPlayback
): Promise<boolean> {
    const { ctx, loopAudioSchedule } = runtime;
    function cancelInitialEmission(): void {
        if (preparedInitial.ownsSession()) {
            loopAudioSchedule.reset();
            stopActiveSources(schedulerSession.activeAudioSources, ctx);
            stopAllScheduled();
            forgetHeldSynthVoices();
        }
    }
    // Opened just before the emission so nothing between can strand it open.
    const closeInitialEmission = initialEmissionRetirements.open();
    function settleInitialEmission(): void {
        runtime.initialEmissionPending = false;
        closeInitialEmission();
    }
    return runtime.tick(true).then(
        () => {
            if (!runtime.preparedMidi?.isCurrent() || !runtime.cancellation.isCurrent()) {
                cancelInitialEmission();
                settleInitialEmission();
                return false;
            }
            settleInitialEmission();
            runtime.startWorker();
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

export function startSchedulerSession(
    preparedInitial: PreparedInitialBrowserPlayback | undefined,
    onRoll: ((contextSeconds: number, beat: number) => void) | undefined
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
    schedulerSession.tickInFlight = false;
    const cancellation: SchedulerCancellation = {
        generation: schedulerGeneration,
        get discontinuityEpoch() {
            return schedulerSession.discontinuityEpoch;
        },
        isCurrent: () =>
            schedulerSession.generation === schedulerGeneration &&
            transportStore.value?.isPlaying === true &&
            (!runtime.initialEmissionPending ||
                (runtime.preparedMidi?.isCurrent() ?? preparedInitial?.isCurrent()) === true),
        yeastRouteLineage: preparedInitial?.yeastRouteLineage ?? new Map<string, LiveYeastIteration>(),
    };
    const runtime = createSchedulerRuntime({
        state,
        preparedInitial,
        onRoll,
        cancellation,
        schedulerGeneration,
    });
    initializeSchedulerSessionState(runtime, state, preparedInitial);
    if (!preparedInitial) {
        runtime.startWorker();
        return undefined;
    }
    return startPreparedSchedulerSession(runtime, preparedInitial);
}
