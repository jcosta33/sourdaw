/**
 * Replace the transport maps a live native session is following (#3105,
 * D3.c.4a, #7741).
 *
 * Routed through `backend.apply` with `set-transport-maps` so a loop region
 * change, the clip re-cut (`clear-clips` + `schedule-clip`), and the MIDI
 * writer's re-arm (`clear-midi` + `schedule-midi`) cross the engine ring in
 * one fenced batch: the engine never renders material cut for one seam against
 * another.
 *
 * If one material part cannot be prepared or causes a clean refusal, the
 * other parts still proceed so a failure in one never skips the rest. An
 * uncertain outcome (`needs-reconcile`, `admissionUnknown`, or thrown error)
 * is never retried.
 */

import { logger } from '#/infra/logger/appLogger';

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
} from '../../models/AudioGraphBackend';
import { type EngineLoopRegion, type EngineTransportMaps } from '../../models/EngineTransportPosition';
import { type NativeRecordingGeometry, type NativeRecordingRootWitness } from '../../models/NativeRecordingCapture';

import { isEffectiveEngineLoop } from './isEffectiveEngineLoop';
import { nativeEnginePlayheadFeed } from './nativeEnginePlayheadFeedState';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import {
    nativeLiveGraphSession,
    queueOnNativeLiveGraphSession,
    type NativeClipProgrammeSource,
} from './nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import { nativeRecordingCaptureClockState } from './nativeRecordingCaptureClock';
import {
    prepareNativeLiveClipReplacement,
    type PreparedNativeLiveClipReplacement,
} from './prepareNativeLiveClipReplacement';
import { prepareNativeLiveMidiRearm, type PreparedNativeLiveMidiRearm } from './prepareNativeLiveMidiRearm';
import { rearmNativeLiveAutomationWriterInPlace } from './rearmNativeLiveAutomationWriterInPlace';
import { reportAttachedPlugins } from './reportAttachedPlugins';
import { settleOwedMidiClears } from './settleOwedMidiClears';

export type UpdateNativeLiveGraphSessionTransportMapsInput = Readonly<{
    recordingGeometry?: NativeRecordingGeometry;
    recordingOwner?: NativeRecordingRootWitness;
    transportMaps: EngineTransportMaps;
}>;

export type UpdateNativeLiveGraphSessionTransportMapsResult =
    Readonly<{ outcome: 'updated'; admittedBatch?: number }> | Readonly<{ outcome: 'declined'; reason: string }>;

type AppliedResult = Extract<AudioGraphApplyResult, { application: 'applied' }>;
type RefusedResult = Extract<AudioGraphApplyResult, { application: 'not-applied' }>;

type LoopPlan = Readonly<{
    clipPlan: PreparedNativeLiveClipReplacement | Readonly<{ kind: 'failed' }>;
    midiPlan: PreparedNativeLiveMidiRearm | null;
    midiPrepFailed: boolean;
}>;

type LoopAttempt = Readonly<{
    commands: readonly AudioGraphCommand[];
    withClips: boolean;
    withMidi: boolean;
}>;

type AttemptOutcome =
    | Readonly<{
          kind: 'applied';
          result: AppliedResult;
          withClips: boolean;
          withMidi: boolean;
          clipRefusalReason: string | null;
          midiRefusalReason: string | null;
      }>
    | Readonly<{ kind: 'declined'; reason: string }>;

function sameLoopRegion(left: EngineLoopRegion | null, right: EngineLoopRegion | null): boolean {
    if (!left || !right) {
        return left === right;
    }
    return (
        left.enabled === right.enabled &&
        left.startSeconds === right.startSeconds &&
        left.endSeconds === right.endSeconds
    );
}

function invalidateFlatClock(owner: object): void {
    const session = nativeLiveGraphSession;
    const source = session.clipProgrammeSource;
    if (session.backend === owner && source && source.flatTempoBpm !== null) {
        session.clipProgrammeSource = { ...source, flatTempoBpm: null };
    }
}

