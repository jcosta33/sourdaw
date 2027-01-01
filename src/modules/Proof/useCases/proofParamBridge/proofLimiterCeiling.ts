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

class ProofLimiterControl {
    private readonly gestures = new WeakMap<LimiterProjection, LimiterGesture>();

    constructor(
        private readonly key: 'limCeiling' | 'limLookahead',
        private readonly parameterId: string,
        private readonly projection: typeof proofLimiterCeilingProjection
    ) {}

    private releaseLimiterGesture(scope: LimiterProjection, gesture: LimiterGesture): void {
        gesture.runtime.release();
        this.gestures.delete(scope);
        delete scope.cancelGesture;
        delete scope.valueForSync;
    }

    private discardGesture(deviceId: string): void {
        this.projection.get(deviceId)?.cancelGesture?.();
    }

    private acquireLimiterGesture(deviceId: string, scope: LimiterProjection): LimiterGesture | undefined {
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
        const baseline = this.projection.record.read(device.parameterValues);
        const runtime = captureDeviceParameterRuntimeWriteAuthority(trackId, deviceId, this.parameterId);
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
                this.projection.get(deviceId) === scope &&
                readExpectedOwner() !== undefined &&
                authority.matchesCommittedParameters({}),
            isAdmissible: () => {
                const current = readExpectedOwner();
                return (
                    this.gestures.get(scope) === gesture &&
                    this.projection.get(deviceId) === scope &&
                    current !== undefined &&
                    this.projection.record.equals(
                        baseline,
                        this.projection.record.read(current.device.parameterValues)
                    ) &&
                    runtime.canCommit()
                );
            },
        };
        this.gestures.set(scope, gesture);
        scope.valueForSync = (value) => {
            if (!Object.is(value, gesture.preview)) {
                return { value };
            }
            if (gesture.isAdmissible() && gesture.ownerIsCurrent()) {
                return { value, runtimeOwner: runtime.owner };
            }
            const latest = scope.readOwner();
            const record = latest ? this.projection.record.read(latest.device.parameterValues) : baseline;
            return { value: this.projection.record.valueForDisplay(record) };
        };
        scope.cancelGesture = () => {
            gesture.cancelled = true;
            this.releaseLimiterGesture(scope, gesture);
        };
        return gesture;
    }

    private restorePreview(deviceId: string, scope: LimiterProjection, gesture: LimiterGesture): void {
        const owner = scope.readOwner();
        if (!owner || gesture.preview === undefined) {
            return;
        }
        const restored = this.projection.record.valueForDisplay(
            this.projection.record.read(owner.device.parameterValues)
        );
        try {
            if (gesture.preview !== restored && gesture.runtime.isCurrent() && gesture.runtime.canCommit()) {
                sendProofParam(deviceId, this.parameterId, restored, gesture.runtime.owner);
            }
        } catch (error) {
            notifyUser(
                error instanceof Error ? error.message : 'Proof limiter parameter preview could not be restored',
                'error'
            );
        } finally {
            if (Object.is(getProofState(deviceId).patch[this.key], gesture.preview)) {
                updateProofPatch({ deviceId, patch: { [this.key]: restored }, preservePresetId: true });
            }
        }
    }

    private cancelHeldGesture(deviceId: string): void {
        const scope = this.projection.get(deviceId);
        const gesture = scope ? this.gestures.get(scope) : undefined;
        if (scope && gesture && !gesture.settlement) {
            this.restorePreview(deviceId, scope, gesture);
            this.discardGesture(deviceId);
        }
    }

    private async commitParameter(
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
                        paramId: this.parameterId,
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
                        paramId: this.parameterId,
                        owner: gesture.runtime.owner,
                        isCurrent: gesture.runtime.canCommit,
                    },
                    onCommitted: () => {
                        receipt.committed = true;
                        if (this.gestures.get(scope) === gesture) {
                            if (getProofState(deviceId).patch.presetId !== undefined) {
                                updateProofPatch({ deviceId, patch: { [this.key]: value } });
                            }
                            onCommitted?.();
                        }
                    },
                }
            );
        } catch (error) {
            notifyUser(error instanceof Error ? error.message : 'Proof limiter parameter change failed', 'error');
        } finally {
            if (this.gestures.get(scope) === gesture) {
                try {
                    if (!receipt.committed) {
                        this.restorePreview(deviceId, scope, gesture);
                    }
                } finally {
                    this.releaseLimiterGesture(scope, gesture);
                }
            }
        }
    }

    private getSettlement(deviceId: string): LimiterSettlement | undefined {
        const scope = this.projection.get(deviceId);
        return scope ? this.gestures.get(scope)?.settlement : undefined;
    }

    private hasHeldGesture(deviceId: string): boolean {
        const scope = this.projection.get(deviceId);
        const gesture = scope ? this.gestures.get(scope) : undefined;
        return gesture !== undefined && !gesture.settlement;
    }

    private previewParameter(gesture: LimiterGesture, value: number): void {
        const { deviceId, runtime } = gesture;
        if (!gesture.isAdmissible() || Object.is(getProofState(deviceId).patch[this.key], value)) {
            return;
        }
        sendProofParam(deviceId, this.parameterId, value, runtime.owner);
        gesture.preview = value;
        updateProofPatch({ deviceId, patch: { [this.key]: value }, preservePresetId: true });
    }

    private findGesture(deviceId: string, requiresPreview?: boolean) {
        const scope = requiresPreview ? this.projection.get(deviceId) : this.projection.ensure(deviceId);
        if (!scope) {
            return undefined;
        }
        let gesture = this.gestures.get(scope);
        if (!gesture && !requiresPreview) {
            gesture = this.acquireLimiterGesture(deviceId, scope);
        }
        return gesture && !gesture.settlement ? { scope, gesture } : undefined;
    }

    private changeParameter(
        deviceId: string,
        value: number,
        transient: boolean,
        options?: { requiresPreview?: boolean; onCommitted?: () => void }
    ): void {
        if (!isValidProofPatch({ ...getProofState(deviceId).patch, [this.key]: value })) {
            return;
        }
        const active = this.findGesture(deviceId, options?.requiresPreview);
        if (!active) {
            return;
        }
        const { scope, gesture } = active;
        if (transient) {
            this.previewParameter(gesture, value);
            return;
        }
        if (this.key === 'limLookahead' && Object.is(value, this.projection.record.valueForDisplay(gesture.baseline))) {
            this.cancelHeldGesture(deviceId);
            return;
        }
        const done = this.commitParameter(scope, gesture, value, options?.onCommitted);
        gesture.settlement = { done, ownerIsCurrent: gesture.ownerIsCurrent };
    }

    readonly change = (
        deviceId: string,
        value: number,
        transient: boolean,
        options?: {
            requiresPreview?: boolean;
            onCommitted?: () => void;
        }
    ) => this.changeParameter(deviceId, value, transient, options);

    readonly discard = (deviceId: string) => this.discardGesture(deviceId);
    readonly cancelHeld = (deviceId: string) => this.cancelHeldGesture(deviceId);
    readonly isHeld = (deviceId: string) => this.hasHeldGesture(deviceId);
    readonly settlement = (deviceId: string) => this.getSettlement(deviceId);
}

export const proofLimiterCeiling = new ProofLimiterControl(
    'limCeiling',
    CEILING_PARAMETER,
    proofLimiterCeilingProjection
);
export const proofLimiterLookahead = new ProofLimiterControl(
    'limLookahead',
    LOOKAHEAD_PARAMETER,
    proofLimiterLookaheadProjection
);
