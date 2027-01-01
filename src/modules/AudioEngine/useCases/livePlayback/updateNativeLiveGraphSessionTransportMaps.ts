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
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
} from '../../models/AudioGraphBackend';
import { type EngineLoopRegion, type EngineTransportMaps } from '../../models/EngineTransportPosition';
import { type NativeRecordingGeometry } from '../../models/NativeRecordingCapture';
import { readNativeEngineIncarnation } from '../../repositories/nativeEngineIncarnation';

import { invalidateFlatClock } from './invalidateNativeLoopFlatClock';
import { isCleanRefusal } from './isCleanNativeGraphRefusal';
import { isEffectiveEngineLoop } from './isEffectiveEngineLoop';
import { nativeEnginePlayheadFeed } from './nativeEnginePlayheadFeedState';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import {
    nativeLiveGraphSession,
    queueOnNativeLiveGraphSession,
    type NativeClipProgrammeSource,
} from './nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import {
    type AppliedResult,
    type AttemptOutcome,
    type HeldAdmission,
    type LoopPlan,
    type UpdateNativeLiveGraphSessionTransportMapsInput,
    type UpdateNativeLiveGraphSessionTransportMapsResult,
} from './nativeLoopTransportTypes';
import { nativeRecordingCaptureClockState } from './nativeRecordingCaptureClock';
import { prepareNativeHeldTempoLoopAdmission } from './prepareNativeHeldTempoLoopAdmission';
import {
    prepareNativeLiveClipReplacement,
    type PreparedNativeLiveClipReplacement,
} from './prepareNativeLiveClipReplacement';
import { prepareNativeLiveMidiRearm, type PreparedNativeLiveMidiRearm } from './prepareNativeLiveMidiRearm';
import { prepareNativeTempoLoopAdmission } from './prepareNativeTempoLoopAdmission';
import { rearmNativeLiveAutomationWriterInPlace } from './rearmNativeLiveAutomationWriterInPlace';
import { reportAttachedPlugins } from './reportAttachedPlugins';
import { runLoopAttempts } from './runNativeLoopMapAttempts';
import { settleAcceptedPhaseOrHeld } from './settleNativeHeldLoopMaps';
import { settleOwedMidiClears } from './settleOwedMidiClears';
import { waitForNativeFence } from './waitForNativeFence';

export type {
    UpdateNativeLiveGraphSessionTransportMapsInput,
    UpdateNativeLiveGraphSessionTransportMapsResult,
} from './nativeLoopTransportTypes';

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
    nativeLiveGraphSession.loopProjection = 'unqualified';
    nativeLiveGraphSession.loopFence = input.admittedBatch ?? null;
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

function hasExactAuthoredReceipt(result: AppliedResult): boolean {
    const incarnation = readNativeEngineIncarnation(result.engineIncarnation);
    const current = readNativeEngineIncarnation(nativeEnginePlayheadFeed.reading?.engineIncarnation);
    return (
        result.authoredLoopFramesMatch === true &&
        result.loopEnabled === true &&
        Number.isSafeInteger(result.admittedBatch) &&
        (result.admittedBatch ?? 0) > 0 &&
        incarnation !== undefined &&
        incarnation === current
    );
}

function retainsUnchangedAuthoredProof(input: {
    source: NativeClipProgrammeSource | null;
    epoch: number;
    mapsCommand: AudioGraphCommand;
    result: AppliedResult;
}): boolean {
    const { source, epoch, mapsCommand, result } = input;
    return (
        source !== null &&
        nativeLiveGraphSession.rearmEpoch === epoch &&
        nativeLiveGraphSession.clipProgrammeSource === source &&
        source.flatTempoBpm !== null &&
        mapsCommand.kind === 'set-transport-maps' &&
        matchesFlatClock(mapsCommand.maps, source.flatTempoBpm) &&
        hasExactAuthoredReceipt(result)
    );
}

async function applyUnchangedLoopMaps(input: {
    owner: AudioGraphBackend;
    mapsCommand: AudioGraphCommand;
    region: EngineLoopRegion | null;
    predictedLoopEnabled: boolean;
    request: UpdateNativeLiveGraphSessionTransportMapsInput;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
}): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    const source = nativeLiveGraphSession.clipProgrammeSource;
    const epoch = nativeLiveGraphSession.rearmEpoch;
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
    if (retainsUnchangedAuthoredProof({ source, epoch, mapsCommand: input.mapsCommand, result })) {
        nativeLiveGraphSession.loopProjection = 'exact';
    }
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