function dropClipProgrammeSource(owner: object, source: NativeClipProgrammeSource): void {
    if (nativeLiveGraphSession.backend === owner && nativeLiveGraphSession.clipProgrammeSource === source) {
        nativeLiveGraphSession.clipProgrammeSource = null;
    }
}

function matchesFlatClock(maps: EngineTransportMaps, tempo: number): boolean {
    return maps.tempo.length === 1 && maps.tempo[0]?.startSeconds === 0 && maps.tempo[0].beatsPerMinute === tempo;
}

function readSessionSampleRate(): number | null {
    return (
        nativeLiveGraphSession.clipProgrammeSource?.sampleRate ??
        nativeLiveMidiWriter.pass?.sampleRate ??
        nativeLiveAutomationWriter.pass?.sampleRate ??
        null
    );
}

function prepareClockForMaps(owner: object, maps: EngineTransportMaps): void {
    const source = nativeLiveGraphSession.clipProgrammeSource;
    if (source && source.flatTempoBpm !== null && !matchesFlatClock(maps, source.flatTempoBpm)) {
        invalidateFlatClock(owner);
    }
}

function isCleanRefusal(result: AudioGraphApplyResult): result is RefusedResult {
    return result.application === 'not-applied' && !result.admissionUnknown;
}

function prepareLoopPlan(effectiveLoopRegion: EngineLoopRegion | null): LoopPlan {
    let clipPlan: LoopPlan['clipPlan'];
    try {
        clipPlan = prepareNativeLiveClipReplacement(effectiveLoopRegion);
    } catch (error) {
        logger.warn('[nativeLiveGraph] clip re-placement preparation failed', { error });
        clipPlan = { kind: 'failed' };
    }
    let midiPlan: PreparedNativeLiveMidiRearm | null = null;
    let midiPrepFailed = false;
    try {
        midiPlan = prepareNativeLiveMidiRearm(effectiveLoopRegion);
    } catch (error) {
        logger.warn('[nativeLiveGraph] MIDI re-arm preparation failed', { error });
        midiPrepFailed = true;
    }
    return { clipPlan, midiPlan, midiPrepFailed };
}

function buildLoopAttempts(mapsCommand: AudioGraphCommand, plan: LoopPlan): LoopAttempt[] {
    const clipCommands = plan.clipPlan.kind === 'ready' ? plan.clipPlan.commands : [];
    const midiCommands = plan.midiPlan ? plan.midiPlan.commands : [];
    const hasClips = clipCommands.length > 0;
    const hasMidi = midiCommands.length > 0;
    const attempts: LoopAttempt[] = [
        { commands: [mapsCommand, ...clipCommands, ...midiCommands], withClips: hasClips, withMidi: hasMidi },
    ];
    if (hasClips && hasMidi) {
        attempts.push({ commands: [mapsCommand, ...clipCommands], withClips: true, withMidi: false });
        attempts.push({ commands: [mapsCommand, ...midiCommands], withClips: false, withMidi: true });
        attempts.push({ commands: [mapsCommand], withClips: false, withMidi: false });
    } else if (hasClips || hasMidi) {
        attempts.push({ commands: [mapsCommand], withClips: false, withMidi: false });
    }
    return attempts;
}

function settleUncertainAttempt(input: {
    owner: AudioGraphBackend;
    clipPlan: LoopPlan['clipPlan'];
    attempt: LoopAttempt;
    hadMidiFailure: boolean;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
}): void {
    if (input.attempt.withClips && input.clipPlan.kind === 'ready') {
        dropClipProgrammeSource(input.owner, input.clipPlan.source);
    } else {
        invalidateFlatClock(input.owner);
    }
    if (
        nativeLiveGraphSession.backend === input.owner &&
        (input.attempt.withMidi || input.hadMidiFailure) &&
        nativeLiveMidiWriter.pass
    ) {
        nativeLiveMidiWriter.pendingRearm = true;
    }
    nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'unknown');
}

