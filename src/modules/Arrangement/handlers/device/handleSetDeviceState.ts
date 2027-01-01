import { logger } from '#/infra/logger/appLogger';
import { mirrorDeviceChainDelta, projectsToDifferentNativeBank } from '#/modules/AudioEngine/useCases';
import { createHandler } from '#/utils/createHandler';

import { matchesDeviceStatePrecondition } from '../../models/DeviceStatePrecondition';
import { type Track } from '../../stores/trackStore';
import { captureDevicePatchCommitValidation } from '../../useCases/device/captureDevicePatchCommitValidation';
import { setDeviceState } from '../../useCases/device/setDeviceState';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

function findOwningTrack(deviceId: string): Track | undefined {
    return getTrackStoreState()?.tracks.find((track) => track.devices.some((device) => device.id === deviceId));
}

/**
 * Whether this write moved the device's projected sample bank — a
 * `deviceState` change a rolling native session cannot hear on its own
 * (#4203): a Levain bank pick rebuilds a *held* instance, because the engine
 * has no door to change which bank an instance was built from. Every other
 * field either has no native projection or is folded into a body's
 * parameters, which the native session re-reads on its own schedule — except
 * Bacteria's modulation-routing table, which has a native projection that is
 * neither folded into parameters nor re-read mid-roll. That table only
 * reaches the native session through the Bacteria panel's `updateDevicePatch`
 * door, so an inbound `setDeviceState` with no panel mounted misses it too
 * (tracked by #4764).
 */
function projectedBankKeyChanged(before: Track, after: Track, deviceId: string): boolean {
    const beforeDevice = before.devices.find((device) => device.id === deviceId);
    const afterDevice = after.devices.find((device) => device.id === deviceId);
    if (!beforeDevice || !afterDevice) {
        return false;
    }
    return projectsToDifferentNativeBank(beforeDevice, afterDevice);
}

/**
 * Mirror the swap onto a rolling native session, and wait for none of it.
 *
 * The write above already reached project truth, and there is no Web Audio
 * carrier to re-run: `setDeviceState` never touches the graph, so the only
 * carrier this write can still owe anything to is a native session holding
 * the device this state belongs to. A native decline is deferred to the next
 * play and said out loud there, the same as every other mid-roll chain edit
 * (`mirrorDeviceChainDelta`'s own header) — so the failure here is logged and
 * swallowed rather than reported as a runtime-graph failure for a graph that
 * is intact.
 */
function mirrorNativeBankSwap(before: Track, after: Track): void {
    void mirrorDeviceChainDelta({ before, after }).catch((error: unknown) => {
        logger.warn(`[Arrangement] the native bank-key mirror for track ${after.id} failed: ${String(error)}`);
    });
}

type DeviceStateAction = Parameters<typeof matchesDeviceStatePrecondition>[1];

function startGuardedWrite(action: DeviceStateAction, owningTrack: Track | undefined) {
    const { deviceId, precondition } = action.payload;
    const device = owningTrack?.devices.find((candidate) => candidate.id === deviceId);
    if (!owningTrack || !device || !matchesDeviceStatePrecondition(device, action)) {
        return null;
    }
    if (owningTrack.id !== precondition?.trackId || owningTrack.frozen) {
        return null;
    }
    return (
        captureDevicePatchCommitValidation({
            deviceId,
            trackId: owningTrack.id,
            parameterIds: [],
            requireCurrentProjection: true,
        })?.start() ?? null
    );
}

function describeDeviceStateWrite(before: Track, deviceId: string, proof: ReturnType<typeof startGuardedWrite>) {
    const after = getTrackStoreState()?.tracks.find((track) => track.id === before.id);
    const commitValidation = proof?.validation;
    if (!after || !projectedBankKeyChanged(before, after, deviceId)) {
        return commitValidation ? { status: 'written' as const, commitValidation } : { status: 'written' as const };
    }
    const resolvedAfter = after;
    function mirror(): void {
        mirrorNativeBankSwap(before, resolvedAfter);
    }
    const result = { status: 'written' as const, afterCommit: mirror, afterAmbiguousCommit: mirror };
    return commitValidation ? { ...result, commitValidation } : result;
}

function executeDeviceStateWrite(action: DeviceStateAction) {
    const { deviceId, state } = action.payload;
    const owningTrack = findOwningTrack(deviceId);
    let proof: ReturnType<typeof startGuardedWrite> = null;
    if (Object.hasOwn(action.payload, 'precondition')) {
        proof = startGuardedWrite(action, owningTrack);
        if (!proof) {
            return { status: 'conflict' as const };
        }
    }
    let validationTransferred = false;
    try {
        const before = owningTrack ? structuredClone(owningTrack) : undefined;
        const didWrite = setDeviceState({ deviceId, state });
        if (!didWrite || !before) {
            return toHandlerExecutionResult(didWrite);
        }
        if (proof && !proof.captureWrittenState({ deviceState: state, parameterValues: {} })) {
            return { status: 'conflict' as const };
        }
        const result = describeDeviceStateWrite(before, deviceId, proof);
        validationTransferred = true;
        return result;
    } finally {
        if (!validationTransferred) {
            proof?.validation.release();
        }
    }
}

export const handleSetDeviceState = createHandler<'setDeviceState'>({
    canReportConflict: true,
    execute: executeDeviceStateWrite,
    // Not undoable, for the same reason as `setExternalPluginState`: this action
    // mirrors state a device already holds live rather than expressing a user edit.
    // Undoing it would rewind project truth while the device's own session store kept
    // the newer value, and the next mirror would simply write it back — an undo entry
    // that visibly does nothing.
    //
    // Device edits therefore still have no undo of their own; giving them one means
    // routing the edits themselves through actions, which is a larger change than
    // making them survive a reload and is deliberately not attempted here.
    describe: () => ({ label: 'Capture device state' }),
    undoable: false,
});