type AppliedLoopInput = Readonly<{
    owner: AudioGraphBackend;
    plan: LoopPlan;
    outcome: Extract<AttemptOutcome, { kind: 'applied' }>;
    region: EngineLoopRegion | null;
    predictedLoopEnabled: boolean;
    hadPendingMidiRearm: boolean;
    request: UpdateNativeLiveGraphSessionTransportMapsInput;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
}>;

function reconcileAcceptedSource(input: AppliedLoopInput): boolean {
    const { outcome, plan } = input;
    const witness = outcome.phase ?? outcome.held;
    if (
        !witness ||
        plan.clipPlan.kind !== 'ready' ||
        nativeLiveGraphSession.clipProgrammeSource === plan.clipPlan.source
    ) {
        return true;
    }
    nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'applied');
    nativeLiveGraphSession.clipProgrammeSource = null;
    nativeLiveGraphSession.loopProjection = 'unknown';
    if (
        outcome.result.engineIncarnation === witness.incarnation &&
        Number.isSafeInteger(outcome.result.admittedBatch) &&
        (outcome.result.admittedBatch ?? 0) > 0
    ) {
        nativeLiveGraphSession.loopFence = outcome.result.admittedBatch ?? null;
    } else {
        nativeLiveGraphSession.loopFence = null;
    }
    witness.disarmOwnedEmptyWriters();
    notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
    return false;
}

function appliedLoopSessionCurrent(outcome: AppliedLoopInput['outcome']): boolean {
    if (outcome.phase && !outcome.phase.sameSession()) {
        return false;
    }
    if (outcome.held && !outcome.held.sameSession()) {
        return false;
    }
    return true;
}

async function settleOrdinaryAppliedLoop(
    input: AppliedLoopInput
): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    const { outcome, plan, owner } = input;
    const midiCommit = settleCommittedMidi(plan, outcome.withMidi, outcome.midiRefusalReason);
    if (!midiCommit.committed) {
        restorePendingRearm(input.hadPendingMidiRearm, owner);
    }
    if (outcome.phase) {
        nativeLiveGraphSession.preparedLoopHold = outcome.phase.inheritedHold;
    }
    rearmAutomationSafely(outcome.result.admittedBatch);
    if (midiCommit.owedClearEpoch !== null) {
        await settleOwedMidiClears(midiCommit.owedClearEpoch);
    }
    return buildUpdatedResult(input.request.recordingGeometry, outcome.result.admittedBatch);
}

async function commitAppliedLoopOutcome(
    input: AppliedLoopInput
): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    const { outcome, plan, owner } = input;
    reportAttachedPlugins(outcome.result);
    if (nativeLiveGraphSession.backend !== owner) {
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'unknown');
        return { outcome: 'declined', reason: 'session abandoned while loop update was in flight' };
    }
    if (!appliedLoopSessionCurrent(outcome)) {
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'applied');
        return { outcome: 'declined', reason: 'the native session was replaced' };
    }
    if (!reconcileAcceptedSource(input)) {
        return { outcome: 'declined', reason: 'the native clip programme changed while the batch was in flight' };
    }
    const sourceCurrent =
        plan.clipPlan.kind === 'ready' && nativeLiveGraphSession.clipProgrammeSource === plan.clipPlan.source;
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
    if (outcome.withClips && sourceCurrent && hasExactAuthoredReceipt(outcome.result)) {
        nativeLiveGraphSession.loopProjection = 'exact';
    }
    const heldResult = settleAcceptedPhaseOrHeld({
        outcome,
        updatedResult: buildUpdatedResult(input.request.recordingGeometry, outcome.result.admittedBatch),
    });
    if (heldResult) {
        return heldResult;
    }
    return settleOrdinaryAppliedLoop(input);
}

function restorePendingRearm(hadPendingMidiRearm: boolean, owner: AudioGraphBackend): void {
    if (nativeLiveGraphSession.backend === owner && hadPendingMidiRearm && nativeLiveMidiWriter.pass) {
        nativeLiveMidiWriter.pendingRearm = true;
    }
}

