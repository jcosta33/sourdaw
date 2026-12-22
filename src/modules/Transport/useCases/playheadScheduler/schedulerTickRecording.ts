import { logger } from '#/infra/logger/appLogger';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import {
    captureRecordingCommitRetirement,
    commitRecording,
    discardRecording,
    stageRecordingTake,
    startRecording,
    updateClip,
} from '#/modules/Arrangement/useCases';
import { cacheAudioBuffer, getCompensationDelay, startAudioRecording } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { beatAtSecondsFromAnchor, secondsBetweenBeats } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';
import { updateTransportState } from '../../repositories/transport/updateTransportState';
import { playheadClockRef } from '../../stores/playheadClockRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { transportStore } from '../../stores/transportStore';
import { commitRecoveredAudioRecording } from '../transportControls/commitRecoveredAudioRecording';
import { createAutomaticPunchEnding } from '../transportControls/createAutomaticPunchEnding';
import { createRecordingCaptureClocks } from '../transportControls/createRecordingCaptureClocks';
import { isTakeTargetTrack } from '../transportControls/isTakeTargetTrack';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { closeAutomaticPunch } from './closeAutomaticPunch';
import { initialEmissionRetirements } from './initialEmissionRetirements';
import { nativeRecordingEntry } from './nativeRecordingEntry';
import { opensPunchIn } from './opensPunchIn';
import { schedulerSession } from './schedulerSession';
import {
    type SchedulerRecordingOutcome,
    type SchedulerRuntime,
    type SchedulerTickContext,
    type SchedulerTrack,
} from './schedulerSessionContext';

type RecordingClip = ReturnType<typeof startRecording>[number];
type AudioRecordingTrack = SchedulerTrack;
type MidiRecordingTrack = SchedulerTrack;
type RecordingLane = NonNullable<typeof takeLaneStore.value>['lanes'][number];
type RecordingEmission = SchedulerRecordingOutcome;
type RecordingPhase = {
    runtime: SchedulerRuntime;
    tick: SchedulerTickContext;
    emission: RecordingEmission;
};
type WrapBoundary = {
    planned?: boolean;
    endBeat?: number;
    nextPassStartBeat?: number;
    deferredClock?: boolean;
    laterClosedPasses?: number;
};
type WrapStagingContext = {
    current: TransportState;
    passEndContextSeconds: number;
    boundary: WrapBoundary;
    kinds: 'all' | 'audio' | 'midi';
    recordingClipIds: Set<string>;
};
type PunchSetup = {
    punchAnchorBeat: number;
    captureClocks: ReturnType<typeof createRecordingCaptureClocks>;
    nativeEntry: ReturnType<typeof nativeRecordingEntry> | null;
    punch: ReturnType<typeof createAutomaticPunchEnding>;
};
type PunchSession = PunchSetup & { clips: ReturnType<typeof startRecording> };
type AudioCaptureAnchor = {
    provisionalStartBeat: number;
    songSeconds: number;
    contextSeconds: number;
    latencySeconds: number;
};
type AudioTrackAdmission = {
    trackId: string;
    inputId: AudioRecordingTrack['inputId'];
    recClip: RecordingClip | undefined;
    retireCommit: () => void;
    latencySeconds: number;
    captureClock: ReturnType<ReturnType<typeof createRecordingCaptureClocks>['create']>;
    captureAnchor: AudioCaptureAnchor | null;
    recordingStopsAtAdmission: number;
};
type AudioTerminalResult = Parameters<Parameters<typeof startAudioRecording>[1]>[0];

/**
 * Stage the wrap take for every armed track with a clip that is actively
 * recording. Both loop-wrap paths share it — the late wrap (playhead crossed
 * loopEnd this tick) and the scheduled seam (#4656, one look-ahead earlier) —
 * because the takes are pass spans, not playhead reads.
 */
function stageLoopWrapTakes(
    current: TransportState,
    passEndContextSeconds: number,
    boundary: WrapBoundary = {},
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
    const staging: WrapStagingContext = { current, passEndContextSeconds, boundary, kinds, recordingClipIds };
    for (const track of armedTracks) {
        const finalizeClock = stageTrackWrapTake(staging, track);
        if (boundary.deferredClock && finalizeClock) {
            finalizeClocks.push(finalizeClock);
        }
    }
    return finalizeClocks;
}

