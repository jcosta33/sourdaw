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
    type AudioGraphCommandBatch,
} from '../../models/AudioGraphBackend';
import { type EngineLoopRegion, type EngineTransportMaps } from '../../models/EngineTransportPosition';
import { type NativeRecordingGeometry, type NativeRecordingRootWitness } from '../../models/NativeRecordingCapture';
import { readNativeEngineIncarnation } from '../../repositories/nativeEngineIncarnation';

import { isEffectiveEngineLoop } from './isEffectiveEngineLoop';
import { disarmEmptyTempoLoopWriters } from './disarmEmptyTempoLoopWriters';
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
import { prepareNativeHeldTempoLoopAdmission } from './prepareNativeHeldTempoLoopAdmission';
import { prepareNativeTempoLoopAdmission } from './prepareNativeTempoLoopAdmission';
import { rearmNativeLiveAutomationWriterInPlace } from './rearmNativeLiveAutomationWriterInPlace';
import { rearmNativeLiveMidiWriterInPlace } from './rearmNativeLiveMidiWriterInPlace';
import { reportAttachedPlugins } from './reportAttachedPlugins';
import { settleOwedMidiClears } from './settleOwedMidiClears';
import { waitForNativeFence } from './waitForNativeFence';
import { waitForNativeMonitorFence } from './waitForNativeMonitorFence';

export type UpdateNativeLiveGraphSessionTransportMapsInput = Readonly<{
    recordingGeometry?: NativeRecordingGeometry;
    recordingOwner?: NativeRecordingRootWitness;
    preparedAdmission?: () => 'eligible' | 'notApplicable';
    transportMaps: EngineTransportMaps;
}>;

export type UpdateNativeLiveGraphSessionTransportMapsResult =
    Readonly<{ outcome: 'updated'; admittedBatch?: number }> | Readonly<{ outcome: 'declined'; reason: string }>;

type AppliedResult = Extract<AudioGraphApplyResult, { application: 'applied' }>;
type RefusedResult = Extract<AudioGraphApplyResult, { application: 'not-applied' }>;
type PhaseAdmission = NonNullable<ReturnType<typeof prepareNativeTempoLoopAdmission>>;
type HeldAdmission = NonNullable<ReturnType<typeof prepareNativeHeldTempoLoopAdmission>>;
type HeldWitness = PhaseAdmission | HeldAdmission;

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
          phase: PhaseAdmission | null;
          held: HeldAdmission | null;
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
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
}): void {
    if (input.attempt.withClips && input.clipPlan.kind === 'ready') {
        dropClipProgrammeSource(input.owner, input.clipPlan.source);
    } else {
        invalidateFlatClock(input.owner);
    }
    if (nativeLiveGraphSession.backend === input.owner && nativeLiveMidiWriter.pass) {
        nativeLiveMidiWriter.pendingRearm = true;
    }
    nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'unknown');
}

type LoopAttemptInput = Readonly<{
    owner: AudioGraphBackend;
    mapsCommand: AudioGraphCommand;
    plan: LoopPlan;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
    phase: PhaseAdmission | null;
    held: HeldAdmission | null;
}>;

type PhaseFallback = Readonly<{ phase: PhaseAdmission; fence: number }>;

function prepareLoopAttemptBatch(
    input: LoopAttemptInput,
    attempt: LoopAttempt,
    phase: PhaseAdmission | null,
    fallback: PhaseFallback | null
): AudioGraphCommandBatch {
    let commands = attempt.commands;
    if (fallback && input.mapsCommand.kind === 'set-transport-maps') {
        commands = [
            {
                ...input.mapsCommand,
                phaseContinuity: {
                    previousLoopRegion: fallback.phase.previous,
                    engineIncarnation: fallback.phase.incarnation,
                    recoveryFence: fallback.fence,
                },
            },
            ...attempt.commands.slice(1),
        ];
    } else if (phase && input.mapsCommand.kind === 'set-transport-maps') {
        commands = [
            {
                ...input.mapsCommand,
                phaseContinuity: { previousLoopRegion: phase.previous, engineIncarnation: phase.incarnation },
            },
            ...attempt.commands.slice(1),
        ];
    }
    let batch: AudioGraphCommandBatch = { schemaVersion: 1, commands };
    const admission = phase ?? input.held;
    if (fallback) {
        batch = {
            ...batch,
            nativeLiveTempoLoopAdmission: () => {
                if (!phaseFallbackCurrent(fallback.phase)) {
                    throw new Error('Native tempo loop fallback authority changed during admission');
                }
                if (input.held) {
                    return input.held.beforeDispatch();
                }
                return 'eligible';
            },
        };
    } else if (admission) {
        batch = { ...batch, nativeLiveTempoLoopAdmission: admission.beforeDispatch };
    }
    return batch;
}