type ChangedLoopInput = Readonly<{
    owner: AudioGraphBackend;
    mapsCommand: AudioGraphCommand;
    region: EngineLoopRegion | null;
    predictedLoopEnabled: boolean;
    request: UpdateNativeLiveGraphSessionTransportMapsInput;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
}>;

function heldPlanReady(held: HeldAdmission | null, plan: LoopPlan): boolean {
    return (
        held !== null &&
        plan.clipPlan.kind === 'ready' &&
        !plan.midiPrepFailed &&
        (plan.midiPlan?.commands.length ?? 0) === 0
    );
}

async function prepareChangedLoopAdmission(input: ChangedLoopInput, plan: LoopPlan) {
    let held: HeldAdmission | null = null;
    if (nativeLiveGraphSession.preparedLoopHold) {
        held = prepareNativeHeldTempoLoopAdmission({
            owner: input.owner,
            recordingOwner: input.request.recordingOwner,
            preparedAdmission: input.request.preparedAdmission,
            preparedExternalEligibility: input.request.preparedExternalEligibility,
        });
    }
    if (nativeLiveGraphSession.preparedLoopHold && !heldPlanReady(held, plan)) {
        nativeLiveGraphSession.loopProjection = 'acceptedPending';
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'rejected');
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        return { kind: 'declined' as const, reason: 'held native loop writers need a refreshed playback clock' };
    }
    let clipPlan: PreparedNativeLiveClipReplacement = { kind: 'none' };
    if (plan.clipPlan.kind !== 'failed') {
        clipPlan = plan.clipPlan;
    }
    const phase = prepareNativeTempoLoopAdmission({
        owner: input.owner,
        maps: input.request.transportMaps,
        recordingOwner: input.request.recordingOwner,
        preparedAdmission: input.request.preparedAdmission,
        preparedExternalEligibility: input.request.preparedExternalEligibility,
        clipPlan,
        hasMidiCommands: plan.midiPrepFailed || (plan.midiPlan?.commands.length ?? 0) > 0,
    });
    const witness = phase ?? held;
    if (witness) {
        const previous = await waitForNativeFence({
            fence: witness.fence,
            incarnation: witness.incarnation,
            ownsInput: witness.owns,
            isReady: () => true,
        });
        if (!previous) {
            nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'rejected');
            if (witness.owns()) {
                notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
            }
            return { kind: 'declined' as const, reason: 'the previous native loop fence was not observed' };
        }
    } else {
        prepareClockForMaps(input.owner, input.request.transportMaps);
    }
    return { kind: 'ready' as const, phase, held };
}

async function applyChangedLoopMaps(input: ChangedLoopInput): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    const effectiveLoopRegion = input.predictedLoopEnabled ? input.region : null;
    let plan: LoopPlan;
    let admission: Awaited<ReturnType<typeof prepareChangedLoopAdmission>>;
    try {
        plan = prepareLoopPlan(effectiveLoopRegion);
        admission = await prepareChangedLoopAdmission(input, plan);
    } catch (error) {
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'rejected');
        throw error;
    }
    if (admission.kind === 'declined') {
        return { outcome: 'declined', reason: admission.reason };
    }
    const { phase, held } = admission;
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
            phase,
            held,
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
        if (input.recordingOwner && !input.recordingOwner.isCurrent()) {
            return { outcome: 'declined', reason: 'the native project was replaced' };
        }
        if (
            nativeLiveGraphSession.loopProjection === 'unknown' ||
            nativeLiveGraphSession.loopProjection === 'acceptedPending'
        ) {
            return { outcome: 'declined', reason: 'native loop playback needs a refresh' };
        }
        const region = input.transportMaps.loopRegion;
        const sampleRate = readSessionSampleRate();
        const predictedLoopEnabled =
            sampleRate === null ? Boolean(region?.enabled) : isEffectiveEngineLoop(region, sampleRate);
        const loopChanged =
            nativeLiveGraphSession.preparedLoopHold ||
            predictedLoopEnabled !== nativeLiveGraphSession.loopEnabled ||
            (predictedLoopEnabled && !sameLoopRegion(region, nativeLiveGraphSession.loopRegion));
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
            prepareClockForMaps(owner, input.transportMaps);
            return applyUnchangedLoopMaps(context);
        }
        return applyChangedLoopMaps(context);
    });
}
