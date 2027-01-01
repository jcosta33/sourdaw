import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
} from '../../models/AudioGraphBackend';

import { invalidateFlatClock } from './invalidateNativeLoopFlatClock';
import { isCleanRefusal } from './isCleanNativeGraphRefusal';
import { nativeLiveGraphSession, type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import {
    type AppliedResult,
    type RefusedResult,
    type PhaseAdmission,
    type HeldAdmission,
    type LoopPlan,
    type LoopAttempt,
    type AttemptOutcome,
} from './nativeLoopTransportTypes';
import { nativeRecordingCaptureClockState } from './nativeRecordingCaptureClock';
import { reportAttachedPlugins } from './reportAttachedPlugins';

function dropClipProgrammeSource(owner: object, source: NativeClipProgrammeSource): void {
    if (nativeLiveGraphSession.backend === owner && nativeLiveGraphSession.clipProgrammeSource === source) {
        nativeLiveGraphSession.clipProgrammeSource = null;
    }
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
        if (!phase.owns() || !phase.canHold()) {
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

export async function runLoopAttempts(input: LoopAttemptInput): Promise<AttemptOutcome> {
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