function shouldStageWrapKind(kinds: 'all' | 'audio' | 'midi', kind: SchedulerTrack['kind']): boolean {
    if (kinds === 'audio') {
        return kind === 'audio';
    }
    if (kinds === 'midi') {
        return kind !== 'audio';
    }
    return true;
}

function wrapTakeSource(
    current: TransportState,
    recordingClip: { id: string; startBeat: number },
    lane: RecordingLane | undefined,
    recordingClipIds: ReadonlySet<string>
): { sourceOffsetBeats: number; passIndex: number } {
    const priorPassTakes = lane?.takes.filter((take) => recordingClipIds.has(take.clipId)).length ?? 0;
    const passIndex = Math.max(0, priorPassTakes - 1);
    const loopLength = current.loopEnd - current.loopStart;
    const runUpBeats = Math.max(0, current.loopStart - recordingClip.startBeat);
    const startedInsideLoop = recordingClip.startBeat > current.loopStart && recordingClip.startBeat < current.loopEnd;
    const firstPassStart = runUpBeats;
    const firstPassLength = startedInsideLoop ? current.loopEnd - recordingClip.startBeat : loopLength;
    const sourceOffsetBeats = firstPassStart + (passIndex === 0 ? 0 : firstPassLength + (passIndex - 1) * loopLength);
    return { sourceOffsetBeats, passIndex };
}

function assignMidiWrapTakePass(
    stagedTake: Parameters<typeof stageRecordingTake>[0],
    lane: RecordingLane | undefined,
    pass: { recordingClipId: string; passIndex: number; boundary: WrapBoundary }
): void {
    stagedTake.recordingPassIndex = pass.passIndex;
    // A MIDI pass has no capture clock to cancel a planned end, so the
    // wrap count names the pass each boundary closes: the one still
    // sounding for a planned seam, which counts its wrap when its
    // instant arrives, else the one just counted. A seam replanned by
    // an edit, a jump or a loop edit may close a pass whose take the
    // look-ahead already staged; that take is retimed, never doubled.
    const countedPasses = playheadWrapCountRef.current - activeRecordingRef.startWrapCount;
    let closedPassIndex = countedPasses;
    if (!pass.boundary.planned) {
        closedPassIndex = countedPasses - 1 - (pass.boundary.laterClosedPasses ?? 0);
    }
    const stagedPassTake = lane?.takes.find(
        (take) =>
            take.clipId === pass.recordingClipId &&
            take.sourceOffsetBeats !== undefined &&
            take.recordingPassIndex === closedPassIndex
    );
    if (stagedPassTake) {
        stagedTake.replacedTakeId = stagedPassTake.id;
        stagedTake.recordingPassIndex = closedPassIndex;
    }
}

function stageTrackWrapTake(context: WrapStagingContext, track: SchedulerTrack): ReturnType<typeof stageRecordingTake> {
    if (!shouldStageWrapKind(context.kinds, track.kind)) {
        return undefined;
    }
    // The take must reference the clip that is actually recording this pass.
    const recordingClip = track.clips.find((clip) => context.recordingClipIds.has(clip.id));
    if (!recordingClip) {
        return undefined;
    }
    const lane = takeLaneStore.value?.lanes.find((length) => length.trackId === track.id);
    const takeNum = (lane?.takes.length ?? 0) + 1;
    const source = wrapTakeSource(context.current, recordingClip, lane, context.recordingClipIds);
    // Every wrap take is provisional: the whole recording — audio or MIDI —
    // commits as the one entry its terminal callback (or `stopRecording`)
    // opens rather than one entry per pass.
    const stagedTake: Parameters<typeof stageRecordingTake>[0] = {
        trackId: track.id,
        clipId: recordingClip.id,
        name: `Take ${takeNum}`,
        startBeat: context.current.loopStart,
        endBeat: context.boundary.endBeat ?? context.current.loopEnd,
        sourceOffsetBeats: source.sourceOffsetBeats,
        plannedPassEnd: context.boundary.planned,
        nextPassStartBeat: context.boundary.nextPassStartBeat,
        passEndContextSeconds: context.boundary.deferredClock ? undefined : context.passEndContextSeconds,
    };
    if (track.kind === 'midi') {
        assignMidiWrapTakePass(stagedTake, lane, {
            recordingClipId: recordingClip.id,
            passIndex: source.passIndex,
            boundary: context.boundary,
        });
    }
    return stageRecordingTake(stagedTake);
}