async function runLoopAttempts(input: {
    owner: AudioGraphBackend;
    mapsCommand: AudioGraphCommand;
    plan: LoopPlan;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
}): Promise<AttemptOutcome> {
    const attempts = buildLoopAttempts(input.mapsCommand, input.plan);
    let lastReason = 'transport maps batch declined';
    let clipRefusalReason: string | null = null;
    let midiRefusalReason: string | null = null;

    for (const attempt of attempts) {
        let result: AudioGraphApplyResult;
        try {
            result = await input.owner.apply({ schemaVersion: 1, commands: attempt.commands });
        } catch (error) {
            settleUncertainAttempt({
                owner: input.owner,
                clipPlan: input.plan.clipPlan,
                attempt,
                hadMidiFailure: midiRefusalReason !== null || input.plan.midiPrepFailed,
                captureMutation: input.captureMutation,
            });
            throw error;
        }
        if (result.application === 'applied') {
            return {
                kind: 'applied',
                result,
                withClips: attempt.withClips,
                withMidi: attempt.withMidi,
                clipRefusalReason,
                midiRefusalReason,
            };
        }
        reportAttachedPlugins(result);
        lastReason = result.reason;
        if (!isCleanRefusal(result)) {
            settleUncertainAttempt({
                owner: input.owner,
                clipPlan: input.plan.clipPlan,
                attempt,
                hadMidiFailure: midiRefusalReason !== null || input.plan.midiPrepFailed,
                captureMutation: input.captureMutation,
            });
            return { kind: 'declined', reason: result.reason };
        }
        if (attempt.withClips) {
            clipRefusalReason = result.reason;
        }
        if (attempt.withMidi) {
            midiRefusalReason = result.reason;
        }
    }
    invalidateFlatClock(input.owner);
    nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'rejected');
    return { kind: 'declined', reason: lastReason };
}

function rearmAutomationSafely(admittedBatch: number | undefined): void {
    try {
        rearmNativeLiveAutomationWriterInPlace({
            provenAfterBatch: admittedBatch ?? null,
            positionSeconds: nativeEnginePlayheadFeed.reading?.positionSeconds,
        });
    } catch (error) {
        logger.warn('[nativeLiveGraph] automation re-arm after loop update failed', { error });
    }
}

function commitMapsState(input: {
    owner: AudioGraphBackend;
    region: EngineLoopRegion | null;
    loopEnabled: boolean;
    admittedBatch: number | undefined;
    recordingGeometry: NativeRecordingGeometry | undefined;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
}): void {
    if (nativeLiveGraphSession.backend !== input.owner) {
        return;
    }
    nativeLiveGraphSession.loopRegion = input.region;
    nativeLiveGraphSession.loopEnabled = input.loopEnabled;
    if (
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'applied') &&
        input.admittedBatch !== undefined
    ) {
        nativeRecordingCaptureClockState.retainAdmission(
            input.recordingGeometry && { ...input.recordingGeometry, isLooping: input.loopEnabled },
            input.admittedBatch,
            false,
            input.captureMutation
        );
    }
}

function buildUpdatedResult(
    recordingGeometry: NativeRecordingGeometry | undefined,
    admittedBatch: number | undefined
): UpdateNativeLiveGraphSessionTransportMapsResult {
    if (recordingGeometry && admittedBatch !== undefined) {
        return { outcome: 'updated', admittedBatch };
    }
    return { outcome: 'updated' };
}