function settleUnknownLoopAttempt(input: LoopAttemptInput, attempt: LoopAttempt, phase: PhaseAdmission | null): void {
    settleUncertainAttempt({
        owner: input.owner,
        clipPlan: input.plan.clipPlan,
        attempt,
        captureMutation: input.captureMutation,
    });
    if (phase && !phase.wasDowngraded() && phase.sameSession()) {
        nativeLiveGraphSession.loopProjection = 'unknown';
        nativeLiveGraphSession.preparedLoopHold = true;
        phase.disarmOwnedEmptyWriters();
    }
    if (input.held?.sameSession()) {
        nativeLiveGraphSession.loopProjection = 'unknown';
        input.held.disarmOwnedEmptyWriters();
    }
    if ((phase && !phase.wasDowngraded() && phase.sameSession()) || input.held?.sameSession()) {
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
    }
}

function phaseMayFallback(input: LoopAttemptInput, phase: PhaseAdmission, result: RefusedResult): boolean {
    if (phase.sameSession()) {
        nativeLiveGraphSession.preparedLoopHold = phase.inheritedHold;
    }
    let current = false;
    try {
        if (phase.owns()) {
            phase.admission();
            current = true;
        }
    } catch {
        current = false;
    }
    if (
        result.phaseFallback !== 'capacity' ||
        typeof result.phaseFallbackFence !== 'number' ||
        !Number.isSafeInteger(result.phaseFallbackFence) ||
        result.phaseFallbackFence < 0 ||
        !current
    ) {
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'rejected');
        if (current) {
            notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        }
        return false;
    }
    return true;
}

function phaseFallbackCurrent(phase: PhaseAdmission): boolean {
    try {
        if (!phase.owns()) {
            return false;
        }
        phase.admission();
        return true;
    } catch {
        return false;
    }
}

function heldAuthorityCurrent(held: HeldAdmission): boolean {
    try {
        held.admission();
        return held.owns() && held.canHold();
    } catch {
        return false;
    }
}

function decideLoopRefusal(
    input: LoopAttemptInput,
    attempt: LoopAttempt,
    phase: PhaseAdmission | null,
    result: Exclude<AudioGraphApplyResult, { application: 'applied' }>
): AttemptOutcome | null {
    if (!isCleanRefusal(result)) {
        settleUnknownLoopAttempt(input, attempt, phase);
        return { kind: 'declined', reason: result.reason };
    }
    if (phase && !phase.wasDowngraded() && !phaseMayFallback(input, phase, result)) {
        return { kind: 'declined', reason: result.reason };
    }
    if (nativeLiveGraphSession.backend !== input.owner) {
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'unknown');
        return { kind: 'declined', reason: 'session abandoned while loop update was in flight' };
    }
    if (input.held && !heldAuthorityCurrent(input.held)) {
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'rejected');
        return { kind: 'declined', reason: 'held native loop authority changed' };
    }
    return null;
}

type LoopAttemptStep = Readonly<{
    input: LoopAttemptInput;
    attempt: LoopAttempt;
    phase: PhaseAdmission | null;
    fallback: PhaseFallback | null;
    clipRefusalReason: string | null;
    midiRefusalReason: string | null;
}>;