export const schedulerTickRecording = {
    stageLoopWrapTakes,
    emitRecordingAndPunch,
};

function punchScanWindow(tick: SchedulerTickContext): { punchScanBeat: number; punchScanWindowStart: number } {
    const punchScanBeat = tick.seam ? tick.seam.passPosition : tick.newPosition;
    let punchScanWindowStart = tick.tickStartPosition;
    if (tick.seam && !tick.seam.afterLateWrap) {
        punchScanWindowStart = tick.dyingTickStartPosition;
    }
    return { punchScanBeat, punchScanWindowStart };
}

function nativePunchEntry(
    captureRead: SchedulerTickContext['captureRead']
): ReturnType<typeof nativeRecordingEntry> | null {
    if (captureRead.carrier !== 'native') {
        return null;
    }
    if (captureRead.status !== 'available') {
        return null;
    }
    if (captureRead.snapshot.forwardAuthorized === false) {
        return null;
    }
    return nativeRecordingEntry(captureRead.snapshot);
}

function punchEndingAnchor(
    runtime: SchedulerRuntime,
    tick: SchedulerTickContext,
    punchAnchorBeat: number,
    openingContextSeconds: number
): () => { beat: number; contextSeconds: number } | null {
    return () => {
        if (!tick.initial) {
            return {
                beat: punchAnchorBeat,
                contextSeconds:
                    openingContextSeconds +
                    secondsBetweenBeats(tick.changes, tick.publishedBeat, punchAnchorBeat, tick.current.tempo),
            };
        }
        const anchor = runtime.initialSchedulingAnchor;
        if (anchor === undefined) {
            return null;
        }
        return {
            beat: punchAnchorBeat,
            contextSeconds:
                anchor + secondsBetweenBeats(tick.changes, tick.publishedBeat, punchAnchorBeat, tick.current.tempo),
        };
    };
}

function startPunchRecording(phase: RecordingPhase, setup: PunchSetup): ReturnType<typeof startRecording> {
    const { tick, runtime } = phase;
    try {
        if (tick.browserCapture) {
            if (tick.initial) {
                return startRecording(
                    setup.punchAnchorBeat,
                    () => runtime.initialSchedulingAnchor ?? null,
                    undefined,
                    setup.punch.read
                );
            }
            return startRecording(setup.punchAnchorBeat, undefined, undefined, setup.punch.read);
        }
        return startRecording(setup.punchAnchorBeat, undefined, setup.nativeEntry, setup.punch.read);
    } catch (error) {
        setup.captureClocks.dispose();
        setup.punch.dispose();
        schedulerSession.automaticPunch = null;
        schedulerSession.punchRecordingActive = false;
        throw error;
    }
}

function startPunchCapture(phase: RecordingPhase): PunchSession | null {
    const { runtime, tick, emission } = phase;
    const { punchScanBeat, punchScanWindowStart } = punchScanWindow(tick);
    if (!opensPunchIn(tick.current, punchScanBeat)) {
        return null;
    }
    emission.openedRecording = true;
    schedulerSession.punchRecordingActive = true;
    const punchAnchorBeat = Math.max(tick.current.punchInBeat, punchScanWindowStart);
    const captureClocks = createRecordingCaptureClocks(
        runtime.ctx,
        (beat) =>
            secondsBetweenBeats(
                tempoMapStore.value?.changes ?? [],
                0,
                beat,
                transportStore.value?.tempo ?? tick.current.tempo
            ),
        undefined,
        true
    );
    const punch = createAutomaticPunchEnding(
        tick.current.punchOutBeat,
        punchEndingAnchor(runtime, tick, punchAnchorBeat, tick.now),
        captureClocks
    );
    schedulerSession.automaticPunch?.dispose();
    schedulerSession.automaticPunch = punch;
    const setup: PunchSetup = {
        punchAnchorBeat,
        captureClocks,
        nativeEntry: nativePunchEntry(tick.captureRead),
        punch,
    };
    const clips = startPunchRecording(phase, setup);
    updateTransportState({ isRecording: true });
    captureClocks.register();
    return { ...setup, clips };
}