async function applyUnchangedLoopMaps(input: {
    owner: AudioGraphBackend;
    mapsCommand: AudioGraphCommand;
    region: EngineLoopRegion | null;
    predictedLoopEnabled: boolean;
    request: UpdateNativeLiveGraphSessionTransportMapsInput;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
}): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    let result: AudioGraphApplyResult;
    try {
        result = await input.owner.apply({ schemaVersion: 1, commands: [input.mapsCommand] });
    } catch (error) {
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'unknown');
        throw error;
    }
    reportAttachedPlugins(result);
    if (result.application !== 'applied') {
        const outcome = isCleanRefusal(result) ? 'rejected' : 'unknown';
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, outcome);
        return { outcome: 'declined', reason: result.reason };
    }
    if (nativeLiveGraphSession.backend !== input.owner) {
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'unknown');
        return { outcome: 'declined', reason: 'session abandoned while loop update was in flight' };
    }
    const effectiveLoopEnabled = result.loopEnabled ?? input.predictedLoopEnabled;
    const unexpectedLoopChange = effectiveLoopEnabled !== nativeLiveGraphSession.loopEnabled;
    commitMapsState({
        owner: input.owner,
        region: input.region,
        loopEnabled: effectiveLoopEnabled,
        admittedBatch: result.admittedBatch,
        recordingGeometry: input.request.recordingGeometry,
        captureMutation: input.captureMutation,
    });
    if (unexpectedLoopChange) {
        rearmAutomationSafely(result.admittedBatch);
    }
    return buildUpdatedResult(input.request.recordingGeometry, result.admittedBatch);
}

function settleCommittedClips(
    owner: AudioGraphBackend,
    clipPlan: LoopPlan['clipPlan'],
    withClips: boolean,
    refusalReason: string | null
): void {
    if (withClips && clipPlan.kind === 'ready') {
        clipPlan.commit();
        return;
    }
    if (clipPlan.kind === 'ready' && refusalReason !== null) {
        logger.warn('[nativeLiveGraph] clip re-placement for the new loop region did not apply', {
            reason: refusalReason,
        });
        invalidateFlatClock(owner);
        return;
    }
    if (clipPlan.kind === 'refused-capacity' || clipPlan.kind === 'failed') {
        invalidateFlatClock(owner);
    }
}

type MidiCommitResult = Readonly<{ committed: boolean; owedClearEpoch: number | null }>;

function settleCommittedMidi(plan: LoopPlan, withMidi: boolean, refusalReason: string | null): MidiCommitResult {
    if (plan.midiPlan && (withMidi || plan.midiPlan.commands.length === 0)) {
        return { committed: true, owedClearEpoch: plan.midiPlan.commitPass() };
    }
    if (!(plan.midiPrepFailed || refusalReason !== null) || !nativeLiveMidiWriter.pass) {
        return { committed: false, owedClearEpoch: null };
    }
    if (refusalReason !== null) {
        logger.warn('[nativeLiveGraph] MIDI re-arm for the new loop region did not apply', {
            reason: refusalReason,
        });
    }
    nativeLiveMidiWriter.pendingRearm = true;
    return { committed: false, owedClearEpoch: null };
}

async function commitAppliedLoopOutcome(input: {
    owner: AudioGraphBackend;
    plan: LoopPlan;
    outcome: Extract<AttemptOutcome, { kind: 'applied' }>;
    region: EngineLoopRegion | null;
    predictedLoopEnabled: boolean;
    hadPendingMidiRearm: boolean;
    request: UpdateNativeLiveGraphSessionTransportMapsInput;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
}): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    const { outcome, plan, owner } = input;
    reportAttachedPlugins(outcome.result);
    if (nativeLiveGraphSession.backend !== owner) {
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'unknown');
        return { outcome: 'declined', reason: 'session abandoned while loop update was in flight' };
    }
    const effectiveLoopEnabled = outcome.result.loopEnabled ?? input.predictedLoopEnabled;
    commitMapsState({
        owner,
        region: input.region,
        loopEnabled: effectiveLoopEnabled,
        admittedBatch: outcome.result.admittedBatch,
        recordingGeometry: input.request.recordingGeometry,
        captureMutation: input.captureMutation,
    });
    settleCommittedClips(owner, plan.clipPlan, outcome.withClips, outcome.clipRefusalReason);
    const midiCommit = settleCommittedMidi(plan, outcome.withMidi, outcome.midiRefusalReason);
    if (!midiCommit.committed) {
        restorePendingRearm(input.hadPendingMidiRearm, owner);
    }
    rearmAutomationSafely(outcome.result.admittedBatch);
    if (midiCommit.owedClearEpoch !== null) {
        await settleOwedMidiClears(midiCommit.owedClearEpoch);
    }
    return buildUpdatedResult(input.request.recordingGeometry, outcome.result.admittedBatch);
}