type LoopAttemptDecision =
    | AttemptOutcome
    | Readonly<{
          kind: 'retry';
          reason: string;
          fallback: PhaseFallback | null;
      }>;

function appliedLoopAttempt(
    step: LoopAttemptStep,
    result: AppliedResult
): Extract<AttemptOutcome, { kind: 'applied' }> {
    const { attempt, phase, input, clipRefusalReason, midiRefusalReason } = step;
    return {
        kind: 'applied',
        result,
        withClips: attempt.withClips,
        withMidi: attempt.withMidi,
        clipRefusalReason,
        midiRefusalReason,
        phase: phase && !phase.wasDowngraded() ? phase : null,
        held: input.held,
    };
}

function recoveryReceiptMatches(result: AppliedResult, fallback: PhaseFallback): boolean {
    return (
        result.phaseContinuityQualified === false &&
        result.engineIncarnation === fallback.phase.incarnation &&
        typeof result.admittedBatch === 'number' &&
        Number.isSafeInteger(result.admittedBatch) &&
        result.admittedBatch > fallback.fence &&
        typeof result.loopEnabled === 'boolean'
    );
}

function nextPhaseFallback(phase: PhaseAdmission | null, result: AudioGraphApplyResult): PhaseFallback | null {
    if (!phase || phase.wasDowngraded() || !isCleanRefusal(result) || typeof result.phaseFallbackFence !== 'number') {
        return null;
    }
    return { phase, fence: result.phaseFallbackFence };
}

async function executeLoopAttempt(step: LoopAttemptStep): Promise<LoopAttemptDecision> {
    const { input, attempt, phase, fallback } = step;
    const batch = prepareLoopAttemptBatch(input, attempt, phase, fallback);
    let result: AudioGraphApplyResult;
    try {
        result = await input.owner.apply(batch);
    } catch (error) {
        settleUnknownLoopAttempt(input, attempt, phase ?? fallback?.phase ?? null);
        throw error;
    }
    if (result.application === 'applied') {
        if (fallback && !recoveryReceiptMatches(result, fallback)) {
            settleUnknownLoopAttempt(input, attempt, fallback.phase);
            return { kind: 'declined', reason: 'native tempo loop recovery receipt is uncertain' };
        }
        return appliedLoopAttempt(step, result);
    }
    reportAttachedPlugins(result);
    if (fallback && !isCleanRefusal(result)) {
        settleUnknownLoopAttempt(input, attempt, fallback.phase);
        return { kind: 'declined', reason: result.reason };
    }
    const refusal = decideLoopRefusal(input, attempt, phase, result);
    if (refusal) {
        return refusal;
    }
    if (fallback) {
        nativeRecordingCaptureClockState.settleMutation(input.captureMutation, 'rejected');
        return { kind: 'declined', reason: result.reason };
    }
    return { kind: 'retry', reason: result.reason, fallback: nextPhaseFallback(phase, result) };
}

