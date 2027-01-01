import { notifyUser } from '#/utils/Notification/notifyUser';

import { disarmEmptyTempoLoopWriters } from './disarmEmptyTempoLoopWriters';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import {
    type AppliedResult,
    type AttemptOutcome,
    type HeldWitness,
    type UpdateNativeLiveGraphSessionTransportMapsResult,
} from './nativeLoopTransportTypes';
import { rearmNativeLiveAutomationWriterInPlace } from './rearmNativeLiveAutomationWriterInPlace';
import { rearmNativeLiveMidiWriterInPlace } from './rearmNativeLiveMidiWriterInPlace';
import { waitForNativeMonitorFence } from './waitForNativeMonitorFence';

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

export function settleAcceptedPhaseOrHeld(input: {
    outcome: Extract<AttemptOutcome, { kind: 'applied' }>;
    updatedResult: UpdateNativeLiveGraphSessionTransportMapsResult;
}): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> | null {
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
            return Promise.resolve(input.updatedResult);
        }
        return settleHeldLoop(outcome.held, outcome.result, 'ordinary');
    }
    return null;
}