function restorePendingRearm(hadPendingMidiRearm: boolean, owner: AudioGraphBackend): void {
    if (nativeLiveGraphSession.backend === owner && hadPendingMidiRearm && nativeLiveMidiWriter.pass) {
        nativeLiveMidiWriter.pendingRearm = true;
    }
}

async function applyChangedLoopMaps(input: {
    owner: AudioGraphBackend;
    mapsCommand: AudioGraphCommand;
    region: EngineLoopRegion | null;
    predictedLoopEnabled: boolean;
    request: UpdateNativeLiveGraphSessionTransportMapsInput;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
}): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    const effectiveLoopRegion = input.predictedLoopEnabled ? input.region : null;
    const plan = prepareLoopPlan(effectiveLoopRegion);
    const hadPendingMidiRearm = plan.midiPlan !== null && nativeLiveMidiWriter.pendingRearm;
    if (plan.midiPlan) {
        nativeLiveMidiWriter.pendingRearm = false;
    }
    nativeLiveMidiWriter.loopBatchInFlight = true;
    let outcome: AttemptOutcome;
    try {
        outcome = await runLoopAttempts({
            owner: input.owner,
            mapsCommand: input.mapsCommand,
            plan,
            captureMutation: input.captureMutation,
        });
    } catch (error) {
        restorePendingRearm(hadPendingMidiRearm, input.owner);
        throw error;
    } finally {
        nativeLiveMidiWriter.loopBatchInFlight = false;
    }
    if (outcome.kind === 'declined') {
        restorePendingRearm(hadPendingMidiRearm, input.owner);
        return { outcome: 'declined', reason: outcome.reason };
    }
    return commitAppliedLoopOutcome({
        owner: input.owner,
        plan,
        outcome,
        region: input.region,
        predictedLoopEnabled: input.predictedLoopEnabled,
        hadPendingMidiRearm,
        request: input.request,
        captureMutation: input.captureMutation,
    });
}

export function updateNativeLiveGraphSessionTransportMaps(
    input: UpdateNativeLiveGraphSessionTransportMapsInput
): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    return queueOnNativeLiveGraphSession(async (): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> => {
        const owner = nativeLiveGraphSession.backend;
        if (!owner) {
            return { outcome: 'declined', reason: 'no live native graph session' };
        }
        const region = input.transportMaps.loopRegion;
        const sampleRate = readSessionSampleRate();
        const predictedLoopEnabled =
            sampleRate === null ? Boolean(region?.enabled) : isEffectiveEngineLoop(region, sampleRate);
        const loopChanged =
            predictedLoopEnabled !== nativeLiveGraphSession.loopEnabled ||
            (predictedLoopEnabled && !sameLoopRegion(region, nativeLiveGraphSession.loopRegion));
        prepareClockForMaps(owner, input.transportMaps);
        const captureMutation = nativeRecordingCaptureClockState.beginMutation('maps', input.recordingOwner);
        const mapsCommand: AudioGraphCommand = { kind: 'set-transport-maps', maps: input.transportMaps };
        const context = {
            owner,
            mapsCommand,
            region,
            predictedLoopEnabled,
            request: input,
            captureMutation,
        };
        if (!loopChanged) {
            return applyUnchangedLoopMaps(context);
        }
        return applyChangedLoopMaps(context);
    });
}
