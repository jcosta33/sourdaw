import { readLastObservationSequence } from '#/infra/ordering/observationSequence';
import { activeRecordingRef, trackStore } from '#/modules/Arrangement/stores';
import { readAudioEngine, scheduleAdjustmentLayers, refreshSidechainAlignment } from '#/modules/AudioEngine/useCases';
import { applyModulation, applyModulationToEngine } from '#/modules/Automation/useCases';

import { BEAT_EPSILON, secondsBetweenBeats } from '../../models/TempoMap';
import { playheadClockRef, releasePlayheadClockHold } from '../../stores/playheadClockRef';
import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { transportStore } from '../../stores/transportStore';
import {
    appliedAutomationBases,
    appliedAutomationWriteSequences,
} from '../scheduling/applyAutomation/appliedAutomationBases';
import { applyAutomation } from '../scheduling/applyAutomation/applyAutomation';
import { applyVcaGains } from '../scheduling/applyAutomation/applyVcaGains';
import { deviceReadBeatByTrack } from '../scheduling/applyAutomation/deviceReadBeatByTrack';
import { resetMetronomeBeat } from '../scheduling/resetMetronomeBeat';
import { scheduleAudioClips } from '../scheduling/scheduleAudioClips';
import { scheduleMetronome } from '../scheduling/scheduleMetronome';
import { scheduleMidiNotes } from '../scheduling/scheduleMidiNotes';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { SCHEDULE_AHEAD_SECONDS } from './projectLoopSeamWindow';
import { retireSupersededMidiMedia } from './retireSupersededMidiMedia';
import { schedulerSession, stopActiveSources } from './schedulerSession';
import { type SchedulerRuntime, type SchedulerTickContext } from './schedulerSessionContext';
import { schedulerTickRecording } from './schedulerTickRecording';

type InitialMidiEmissionWatch = {
    observe(emission: Promise<void>): void;
    settle(): Promise<void>;
};

function createInitialMidiEmissionWatch(): InitialMidiEmissionWatch {
    const emissions: Promise<void>[] = [];
    const errors: unknown[] = [];
    return {
        observe(emission: Promise<void>): void {
            emissions.push(
                emission.catch((error: unknown) => {
                    errors.push(error);
                })
            );
        },
        async settle(): Promise<void> {
            await Promise.all(emissions);
            if (errors.length > 0) {
                throw errors[0];
            }
        },
    };
}

