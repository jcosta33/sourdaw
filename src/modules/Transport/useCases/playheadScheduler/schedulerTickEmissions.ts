import { readLastObservationSequence } from '#/infra/ordering/observationSequence';
import { readAudioEngine, scheduleAdjustmentLayers, refreshSidechainAlignment } from '#/modules/AudioEngine/useCases';
import { applyModulation, applyModulationToEngine } from '#/modules/Automation/useCases';

import { secondsBetweenBeats } from '../../models/TempoMap';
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
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { type PreparedInitialBrowserPlayback } from './prepareInitialBrowserPlayback';
import { SCHEDULE_AHEAD_SECONDS } from './projectLoopSeamWindow';
import { schedulerSession } from './schedulerSession';
import {
    type SchedulerMidiEmissionWatch,
    type SchedulerRecordingOutcome,
    type SchedulerRuntime,
    type SchedulerTickContext,
} from './schedulerSessionContext';
import { schedulerTickRecording } from './schedulerTickRecording';
import { emitSchedulerWindows } from './schedulerWindowEmission';

function createInitialMidiEmissionWatch(): SchedulerMidiEmissionWatch {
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

function writeSchedulerClockState(runtime: SchedulerRuntime, tick: SchedulerTickContext): void {
    const { schedulerGeneration } = runtime;
    const { changes, current, lateWrap, lateWrapSeams, liveChanges, now, publishedBeat } = tick;
    playheadClockRef.beat = publishedBeat;
    playheadClockRef.audioTimeSeconds = now;
    schedulerSession.browserPreviewClock = {
        relocationEpoch: schedulerSession.previewRelocationEpoch,
        loop: current.isLooping ? { start: current.loopStart, end: current.loopEnd } : null,
        tempo: current.tempo,
        tempoChanges: liveChanges,
    };
    // A late wrap (or the seam-edit re-anchor) commits its wrapped position
    // this tick, so the published beat above is the first wrapped one and the
    // wrap count moves with it, before a seam the wrapped pass already reaches
    // is published under the pass after it.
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
}

function observePublishedCaptureClock(tick: SchedulerTickContext): void {
    const {
        browserCapture,
        changes,
        current,
        editPassEndBeat,
        jumpToPosition,
        lateWrap,
        lateWrapSeamAudioTime,
        now,
        publishedBeat,
    } = tick;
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
}

function publishTransportInfo(tick: SchedulerTickContext): void {
    const { changes, current, currentTempo, nativeCaptureBeat, publishedBeat } = tick;
    // The cursor follows the transport that is producing the sound. While the
    // native engine is that transport it reports where it actually rendered to
    // — loop wraps included — and this integration is only the scheduling
    // clock; the rest of the time there is no engine reading and the two are
    // the same number.
    playheadPositionRef.current = nativeCaptureBeat ?? publishedBeat;
    // Sync to AudioEngine for real-time DSP (SAB-backed). The beat goes over
    // with the seconds it maps to, because a worklet cannot integrate the tempo
    // map.
    readAudioEngine().setTransportInfo(
        publishedBeat,
        secondsBetweenBeats(changes, 0, publishedBeat, current.tempo),
        currentTempo,
        current.isPlaying,
        current.loopStart,
        current.loopEnd,
        current.isLooping
    );
}

function publishSchedulerClock(runtime: SchedulerRuntime, tick: SchedulerTickContext): boolean {
    if (!transportStore.value?.isPlaying || !runtime.cancellation.isCurrent()) {
        return false;
    }
    writeSchedulerClockState(runtime, tick);
    observePublishedCaptureClock(tick);
    publishTransportInfo(tick);
    return true;
}

function applySchedulerAutomation(tick: SchedulerTickContext): void {
    const { publishedBeat } = tick;
    const beforeAutomation = readLastObservationSequence();
    const gainAutomatedTrackIds = applyAutomation(publishedBeat);
    applyVcaGains(gainAutomatedTrackIds);
    // FX-5 — same per-tick recompute discipline applyAutomation uses for its
    // compensation: a latency change anywhere moves the sidechain key alignment
    // within one grain instead of holding a stale value for the rest of the session.
    refreshSidechainAlignment();
    applyModulation(publishedBeat);
    // Hand modulation the values applyAutomation just applied, so a param both
    // automated and modulated combines onto the value the engine actually holds.
    applyModulationToEngine(publishedBeat, schedulerSession.discontinuityEpoch, appliedAutomationBases, {
        deviceReadBeats: deviceReadBeatByTrack,
        didWriteAutomation: (deviceId, parameterId) =>
            (appliedAutomationWriteSequences.get(deviceId)?.get(parameterId) ?? 0) > beforeAutomation,
    });
    scheduleAdjustmentLayers(publishedBeat);
}

function applyInitialRecordingAnchors(
    tick: SchedulerTickContext,
    anchors: SchedulerRecordingOutcome['initialRecordingAnchors']
): void {
    for (const anchor of anchors) {
        anchor.contextSeconds = tick.now;
        anchor.songSeconds = secondsBetweenBeats(tick.changes, 0, tick.publishedBeat, tick.current.tempo);
    }
}

function applyInitialSeamAnchor(tick: SchedulerTickContext, preparedInitial: PreparedInitialBrowserPlayback): void {
    if (!tick.seam || !preparedInitial.seam) {
        return;
    }
    tick.seam.seamAudioTime = tick.now + preparedInitial.seam.secondsToSeam;
    schedulerSession.pendingSeam = {
        seamAudioTime: tick.seam.seamAudioTime,
        anchorAudioTime: tick.now,
        anchorPosition: tick.seam.passPosition,
        destinationBeat: tick.current.loopStart,
        destinationSongSeconds: secondsBetweenBeats(tick.changes, 0, tick.current.loopStart, tick.current.tempo),
    };
    schedulerSession.lastLoopSeamAudioTime = tick.seam.seamAudioTime;
}

function finishInitialEmission(
    runtime: SchedulerRuntime,
    tick: SchedulerTickContext,
    finalizePassClocks: ReturnType<typeof schedulerTickRecording.stageLoopWrapTakes>
): boolean {
    runtime.loopAudioSchedule.refill({
        transport: tick.current,
        changes: tick.changes,
        position: tick.publishedBeat,
        audioTime: tick.now,
    });
    if (!publishSchedulerClock(runtime, tick)) {
        return false;
    }
    runtime.onRoll?.(tick.now, tick.publishedBeat);
    if (!runtime.cancellation.isCurrent()) {
        return false;
    }
    if (tick.seam) {
        const seamAudioTime = tick.seam.seamAudioTime;
        if (finalizePassClocks.some((finalize) => !finalize(seamAudioTime))) {
            throw new Error('Initial recording pass no longer owns its capture clock');
        }
    }
    return true;
}

type InitialEmissionInput = {
    runtime: SchedulerRuntime;
    tick: SchedulerTickContext;
    recordingOutcome: SchedulerRecordingOutcome;
    browserCaptureKinds: 'all' | 'audio' | 'midi';
    preparedInitial: PreparedInitialBrowserPlayback;
};

async function prepareInitialEmission(input: InitialEmissionInput): Promise<boolean> {
    const { runtime, tick, recordingOutcome, browserCaptureKinds, preparedInitial } = input;
    if (!recordingOutcome.openedRecording && !runtime.cancellation.isCurrent()) {
        return false;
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
        return false;
    }
    tick.now = runtime.ctx.currentTime + SCHEDULE_AHEAD_SECONDS;
    runtime.initialSchedulingAnchor = tick.now;
    schedulerSession.lastTickTime = tick.now;
    applyInitialRecordingAnchors(tick, recordingOutcome.initialRecordingAnchors);
    applyInitialSeamAnchor(tick, preparedInitial);
    return finishInitialEmission(runtime, tick, finalizePassClocks);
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
    if (tick.initial && runtime.preparedInitial) {
        const prepared = await prepareInitialEmission({
            runtime,
            tick,
            recordingOutcome,
            browserCaptureKinds,
            preparedInitial: runtime.preparedInitial,
        });
        if (!prepared) {
            return;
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
