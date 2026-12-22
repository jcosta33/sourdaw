import { activeRecordingRef, trackStore } from '#/modules/Arrangement/stores';

import { BEAT_EPSILON } from '../../models/TempoMap';
import { resetMetronomeBeat } from '../scheduling/resetMetronomeBeat';
import { scheduleAudioClips } from '../scheduling/scheduleAudioClips';
import { scheduleMetronome } from '../scheduling/scheduleMetronome';
import { scheduleMidiNotes } from '../scheduling/scheduleMidiNotes';

import { retireSupersededMidiMedia } from './retireSupersededMidiMedia';
import { schedulerSession, stopActiveSources } from './schedulerSession';
import {
    type LoopSeamEmission,
    type SchedulerMidiEmissionWatch,
    type SchedulerRuntime,
    type SchedulerTickContext,
} from './schedulerSessionContext';
import { schedulerTickRecording } from './schedulerTickRecording';

type LoopAudioPool = ReturnType<SchedulerRuntime['loopAudioSchedule']['poolAt']>;
type LoopAudioBufferInput = Parameters<SchedulerRuntime['loopAudioSchedule']['refill']>[0];

type MidiWindowEmission = {
    pool: LoopAudioPool;
    fromBeat: number;
    toBeat: number;
    position: number;
    reconcileToBeat: number;
    opensAtRelocation: boolean;
};

type AudioWindowEmission = {
    pool: LoopAudioPool;
    fromBeat: number;
    toBeat: number;
    recoverToBeat: number;
    position: number;
    includeRollingSchedulingAnchor: boolean;
};

type WindowEmissionContext = {
    runtime: SchedulerRuntime;
    tick: SchedulerTickContext;
    browserCaptureKinds: 'all' | 'audio' | 'midi';
    initialMidiWatch: SchedulerMidiEmissionWatch;
    eventSchedulingAnchor: number;
    dyingBufferPool: LoopAudioPool;
    incomingBufferPool: LoopAudioPool | null;
    windowBufferPool: LoopAudioPool;
    bufferInput: LoopAudioBufferInput;
    mediaOwnerTransition: boolean;
};

function createWindowEmissionContext(
    runtime: SchedulerRuntime,
    tick: SchedulerTickContext,
    browserCaptureKinds: 'all' | 'audio' | 'midi',
    initialMidiWatch: SchedulerMidiEmissionWatch
): WindowEmissionContext {
    const { loopAudioSchedule } = runtime;
    const eventSchedulingAnchor = tick.now;
    if (!tick.initial) {
        loopAudioSchedule.refill({
            transport: tick.current,
            changes: tick.changes,
            position: tick.publishedBeat,
            audioTime: tick.now,
        });
    }
    const dyingBufferPool = loopAudioSchedule.poolAt(tick.now);
    const incomingBufferPool = tick.seam ? loopAudioSchedule.poolAt(tick.seam.seamAudioTime, true) : null;
    let windowBufferPool = dyingBufferPool;
    if (schedulerSession.pendingSeam) {
        windowBufferPool = loopAudioSchedule.poolAt(schedulerSession.pendingSeam.seamAudioTime, true);
    }
    const bufferInput: LoopAudioBufferInput = {
        transport: tick.current,
        changes: tick.changes,
        position: tick.publishedBeat,
        audioTime: tick.now,
    };
    return {
        runtime,
        tick,
        browserCaptureKinds,
        initialMidiWatch,
        eventSchedulingAnchor,
        dyingBufferPool,
        incomingBufferPool,
        windowBufferPool,
        bufferInput,
        mediaOwnerTransition: false,
    };
}

function windowMediaForPool(pool: LoopAudioPool) {
    return {
        audio: pool?.audio ?? schedulerSession.scheduledAudioClips,
        frozen: pool?.frozen ?? schedulerSession.scheduledFrozenTracks,
        sources: pool?.sources ?? schedulerSession.activeAudioSources,
    };
}