async function runLoopAttempts(input: LoopAttemptInput): Promise<AttemptOutcome> {
    const attempts = buildLoopAttempts(input.mapsCommand, input.plan);
    let lastReason = 'transport maps batch declined';
    let clipRefusalReason: string | null = null;
    let midiRefusalReason: string | null = null;
    let fallback: PhaseFallback | null = null;

    for (const [index, attempt] of attempts.entries()) {
        const phase = index === 0 && attempt.withClips && !attempt.withMidi ? input.phase : null;
        const decision = await executeLoopAttempt({
            input,
            attempt,
            phase,
            fallback,
            clipRefusalReason,
            midiRefusalReason,
        });
        if (decision.kind !== 'retry') {
            return decision;
        }
        lastReason = decision.reason;
        fallback = decision.fallback;
        if (attempt.withClips) {
            clipRefusalReason = decision.reason;
        }
        if (attempt.withMidi) {
            midiRefusalReason = decision.reason;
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

function holdAcceptedPhase(phase: HeldWitness): void {
    if (phase.sameSession()) {
        nativeLiveGraphSession.loopProjection = 'acceptedPending';
        phase.disarmOwnedEmptyWriters();
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
    }
}

function validHeldReceipt(phase: HeldWitness, result: AppliedResult, mode: 'qualified' | 'ordinary'): boolean {
    const fence = result.admittedBatch;
    if (
        typeof fence !== 'number' ||
        !Number.isSafeInteger(fence) ||
        fence < 1 ||
        result.engineIncarnation !== phase.incarnation ||
        typeof result.loopEnabled !== 'boolean'
    ) {
        return false;
    }
    return mode !== 'qualified' || (result.loopEnabled === true && result.phaseContinuityQualified === true);
}

async function settleHeldLoop(
    phase: HeldWitness,
    result: AppliedResult,
    mode: 'qualified' | 'ordinary'
): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    const fence = result.admittedBatch;
    if (!validHeldReceipt(phase, result, mode) || fence === undefined) {
        holdAcceptedPhase(phase);
        return { outcome: 'updated' };
    }
    if (mode === 'qualified') {
        nativeLiveGraphSession.loopProjection = 'exact';
    }
    nativeLiveGraphSession.loopFence = fence;
    let position;
    try {
        position = await waitForNativeMonitorFence(result, phase.sameSession, () => true);
    } catch {
        position = null;
    }
    if (!phase.sameSession()) {
        return { outcome: 'declined', reason: 'the native session was replaced' };
    }
    if (!position || !phase.project.isCurrent()) {
        holdAcceptedPhase(phase);
        return { outcome: 'updated', admittedBatch: fence };
    }
    try {
        phase.admission();
    } catch {
        return { outcome: 'updated', admittedBatch: fence };
    }
    if (!phase.canHold()) {
        holdAcceptedPhase(phase);
        return { outcome: 'updated', admittedBatch: fence };
    }
    return rearmHeldLoop(phase, fence, position.positionSeconds);
}

async function rearmHeldLoop(
    phase: HeldWitness,
    fence: number,
    positionSeconds: number
): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    let automationEpoch = nativeLiveAutomationWriter.epoch;
    let midiEpoch = nativeLiveMidiWriter.epoch;
    try {
        rearmNativeLiveAutomationWriterInPlace({ provenAfterBatch: fence, positionSeconds });
        automationEpoch = nativeLiveAutomationWriter.epoch;
        const midiRearm = rearmNativeLiveMidiWriterInPlace({ positionSeconds });
        midiEpoch = nativeLiveMidiWriter.epoch;
        await midiRearm;
        if (!phase.sameSession()) {
            return { outcome: 'declined', reason: 'the native session was replaced' };
        }
        if (!phase.project.isCurrent()) {
            disarmEmptyTempoLoopWriters(automationEpoch, midiEpoch);
            holdAcceptedPhase(phase);
            return { outcome: 'updated', admittedBatch: fence };
        }
        nativeLiveGraphSession.preparedLoopHold = false;
        return { outcome: 'updated', admittedBatch: fence };
    } catch {
        if (phase.sameSession()) {
            disarmEmptyTempoLoopWriters(automationEpoch, midiEpoch);
        }
        holdAcceptedPhase(phase);
        return { outcome: 'updated', admittedBatch: fence };
    }
}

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

function settleAcceptedPhaseOrHeld(
    input: AppliedLoopInput
): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> | null {
    const { outcome } = input;
    if (outcome.phase && outcome.result.phaseContinuityQualified !== false) {
        return settleHeldLoop(outcome.phase, outcome.result, 'qualified');
    }
    if (outcome.phase && !validHeldReceipt(outcome.phase, outcome.result, 'ordinary')) {
        holdAcceptedPhase(outcome.phase);
        return Promise.resolve({ outcome: 'updated' });
    }
    if (outcome.held) {
        if (!outcome.withClips) {
            holdAcceptedPhase(outcome.held);
            return Promise.resolve(buildUpdatedResult(input.request.recordingGeometry, outcome.result.admittedBatch));
        }
        return settleHeldLoop(outcome.held, outcome.result, 'ordinary');
    }
    return null;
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
    const heldResult = settleAcceptedPhaseOrHeld(input);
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