function publishSchedulerClock(runtime: SchedulerRuntime, tick: SchedulerTickContext): boolean {
    const { cancellation, schedulerGeneration } = runtime;
    const {
        browserCapture,
        changes,
        current,
        currentTempo,
        editPassEndBeat,
        jumpToPosition,
        lateWrap,
        lateWrapSeamAudioTime,
        lateWrapSeams,
        liveChanges,
        nativeCaptureBeat,
        now,
        publishedBeat,
    } = tick;
    if (!transportStore.value?.isPlaying || !cancellation.isCurrent()) {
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

async function emitSchedulerWindows(
    runtime: SchedulerRuntime,
    tick: SchedulerTickContext,
    browserCaptureKinds: 'all' | 'audio' | 'midi',
    initialMidiWatch: InitialMidiEmissionWatch
): Promise<void> {
    const { cancellation, captureClock, ctx, loopAudioSchedule, readCapture } = runtime;
    const preparedMidi = runtime.preparedMidi;
    const initialSchedulingAnchor = runtime.initialSchedulingAnchor;
    const {
        browserCapture,
        capturedEditBoundary,
        capturedJumpBoundary,
        changes,
        current,
        currentTempo,
        editPassEndBeat,
        initial,
        jumpToPosition,
        lateWrap,
        lateWrapPassSeconds,
        lateWrapSeamAudioTime,
        lateWrapSeams,
        lookAheadBeats,
        newPosition,
        now,
        publishedBeat,
        reemitAfterEdit,
        seam,
        skipsStalledSpan,
        unfrozeMidiMedia,
        changedMidiMediaTrackIds,
    } = tick;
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
        if (loopAudioSchedule.active || !cancellation.isCurrent() || !changedMidiMediaTrackIds.has(trackId)) {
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
    const previouslyNative = captureClock.isNative;
    captureClock.observe(current, readCapture());
    // A cutover can leave an already scheduled browser seam with no new
    // emission this tick. Give its audio pass the browser owner exactly once.
    if (previouslyNative && browserCapture && !seam && schedulerSession.pendingSeam) {
        schedulerTickRecording.stageLoopWrapTakes(
            current,
            schedulerSession.pendingSeam.seamAudioTime,
            { planned: true },
            'audio'
        );
    }
    if (capturedJumpBoundary !== null) {
        schedulerTickRecording.stageLoopWrapTakes(current, now, capturedJumpBoundary, browserCaptureKinds);
    }
    if (capturedEditBoundary !== null) {
        schedulerTickRecording.stageLoopWrapTakes(current, now, capturedEditBoundary, browserCaptureKinds);
    }
    // #4905 — a wrap tick's pass-span takes are staged after the punch
    // checks above, on the same law as the seam path: a punch-out due at the
    // wrap finalizes its recording this tick, and a take staged before that
    // finalization would name the punch clip with a full pass span it never
    // recorded.
    function stageLateWrapPassTakes(wrappedPassStartBeat: number): void {
        if (
            !lateWrap ||
            lateWrapSeamAudioTime === null ||
            activeRecordingRef.current.length === 0 ||
            capturedJumpBoundary !== null ||
            capturedEditBoundary !== null
        ) {
            return;
        }
        // One take per seam crossed: the recorder kept capturing through
        // every pass the audio played, and each closes at its own seam.
        for (let seamIndex = 0; seamIndex < lateWrapSeams; seamIndex++) {
            schedulerTickRecording.stageLoopWrapTakes(
                current,
                lateWrapSeamAudioTime + seamIndex * lateWrapPassSeconds,
                {
                    endBeat: editPassEndBeat,
                    nextPassStartBeat: editPassEndBeat === undefined ? undefined : wrappedPassStartBeat,
                    laterClosedPasses: lateWrapSeams - 1 - seamIndex,
                },
                browserCaptureKinds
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
        if (!initial) {
            schedulerTickRecording.stageLoopWrapTakes(
                current,
                seam.seamAudioTime,
                { planned: true },
                browserCaptureKinds
            );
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
            initialMidiWatch.observe(dyingMidi);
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
            initialMidiWatch.observe(incomingMidi);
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
            loopAudioSchedule.recoverMappedWindow(incomingBufferPool, current.loopStart, seam.wrappedUpTo, bufferInput);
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
            initialMidiWatch.observe(windowMidi);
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
}

function applySchedulerAutomation(tick: SchedulerTickContext): void {
    const { publishedBeat } = tick;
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

export async function emitSchedulerTick(runtime: SchedulerRuntime, tick: SchedulerTickContext): Promise<void> {
    if (!tick.initial && !publishSchedulerClock(runtime, tick)) {
        return;
    }

    const recording = schedulerTickRecording.emitRecordingAndPunch(runtime, tick);
    const recordingOutcome = recording instanceof Promise ? await recording : recording;
    if (!recordingOutcome) {
        return;
    }

    const browserCaptureKinds = tick.browserCapture ? 'all' : 'midi';
    const preparedInitial = runtime.preparedInitial;
    if (tick.initial && preparedInitial) {
        if (!recordingOutcome.openedRecording && !runtime.cancellation.isCurrent()) {
            return;
        }
        let finalizePassClocks: ReturnType<typeof schedulerTickRecording.stageLoopWrapTakes> = [];
        if (tick.seam) {
            finalizePassClocks = schedulerTickRecording.stageLoopWrapTakes(
                tick.current,
                tick.seam.seamAudioTime,
                { planned: true, deferredClock: true },
                browserCaptureKinds
            );
        }
        const midiPreparation = preparedInitial.prepareMidiWindows();
        const [midi] = await Promise.all([midiPreparation, ...recordingOutcome.recordingAdmissions]);
        runtime.preparedMidi = midi;
        if (!runtime.preparedMidi || !runtime.cancellation.isCurrent()) {
            return;
        }
        tick.now = runtime.ctx.currentTime + SCHEDULE_AHEAD_SECONDS;
        runtime.initialSchedulingAnchor = tick.now;
        schedulerSession.lastTickTime = tick.now;
        for (const anchor of recordingOutcome.initialRecordingAnchors) {
            anchor.contextSeconds = tick.now;
            anchor.songSeconds = secondsBetweenBeats(tick.changes, 0, tick.publishedBeat, tick.current.tempo);
        }
        if (tick.seam && preparedInitial.seam) {
            tick.seam.seamAudioTime = tick.now + preparedInitial.seam.secondsToSeam;
            schedulerSession.pendingSeam = {
                seamAudioTime: tick.seam.seamAudioTime,
                anchorAudioTime: tick.now,
                anchorPosition: tick.seam.passPosition,
                destinationBeat: tick.current.loopStart,
                destinationSongSeconds: secondsBetweenBeats(
                    tick.changes,
                    0,
                    tick.current.loopStart,
                    tick.current.tempo
                ),
            };
            schedulerSession.lastLoopSeamAudioTime = tick.seam.seamAudioTime;
        }
        runtime.loopAudioSchedule.refill({
            transport: tick.current,
            changes: tick.changes,
            position: tick.publishedBeat,
            audioTime: tick.now,
        });
        if (!publishSchedulerClock(runtime, tick)) {
            return;
        }
        runtime.onRoll?.(tick.now, tick.publishedBeat);
        if (!runtime.cancellation.isCurrent()) {
            return;
        }
        if (tick.seam) {
            const seamAudioTime = tick.seam.seamAudioTime;
            if (finalizePassClocks.some((finalize) => !finalize(seamAudioTime))) {
                throw new Error('Initial recording pass no longer owns its capture clock');
            }
        }
    }

    const initialMidiWatch = createInitialMidiEmissionWatch();
    await emitSchedulerWindows(runtime, tick, browserCaptureKinds, initialMidiWatch);
    if (tick.initial) {
        await initialMidiWatch.settle();
        if (!runtime.cancellation.isCurrent()) {
            return;
        }
    }
    applySchedulerAutomation(tick);
}