function retireWindowMidiMedia(context: WindowEmissionContext, pool: LoopAudioPool): boolean {
    if (context.runtime.loopAudioSchedule.active || !context.runtime.cancellation.isCurrent()) {
        return false;
    }
    const media = windowMediaForPool(pool);
    return retireSupersededMidiMedia(
        trackStore.value?.tracks.filter((track) => track.kind === 'midi') ?? [],
        context.runtime.ctx,
        media.audio,
        media.frozen,
        media.sources
    );
}

function reconcileCompletedMidiWindow(
    context: WindowEmissionContext,
    window: MidiWindowEmission,
    trackId: string
): void {
    const { tick, runtime } = context;
    if (
        runtime.loopAudioSchedule.active ||
        !runtime.cancellation.isCurrent() ||
        !tick.changedMidiMediaTrackIds.has(trackId)
    ) {
        return;
    }
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId && candidate.kind === 'midi');
    if (!track) {
        return;
    }
    const media = windowMediaForPool(window.pool);
    // Finish this track's media handoff before a later MIDI rack can await.
    scheduleAudioClips(
        window.fromBeat,
        window.reconcileToBeat,
        window.position,
        media.audio,
        media.frozen,
        media.sources,
        tick.current,
        tick.initial ? runtime.initialSchedulingAnchor : undefined,
        { mediaOwnerTransition: tick.unfrozeMidiMedia, onlyTrackId: trackId }
    );
    retireSupersededMidiMedia([track], runtime.ctx, media.audio, media.frozen, media.sources);
}

function stageWindowBoundaryTakes(context: WindowEmissionContext): void {
    const { runtime, tick } = context;
    const previouslyNative = runtime.captureClock.isNative;
    runtime.captureClock.observe(tick.current, runtime.readCapture());
    // A cutover can leave an already scheduled browser seam with no new
    // emission this tick. Give its audio pass the browser owner exactly once.
    if (previouslyNative && tick.browserCapture && !tick.seam && schedulerSession.pendingSeam) {
        schedulerTickRecording.stageLoopWrapTakes(
            tick.current,
            schedulerSession.pendingSeam.seamAudioTime,
            { planned: true },
            'audio'
        );
    }
    if (tick.capturedJumpBoundary !== null) {
        schedulerTickRecording.stageLoopWrapTakes(
            tick.current,
            tick.now,
            tick.capturedJumpBoundary,
            context.browserCaptureKinds
        );
    }
    if (tick.capturedEditBoundary !== null) {
        schedulerTickRecording.stageLoopWrapTakes(
            tick.current,
            tick.now,
            tick.capturedEditBoundary,
            context.browserCaptureKinds
        );
    }
}

function stageLateWrapPassTakes(context: WindowEmissionContext, wrappedPassStartBeat: number): void {
    const { tick } = context;
    if (
        !tick.lateWrap ||
        tick.lateWrapSeamAudioTime === null ||
        activeRecordingRef.current.length === 0 ||
        tick.capturedJumpBoundary !== null ||
        tick.capturedEditBoundary !== null
    ) {
        return;
    }
    // One take per seam crossed: the recorder kept capturing through every
    // pass the audio played, and each closes at its own seam.
    for (let seamIndex = 0; seamIndex < tick.lateWrapSeams; seamIndex++) {
        schedulerTickRecording.stageLoopWrapTakes(
            tick.current,
            tick.lateWrapSeamAudioTime + seamIndex * tick.lateWrapPassSeconds,
            {
                endBeat: tick.editPassEndBeat,
                nextPassStartBeat: tick.editPassEndBeat === undefined ? undefined : wrappedPassStartBeat,
                laterClosedPasses: tick.lateWrapSeams - 1 - seamIndex,
            },
            context.browserCaptureKinds
        );
    }
}