function admitMidiPunchTrack(
    tick: SchedulerTickContext,
    ctx: SchedulerRuntime['ctx'],
    track: MidiRecordingTrack,
    clips: ReturnType<typeof startRecording>
): void {
    const recClip = clips.find((context) => context.trackId === track.id);
    if (!recClip) {
        return;
    }
    captureRecordingCommitRetirement(recClip.id);
    // Input-latency compensation shifts a recorded note earlier by the
    // round-trip time; the media lead-in keeps that compensation representable.
    const totalLatencySec = (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getCompensationDelay(track.id);
    const leadInBeats = (totalLatencySec * tick.currentTempo) / 60;
    if (leadInBeats > 0) {
        updateClip(recClip.id, (clip) => ({ ...clip, midiOffsetBeats: leadInBeats }));
    }
}

function retireUnstartedPunchCapture(recClip: RecordingClip | undefined): void {
    if (!recClip) {
        return;
    }
    const passStillOpen = activeRecordingRef.current.includes(recClip.id);
    discardRecording(recClip.id);
    if (passStillOpen && activeRecordingRef.current.length === 0) {
        updateTransportState({ isRecording: false });
    }
}

function ownsAudioCapture(
    captureClocks: PunchSetup['captureClocks'],
    captureClock: AudioTrackAdmission['captureClock']
): boolean {
    return captureClocks.isOwnerCurrent() && captureClock.nativeHistory.isOwnerCurrent();
}

function audioCaptureAnchorFor(
    runtime: SchedulerRuntime,
    tick: SchedulerTickContext,
    recClip: RecordingClip | undefined,
    nativeEntry: ReturnType<typeof nativeRecordingEntry> | null
): AudioCaptureAnchor | null {
    if (!recClip) {
        return null;
    }
    if (!tick.browserCapture && !nativeEntry) {
        return null;
    }
    const { ctx } = runtime;
    return {
        provisionalStartBeat: recClip.startBeat,
        songSeconds: secondsBetweenBeats(
            tick.changes,
            0,
            nativeEntry?.beat ?? playheadClockRef.beat,
            tick.current.tempo
        ),
        contextSeconds: nativeEntry?.contextSeconds ?? playheadClockRef.audioTimeSeconds,
        latencySeconds: (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getCompensationDelay(recClip.trackId),
    };
}

function createAudioPunchAdmission(
    phase: RecordingPhase,
    punchSession: PunchSession,
    track: AudioRecordingTrack
): AudioTrackAdmission {
    const { runtime, tick } = phase;
    const { ctx } = runtime;
    const { captureClocks, nativeEntry } = punchSession;
    const recClip = punchSession.clips.find((context) => context.trackId === track.id);
    const retireCommit = recClip ? captureRecordingCommitRetirement(recClip.id) : () => {};
    const latencySeconds = (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getCompensationDelay(track.id);
    const captureClock = captureClocks.create(track.id, latencySeconds);
    if (recClip) {
        captureClock.bind(recClip.id);
    }
    const captureAnchor = audioCaptureAnchorFor(runtime, tick, recClip, nativeEntry);
    return {
        trackId: track.id,
        inputId: track.inputId,
        recClip,
        retireCommit,
        latencySeconds,
        captureClock,
        captureAnchor,
        recordingStopsAtAdmission: recordingLifecycle.recordingStopCount,
    };
}

function handlePunchedCommitFailure(error: unknown, recordedClipId: string, ownsCapture: () => boolean): void {
    if (error instanceof Error && error.name === 'RecordingCommitOwnershipRefusal') {
        notifyUser('Recording changed while it was finishing; your current edit was kept.', 'warning');
        return;
    }
    if (error instanceof Error && error.name === 'RecordingRootMovedRefusal') {
        notifyUser('Punch-in recording stopped — the take was not kept on this branch.', 'warning');
        return;
    }
    logger.error(new Error('Punch-in recording commit failed', { cause: error }));
    if (ownsCapture()) {
        notifyUser('Punch-in recording failed — the take was discarded. Try recording again.', 'error');
        discardRecording(recordedClipId);
        return;
    }
    notifyUser('Punch-in recording failed — the take was not kept on this branch.', 'error');
}

function finalizePunchedAudioClip(
    phase: RecordingPhase,
    punchSession: PunchSession,
    admission: AudioTrackAdmission,
    captured: { recClip: RecordingClip; bufferId: string; buffer: AudioBuffer; sampleZeroContextSeconds: number }
): void {
    const { tick } = phase;
    const { recClip, bufferId, buffer, sampleZeroContextSeconds } = captured;
    const liveClip = trackStore.value?.tracks.flatMap((time) => time.clips).find((clip) => clip.id === recClip.id);
    const finalizedClip = liveClip ?? recClip;
    const recordedClip = { ...finalizedClip, audioBufferId: bufferId };
    // Sample zero belongs to the producer's clock. The callback can arrive
    // after a wrap, tempo edit, or stop has replaced the published pair.
    const occurrence = admission.captureClock.relocation ?? admission.captureAnchor;
    function ownsCapture(): boolean {
        return ownsAudioCapture(punchSession.captureClocks, admission.captureClock);
    }
    if (!occurrence) {
        void commitRecoveredAudioRecording(
            { ...recClip, audioBufferId: bufferId },
            beatAtSecondsFromAnchor(tick.changes, 0, buffer.duration, tick.current.tempo),
            ownsCapture
        );
        return;
    }
    const capture = {
        provisionalStartBeat: admission.captureAnchor
            ? admission.captureAnchor.provisionalStartBeat
            : finalizedClip.startBeat,
        sourceContextOriginSeconds: sampleZeroContextSeconds - admission.latencySeconds,
        mediaOriginSeconds:
            occurrence.songSeconds + sampleZeroContextSeconds - occurrence.contextSeconds - admission.latencySeconds,
    };
    // The user-facing stop awaits this through the lifecycle; the scheduler
    // itself never blocks on it.
    recordingLifecycle.trackCommit(
        commitRecording(
            recordedClip,
            { ...capture, sourceDurationSeconds: buffer.duration },
            { shouldExecute: ownsCapture }
        ).catch((error: unknown) => {
            handlePunchedCommitFailure(error, recordedClip.id, ownsCapture);
        })
    );
}

function handleAudioCaptureTerminal(
    phase: RecordingPhase,
    punchSession: PunchSession,
    admission: AudioTrackAdmission,
    result: AudioTerminalResult
): void {
    const { tick } = phase;
    const { captureClocks } = punchSession;
    punchSession.captureClocks.remove(admission.trackId);
    if (!ownsAudioCapture(captureClocks, admission.captureClock)) {
        admission.retireCommit();
        notifyUser('Punch-in recording stopped — the take was not kept on this branch.', 'warning');
        return;
    }
    if (result.kind === 'failed') {
        admission.retireCommit();
        // A capture that dies mid-punch must not strand an empty provisional clip.
        notifyUser('Punch-in recording failed — the partial take was discarded.', 'error');
        if (admission.recClip) {
            discardRecording(admission.recClip.id);
        }
        return;
    }
    const { buffer } = result;
    const bufferId = `rec-${crypto.randomUUID()}`;
    cacheAudioBuffer({ buffer, bufferId });
    const sampleZeroContextSeconds = result.sampleZeroContextFrame / result.sampleRate;
    if (admission.captureClock.nativeOwned || !admission.captureClock.frozen) {
        admission.captureClock.freeze(sampleZeroContextSeconds, buffer.duration);
    }
    const recClip = admission.recClip;
    if (
        recClip &&
        admission.captureClock.nativeOwned &&
        (!admission.captureClock.nativeHistory.isProjectionKnown() || !admission.captureClock.relocation)
    ) {
        void commitRecoveredAudioRecording(
            { ...recClip, audioBufferId: bufferId },
            beatAtSecondsFromAnchor(tick.changes, 0, buffer.duration, tick.current.tempo),
            () => ownsAudioCapture(captureClocks, admission.captureClock)
        );
        return;
    }
    if (recClip) {
        finalizePunchedAudioClip(phase, punchSession, admission, {
            recClip,
            bufferId,
            buffer,
            sampleZeroContextSeconds,
        });
    }
}

function handleAudioAdmissionSettled(
    punchSession: PunchSession,
    admission: AudioTrackAdmission,
    started: boolean
): void {
    if (started) {
        return;
    }
    // A refused start never runs the terminal, so its provisional clip and take
    // would be left with no buffer and no history entry (#4265).
    punchSession.captureClocks.remove(admission.trackId);
    admission.retireCommit();
    initialEmissionRetirements.defer(() => {
        if (ownsAudioCapture(punchSession.captureClocks, admission.captureClock)) {
            retireUnstartedPunchCapture(admission.recClip);
        }
    });
}

function handleAudioAdmissionFailed(punchSession: PunchSession, admission: AudioTrackAdmission, error: unknown): void {
    punchSession.captureClocks.remove(admission.trackId);
    admission.retireCommit();
    logger.error(new Error('Punch-in audio recording failed to start', { cause: error }));
    const stoppedByMusician = recordingLifecycle.recordingStopCount !== admission.recordingStopsAtAdmission;
    initialEmissionRetirements.defer(() => {
        if (!ownsAudioCapture(punchSession.captureClocks, admission.captureClock)) {
            return;
        }
        if (!stoppedByMusician) {
            notifyUser('Punch-in recording failed to start — the take was discarded.', 'error');
        }
        retireUnstartedPunchCapture(admission.recClip);
    });
}

function admitAudioPunchTrack(phase: RecordingPhase, punchSession: PunchSession, track: AudioRecordingTrack): void {
    const { tick, emission } = phase;
    const admission = createAudioPunchAdmission(phase, punchSession, track);
    if (tick.initial && tick.browserCapture && admission.captureAnchor) {
        emission.initialRecordingAnchors.push(admission.captureAnchor);
    }
    const admissionPromise = Promise.resolve(
        startAudioRecording(
            admission.trackId,
            (result) => handleAudioCaptureTerminal(phase, punchSession, admission, result),
            admission.inputId,
            admission.captureClock.setReader
        )
    )
        .then((started) => {
            handleAudioAdmissionSettled(punchSession, admission, started);
            return undefined;
        })
        .catch((error: unknown) => handleAudioAdmissionFailed(punchSession, admission, error));
    if (tick.initial) {
        emission.recordingAdmissions.push(admissionPromise);
    }
}

function admitPunchTrackInputs(phase: RecordingPhase, punchSession: PunchSession): void {
    const armedTracks = trackStore.value?.tracks.filter(isTakeTargetTrack) ?? [];
    for (const track of armedTracks) {
        if (track.kind === 'midi') {
            admitMidiPunchTrack(phase.tick, phase.runtime.ctx, track, punchSession.clips);
        }
        if (track.kind === 'audio') {
            admitAudioPunchTrack(phase, punchSession, track);
        }
    }
}

function finishRecordingPass(phase: RecordingPhase): RecordingEmission | null | Promise<RecordingEmission | null> {
    const { runtime, emission } = phase;
    const punch = schedulerSession.automaticPunch;
    if (schedulerSession.punchRecordingActive && punch?.ready()) {
        return closeAutomaticPunch(punch, runtime.cancellation.isCurrent).then(() => {
            if (!runtime.cancellation.isCurrent()) {
                return null;
            }
            return emission;
        });
    }
    return emission;
}

function emitRecordingAndPunch(
    runtime: SchedulerRuntime,
    tick: SchedulerTickContext
): SchedulerRecordingOutcome | null | Promise<SchedulerRecordingOutcome | null> {
    const phase: RecordingPhase = {
        runtime,
        tick,
        emission: { recordingAdmissions: [], initialRecordingAnchors: [], openedRecording: false },
    };
    const punchSession = startPunchCapture(phase);
    if (punchSession) {
        admitPunchTrackInputs(phase, punchSession);
    }
    return finishRecordingPass(phase);
}
