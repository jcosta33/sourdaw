import { captureDevicePatchCommitValidation } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { isValidProofPatch } from '../../services/isValidProofPatch';
import { getProofState, updateProofPatch } from '../../stores/proofStore';

import { sendProofParam } from './helpers';
import {
    CEILING_PARAMETER,
    LOOKAHEAD_PARAMETER,
    proofLimiterCeilingProjection,
    proofLimiterLookaheadProjection,
    type LimiterProjection,
    type LimiterRecord,
} from './reconcileProofLimiterCeiling';

type LimiterSettlement = { done: Promise<void>; ownerIsCurrent: () => boolean };
type LimiterGesture = {
    baseline: LimiterRecord;
    deviceId: string;
    trackId: string;
    deviceIds: string[];
    frozen: boolean;
    ownerIsCurrent: () => boolean;
    isAdmissible: () => boolean;
    runtime: ReturnType<typeof captureDeviceParameterRuntimeWriteAuthority>;
    cancelled?: boolean;
    preview?: number;
    settlement?: LimiterSettlement;
};

function createProofLimiterControl(
    key: 'limCeiling' | 'limLookahead',
    parameterId: string,
    projection: typeof proofLimiterCeilingProjection
) {
    const gestures = new WeakMap<LimiterProjection, LimiterGesture>();

    function releaseLimiterGesture(scope: LimiterProjection, gesture: LimiterGesture): void {
        gesture.runtime.release();
        gestures.delete(scope);
        delete scope.cancelGesture;
        delete scope.valueForSync;
    }

    function discardGesture(deviceId: string): void {
        projection.get(deviceId)?.cancelGesture?.();
    }

    function acquireLimiterGesture(deviceId: string, scope: LimiterProjection): LimiterGesture | undefined {
        const owner = scope.readOwner();
        if (!owner) {
            return undefined;
        }
        const { track, device } = owner;
        const { id: trackId, frozen } = track;
        // The same visible IDs and parameter can belong to a new Automerge row.
        const authority = captureDevicePatchCommitValidation({
            trackId,
            deviceId,
            parameterIds: [],
            requireCurrentProjection: true,
        });
        if (!authority) {
            return undefined;
        }
        const deviceIds = track.devices.map(({ id }) => id);
        const baseline = projection.record.read(device.parameterValues);
        const runtime = captureDeviceParameterRuntimeWriteAuthority(trackId, deviceId, parameterId);
        function readExpectedOwner() {
            const current = scope.readOwner();
            return current?.track.frozen === frozen &&
                current.track.devices.length === deviceIds.length &&
                current.track.devices.every(({ id }, index) => id === deviceIds[index])
                ? current
                : undefined;
        }
        const gesture: LimiterGesture = {
            baseline,
            deviceId,
            trackId,
            deviceIds,
            frozen,
            runtime,
            ownerIsCurrent: () =>
                !gesture.cancelled &&
                projection.get(deviceId) === scope &&
                readExpectedOwner() !== undefined &&
                authority.matchesCommittedParameters({}),
            isAdmissible: () => {
                const current = readExpectedOwner();
                return (
                    gestures.get(scope) === gesture &&
                    projection.get(deviceId) === scope &&
                    current !== undefined &&
                    projection.record.equals(baseline, projection.record.read(current.device.parameterValues)) &&
                    runtime.canCommit()
                );
            },
        };
        gestures.set(scope, gesture);
        scope.valueForSync = (value) => {
            if (!Object.is(value, gesture.preview)) {
                return { value };
            }
            if (gesture.isAdmissible() && gesture.ownerIsCurrent()) {
                return { value, runtimeOwner: runtime.owner };
            }
            const latest = scope.readOwner();
            const record = latest ? projection.record.read(latest.device.parameterValues) : baseline;
            return { value: projection.record.valueForDisplay(record) };
        };
        scope.cancelGesture = () => {
            gesture.cancelled = true;
            releaseLimiterGesture(scope, gesture);
        };
        return gesture;
    }

    function restorePreview(deviceId: string, scope: LimiterProjection, gesture: LimiterGesture): void {
        const owner = scope.readOwner();
        if (!owner || gesture.preview === undefined) {
            return;
        }
        const restored = projection.record.valueForDisplay(projection.record.read(owner.device.parameterValues));
        try {
            if (gesture.preview !== restored && gesture.runtime.isCurrent() && gesture.runtime.canCommit()) {
                sendProofParam(deviceId, parameterId, restored, gesture.runtime.owner);
            }
        } catch (error) {
            notifyUser(
                error instanceof Error ? error.message : 'Proof limiter parameter preview could not be restored',
                'error'
            );
        } finally {
            if (Object.is(getProofState(deviceId).patch[key], gesture.preview)) {
                updateProofPatch({ deviceId, patch: { [key]: restored }, preservePresetId: true });
            }
        }
    }

    function cancelHeldGesture(deviceId: string): void {
        const scope = projection.get(deviceId);
        const gesture = scope ? gestures.get(scope) : undefined;
        if (scope && gesture && !gesture.settlement) {
            restorePreview(deviceId, scope, gesture);
            discardGesture(deviceId);
        }
    }

    async function commitParameter(
        scope: LimiterProjection,
        gesture: LimiterGesture,
        value: number,
        onCommitted?: () => void
    ): Promise<void> {
        const { deviceId } = gesture;
        const receipt = { committed: false };
        try {
            await executeUserAppAction(
                {
                    type: 'setDeviceParameter',
                    payload: {
                        deviceId,
                        paramId: parameterId,
                        value,
                        expectedTrackId: gesture.trackId,
                        expectedDeviceType: 'proof',
                        expectedDeviceIds: gesture.deviceIds,
                        expectedTrackFrozen: gesture.frozen,
                        expectedValuePresent: gesture.baseline.present,
                        expectedValue: gesture.baseline.value,
                        automationRecordingPolicy: 'suppressed',
                    },
                },
                {
                    shouldExecute: () => gesture.isAdmissible() && gesture.ownerIsCurrent(),
                    shouldCommit: gesture.ownerIsCurrent,
                    deviceParameterRuntimeAuthority: {
                        trackId: gesture.trackId,
                        deviceId,
                        paramId: parameterId,
                        owner: gesture.runtime.owner,
                        isCurrent: gesture.runtime.canCommit,
                    },
                    onCommitted: () => {
                        receipt.committed = true;
                        if (gestures.get(scope) === gesture) {
                            if (getProofState(deviceId).patch.presetId !== undefined) {
                                updateProofPatch({ deviceId, patch: { [key]: value } });
                            }
                            onCommitted?.();
                        }
                    },
                }
            );
        } catch (error) {
            notifyUser(error instanceof Error ? error.message : 'Proof limiter parameter change failed', 'error');
        } finally {
            if (gestures.get(scope) === gesture) {
                try {
                    if (!receipt.committed) {
                        restorePreview(deviceId, scope, gesture);
                    }
                } finally {
                    releaseLimiterGesture(scope, gesture);
                }
            }
        }
    }

    function getSettlement(deviceId: string): LimiterSettlement | undefined {
        const scope = projection.get(deviceId);
        return scope ? gestures.get(scope)?.settlement : undefined;
    }

    function previewParameter(gesture: LimiterGesture, value: number): void {
        const { deviceId, runtime } = gesture;
        if (!gesture.isAdmissible() || Object.is(getProofState(deviceId).patch[key], value)) {
            return;
        }
        sendProofParam(deviceId, parameterId, value, runtime.owner);
        gesture.preview = value;
        updateProofPatch({ deviceId, patch: { [key]: value }, preservePresetId: true });
    }

    function changeParameter(
        deviceId: string,
        value: number,
        transient: boolean,
        options?: { requiresPreview?: boolean; onCommitted?: () => void }
    ): void {
        if (!isValidProofPatch({ ...getProofState(deviceId).patch, [key]: value })) {
            return;
        }
        let scope = projection.get(deviceId);
        if (!options?.requiresPreview) {
            scope = projection.ensure(deviceId);
        }
        if (!scope) {
            return;
        }
        let gesture = gestures.get(scope);
        if (!gesture && !options?.requiresPreview) {
            gesture = acquireLimiterGesture(deviceId, scope);
        }
        if (!gesture || gesture.settlement) {
            return;
        }
        if (transient) {
            previewParameter(gesture, value);
            return;
        }
        if (key === 'limLookahead' && Object.is(value, projection.record.valueForDisplay(gesture.baseline))) {
            cancelHeldGesture(deviceId);
            return;
        }
        const done = commitParameter(scope, gesture, value, options?.onCommitted);
        gesture.settlement = { done, ownerIsCurrent: gesture.ownerIsCurrent };
    }

    return {
        discard: discardGesture,
        cancelHeld: cancelHeldGesture,
        settlement: getSettlement,
        change: changeParameter,
    };
}

export const proofLimiterCeiling = createProofLimiterControl(
    'limCeiling',
    CEILING_PARAMETER,
    proofLimiterCeilingProjection
);
export const proofLimiterLookahead = createProofLimiterControl(
    'limLookahead',
    LOOKAHEAD_PARAMETER,
    proofLimiterLookaheadProjection
);