async function emitMidiWindow(context: WindowEmissionContext, window: MidiWindowEmission): Promise<boolean> {
    const { runtime, tick } = context;
    const retainFrozen = runtime.loopAudioSchedule.watchFrozenMidiWindow(window.pool, window.fromBeat, window.toBeat);
    const midi = retainFrozen(
        scheduleMidiNotes(
            window.fromBeat,
            window.toBeat,
            window.position,
            window.pool?.frozen ?? schedulerSession.scheduledFrozenTracks,
            window.pool?.sources ?? schedulerSession.activeAudioSources,
            tick.current,
            tick.currentTempo,
            runtime.cancellation,
            window.opensAtRelocation,
            tick.initial ? runtime.preparedMidi?.midiWindow(window.fromBeat, window.toBeat) : undefined,
            tick.initial ? runtime.initialSchedulingAnchor : undefined,
            context.eventSchedulingAnchor,
            (trackId) => reconcileCompletedMidiWindow(context, window, trackId)
        )
    );
    if (tick.initial) {
        context.initialMidiWatch.observe(midi);
    } else {
        await midi;
    }
    return runtime.cancellation.isCurrent();
}

function emitAudioWindow(context: WindowEmissionContext, window: AudioWindowEmission): void {
    const { runtime, tick } = context;
    context.mediaOwnerTransition = retireWindowMidiMedia(context, window.pool) || tick.unfrozeMidiMedia;
    if (runtime.loopAudioSchedule.active) {
        runtime.loopAudioSchedule.recoverMappedWindow(
            window.pool,
            window.fromBeat,
            window.recoverToBeat,
            context.bufferInput
        );
        return;
    }
    const media = windowMediaForPool(window.pool);
    const options: Parameters<typeof scheduleAudioClips>[8] = {
        mediaOwnerTransition: context.mediaOwnerTransition,
    };
    if (window.includeRollingSchedulingAnchor) {
        options.rollingSchedulingAnchor =
            !tick.initial && !tick.current.isLooping ? context.eventSchedulingAnchor : undefined;
    }
    scheduleAudioClips(
        window.fromBeat,
        window.toBeat,
        window.position,
        media.audio,
        media.frozen,
        media.sources,
        tick.current,
        tick.initial ? runtime.initialSchedulingAnchor : undefined,
        options
    );
}

function seamDyingWindows(context: WindowEmissionContext, seam: LoopSeamEmission) {
    const midiWindow: MidiWindowEmission = {
        pool: context.dyingBufferPool,
        fromBeat: seam.passHighWater,
        toBeat: seam.passUpTo,
        position: seam.passPosition,
        reconcileToBeat: seam.passUpTo - BEAT_EPSILON,
        opensAtRelocation: context.tick.reemitAfterEdit || context.tick.skipsStalledSpan || seam.afterLateWrap,
    };
    const audioWindow: AudioWindowEmission = {
        pool: context.dyingBufferPool,
        fromBeat: seam.passHighWater,
        toBeat: seam.passUpTo - BEAT_EPSILON,
        recoverToBeat: seam.passUpTo,
        position: seam.passPosition,
        includeRollingSchedulingAnchor: false,
    };
    return { midiWindow, audioWindow };
}

function seamIncomingWindows(context: WindowEmissionContext, seam: LoopSeamEmission) {
    const midiWindow: MidiWindowEmission = {
        pool: context.incomingBufferPool,
        fromBeat: context.tick.current.loopStart,
        toBeat: seam.wrappedUpTo,
        position: context.tick.newPosition,
        reconcileToBeat: seam.wrappedUpTo,
        opensAtRelocation: true,
    };
    const audioWindow: AudioWindowEmission = {
        pool: context.incomingBufferPool,
        fromBeat: context.tick.current.loopStart,
        toBeat: seam.wrappedUpTo,
        recoverToBeat: seam.wrappedUpTo,
        position: context.tick.newPosition,
        includeRollingSchedulingAnchor: false,
    };
    return { midiWindow, audioWindow };
}

async function emitDyingSeamWindow(context: WindowEmissionContext, seam: LoopSeamEmission): Promise<boolean> {
    const { tick } = context;
    scheduleMetronome(
        seam.passHighWater,
        seam.passUpTo,
        seam.passPosition,
        tick.current,
        context.eventSchedulingAnchor
    );
    const windows = seamDyingWindows(context, seam);
    if (!(await emitMidiWindow(context, windows.midiWindow))) {
        return false;
    }
    emitAudioWindow(context, windows.audioWindow);
    return true;
}

