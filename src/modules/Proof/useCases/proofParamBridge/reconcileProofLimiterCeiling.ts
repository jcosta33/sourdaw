import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { captureProjectIdentity } from '#/modules/CrdtDocument/stores';

import { DEFAULT_PATCH, PROOF_PATCH_RANGES } from '../../models/ProofPatch';
import { getProofState, updateProofPatch } from '../../stores/proofStore';

import { bridges, type ProofAudioBridge } from './helpers';

type LimiterKey = 'limCeiling' | 'limLookahead';
export type LimiterRecord = { present: boolean; value: number | undefined };
export type LimiterProjection = {
    readOwner: () => ReturnType<typeof readProofOwner>;
    stop: () => void;
    cancelGesture?: () => void;
    valueForSync?: (displayed: number) => { value: number; runtimeOwner?: symbol };
};

function readProofOwner(deviceId: string) {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return undefined;
    }
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === target.trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    return track && device?.type === 'proof' ? { track, device } : undefined;
}

function sameLimiterRecord(left: LimiterRecord, right: LimiterRecord): boolean {
    return left.present === right.present && Object.is(left.value, right.value);
}

function valueForDisplay(key: LimiterKey, { value }: LimiterRecord): number {
    const [min, max] = PROOF_PATCH_RANGES[key];
    if (value !== undefined && Number.isFinite(value) && value >= min && value <= max) {
        return value;
    }
    return DEFAULT_PATCH[key];
}

function projectLimiterValue(deviceId: string, key: LimiterKey, value: number): boolean {
    if (!Object.is(getProofState(deviceId).patch[key], value)) {
        updateProofPatch({ deviceId, patch: { [key]: value } });
        return true;
    }
    return false;
}

function makeOwnerReader(
    deviceId: string,
    projectIdentity: string,
    initialBridge: ProofAudioBridge | undefined,
    trackId: string
) {
    let bridge = initialBridge;
    return function readOwner() {
        const registeredBridge = bridges.get(deviceId);
        if (captureProjectIdentity() !== projectIdentity || (bridge && bridge !== registeredBridge)) {
            return undefined;
        }
        const current = readProofOwner(deviceId);
        if (current?.track.id !== trackId) {
            return undefined;
        }
        bridge ??= registeredBridge;
        return current;
    };
}

function createLimiterProjection(key: LimiterKey, parameterId: string) {
    const scopes = new Map<string, LimiterProjection>();
    const reconciledDevices = new Set<string>();

    function read(values: Record<string, number>): LimiterRecord {
        return { present: Object.hasOwn(values, parameterId), value: values[parameterId] };
    }

    function stop(deviceId: string): void {
        reconciledDevices.delete(deviceId);
        const scope = scopes.get(deviceId);
        if (scope) {
            scopes.delete(deviceId);
            scope.cancelGesture?.();
            scope.stop();
        }
    }

    function reset(): void {
        for (const deviceId of scopes.keys()) {
            stop(deviceId);
        }
        reconciledDevices.clear();
    }

    function ensure(deviceId: string): LimiterProjection | undefined {
        const existing = scopes.get(deviceId);
        if (existing?.readOwner()) {
            return existing;
        }
        stop(deviceId);
        const owner = readProofOwner(deviceId);
        if (!owner) {
            return undefined;
        }
        const readOwner = makeOwnerReader(deviceId, captureProjectIdentity(), bridges.get(deviceId), owner.track.id);

        let committed = read(owner.device.parameterValues);
        const unsubscribe = trackStore.subscribe(() => {
            const current = readOwner();
            if (!current) {
                stop(deviceId);
                return;
            }
            const next = read(current.device.parameterValues);
            if (!sameLimiterRecord(committed, next)) {
                committed = next;
                if (projectLimiterValue(deviceId, key, valueForDisplay(key, next))) {
                    reconciledDevices.add(deviceId);
                }
            }
        });
        const scope = { readOwner, stop: unsubscribe };
        scopes.set(deviceId, scope);
        projectLimiterValue(deviceId, key, valueForDisplay(key, committed));
        return scope;
    }

    return {
        get: (deviceId: string) => scopes.get(deviceId),
        ensure,
        stop,
        reset,
        consumeReconciledFlag: (deviceId: string) => reconciledDevices.delete(deviceId),
        record: {
            read,
            equals: sameLimiterRecord,
            valueForDisplay: (record: LimiterRecord) => valueForDisplay(key, record),
        },
    };
}

export const CEILING_PARAMETER = 'lim_ceiling';
export const LOOKAHEAD_PARAMETER = 'lim_lookahead';
export const proofLimiterCeilingProjection = createLimiterProjection('limCeiling', CEILING_PARAMETER);
export const proofLimiterLookaheadProjection = createLimiterProjection('limLookahead', LOOKAHEAD_PARAMETER);
export const proofLimiterCeilingRecord = proofLimiterCeilingProjection.record;