function handoverSeamWindows(context: WindowEmissionContext, seam: LoopSeamEmission): void {
    const { tick, runtime } = context;
    stopActiveSources(schedulerSession.activeAudioSources, runtime.ctx, seam.seamAudioTime);
    schedulerSession.scheduledAudioClips.clear();
    schedulerSession.scheduledFrozenTracks.clear();
    resetMetronomeBeat(tick.current.loopStart);
    scheduleMetronome(
        tick.current.loopStart,
        seam.wrappedUpTo,
        tick.newPosition,
        tick.current,
        context.eventSchedulingAnchor
    );
}

async function emitIncomingSeamWindow(context: WindowEmissionContext, seam: LoopSeamEmission): Promise<boolean> {
    const windows = seamIncomingWindows(context, seam);
    if (!(await emitMidiWindow(context, windows.midiWindow))) {
        return false;
    }
    emitAudioWindow(context, windows.audioWindow);
    return true;
}

async function emitSeamWindow(context: WindowEmissionContext, seam: LoopSeamEmission): Promise<boolean> {
    if (seam.afterLateWrap) {
        stageLateWrapPassTakes(context, seam.passPosition);
    }
    if (!context.tick.initial) {
        schedulerTickRecording.stageLoopWrapTakes(
            context.tick.current,
            seam.seamAudioTime,
            { planned: true },
            context.browserCaptureKinds
        );
    }
    if (!(await emitDyingSeamWindow(context, seam))) {
        return false;
    }
    handoverSeamWindows(context, seam);
    if (!(await emitIncomingSeamWindow(context, seam))) {
        return false;
    }
    schedulerSession.lastScheduledBeat = seam.wrappedUpTo;
    return true;
}

async function emitPlainWindow(context: WindowEmissionContext): Promise<boolean> {
    const { tick } = context;
    stageLateWrapPassTakes(context, tick.newPosition);
    const scheduleUpTo = tick.newPosition + tick.lookAheadBeats;
    scheduleMetronome(
        schedulerSession.lastScheduledBeat,
        scheduleUpTo,
        schedulerSession.accumulatedPosition,
        tick.current,
        context.eventSchedulingAnchor
    );
    const midiWindow: MidiWindowEmission = {
        pool: context.windowBufferPool,
        fromBeat: schedulerSession.lastScheduledBeat,
        toBeat: scheduleUpTo,
        position: schedulerSession.accumulatedPosition,
        reconcileToBeat: scheduleUpTo,
        opensAtRelocation:
            tick.lateWrap || tick.jumpToPosition !== null || tick.reemitAfterEdit || tick.skipsStalledSpan,
    };
    if (!(await emitMidiWindow(context, midiWindow))) {
        return false;
    }
    emitAudioWindow(context, {
        pool: context.windowBufferPool,
        fromBeat: schedulerSession.lastScheduledBeat,
        toBeat: scheduleUpTo,
        recoverToBeat: scheduleUpTo,
        position: schedulerSession.accumulatedPosition,
        includeRollingSchedulingAnchor: true,
    });
    schedulerSession.lastScheduledBeat = scheduleUpTo;
    return true;
}

export async function emitSchedulerWindows(
    runtime: SchedulerRuntime,
    tick: SchedulerTickContext,
    browserCaptureKinds: 'all' | 'audio' | 'midi',
    initialMidiWatch: SchedulerMidiEmissionWatch
): Promise<void> {
    const context = createWindowEmissionContext(runtime, tick, browserCaptureKinds, initialMidiWatch);
    stageWindowBoundaryTakes(context);
    const completed = tick.seam ? await emitSeamWindow(context, tick.seam) : await emitPlainWindow(context);
    if (completed) {
        runtime.loopAudioSchedule.fence();
    }
}
