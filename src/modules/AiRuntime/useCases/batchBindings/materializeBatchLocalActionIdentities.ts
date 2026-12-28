import { type MaterializableRuntimeAction } from '../../models/ExecutableRuntimeAction';
import { type RuntimeAction } from '../../models/RuntimeAction';

import { type BatchLocalActionIdentity } from './BatchLocalActionIdentity';

type MaterializeBatchLocalActionIdentitiesResult =
    { status: 'accepted'; actions: MaterializableRuntimeAction[] } | { status: 'rejected'; reason: string };

const GENERATED_ID_SUFFIX = String.raw`[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$`;
const GENERATED_BUS_ID_PATTERN = new RegExp(`^bus-ai-${GENERATED_ID_SUFFIX}`, 'u');
const GENERATED_DEVICE_ID_PATTERN = new RegExp(`^device-ai-${GENERATED_ID_SUFFIX}`, 'u');
const GENERATED_INITIAL_DEVICE_ID_PATTERN = new RegExp(`^device-command-${GENERATED_ID_SUFFIX}`, 'u');
const GENERATED_TRACK_ID_PATTERN = new RegExp(`^track-ai-${GENERATED_ID_SUFFIX}`, 'u');
const GENERATED_CLIP_ID_PATTERN = new RegExp(`^clip-ai-${GENERATED_ID_SUFFIX}`, 'u');
const GENERATED_AUTOMATION_LANE_ID_PATTERN = new RegExp(`^automation-ai-${GENERATED_ID_SUFFIX}`, 'u');

const GENERATED_ID_PATTERNS: Readonly<Record<BatchLocalActionIdentity['actionType'], RegExp>> = {
    addAutomationLane: GENERATED_AUTOMATION_LANE_ID_PATTERN,
    addClip: GENERATED_CLIP_ID_PATTERN,
    addDevice: GENERATED_DEVICE_ID_PATTERN,
    addTrack: GENERATED_TRACK_ID_PATTERN,
    createBus: GENERATED_BUS_ID_PATTERN,
};

type IdentityType = BatchLocalActionIdentity['actionType'];
type IdentityOf<Type extends IdentityType> = Extract<BatchLocalActionIdentity, { actionType: Type }>;

const identityIdByActionType: { readonly [Type in IdentityType]: (identity: IdentityOf<Type>) => string } = {
    createBus: (identity) => identity.busId,
    addDevice: (identity) => identity.deviceId,
    addTrack: (identity) => identity.trackId,
    addClip: (identity) => identity.clipId,
    addAutomationLane: (identity) => identity.laneId,
};

function lookupIdentityId<Type extends IdentityType>(identity: IdentityOf<Type>): string {
    return identityIdByActionType[identity.actionType](identity);
}

function getIdentityId(identity: BatchLocalActionIdentity): string {
    return lookupIdentityId(identity);
}

function hasValidInitialGain(identity: BatchLocalActionIdentity): boolean {
    if (identity.actionType !== 'createBus' || identity.initialGain === undefined) {
        return true;
    }
    return Number.isFinite(identity.initialGain) && identity.initialGain >= 0 && identity.initialGain <= 2;
}

function hasValidInitialTrackDeviceId(identity: BatchLocalActionIdentity): boolean {
    return (
        identity.actionType !== 'addTrack' ||
        identity.initialDeviceId === undefined ||
        GENERATED_INITIAL_DEVICE_ID_PATTERN.test(identity.initialDeviceId)
    );
}

function getIdentityKey(identity: BatchLocalActionIdentity): string {
    return `${identity.actionType}:${String(identity.actionOrdinal)}`;
}

function isValidBatchLocalIdentity(
    identity: BatchLocalActionIdentity,
    identityId: string,
    identitiesByKey: ReadonlyMap<string, BatchLocalActionIdentity>,
    assignedIds: ReadonlySet<string>
): boolean {
    if (!Number.isSafeInteger(identity.actionOrdinal) || identity.actionOrdinal < 0) {
        return false;
    }
    if (!GENERATED_ID_PATTERNS[identity.actionType].test(identityId)) {
        return false;
    }
    if (!hasValidInitialGain(identity) || !hasValidInitialTrackDeviceId(identity)) {
        return false;
    }
    if (identitiesByKey.has(getIdentityKey(identity)) || assignedIds.has(identityId)) {
        return false;
    }
    if (
        identity.actionType === 'addTrack' &&
        identity.initialDeviceId !== undefined &&
        assignedIds.has(identity.initialDeviceId)
    ) {
        return false;
    }
    return true;
}

function indexBatchLocalActionIdentities(
    identities: readonly BatchLocalActionIdentity[]
): ReadonlyMap<string, BatchLocalActionIdentity> | null {
    const identitiesByKey = new Map<string, BatchLocalActionIdentity>();
    const assignedIds = new Set<string>();
    for (const identity of identities) {
        const identityId = getIdentityId(identity);
        if (!isValidBatchLocalIdentity(identity, identityId, identitiesByKey, assignedIds)) {
            return null;
        }
        identitiesByKey.set(getIdentityKey(identity), identity);
        assignedIds.add(identityId);
        if (identity.actionType === 'addTrack' && identity.initialDeviceId !== undefined) {
            assignedIds.add(identity.initialDeviceId);
        }
    }
    return identitiesByKey;
}

function applyCreateBusIdentity(
    action: Extract<RuntimeAction, { type: 'createBus' }>,
    identity: Extract<BatchLocalActionIdentity, { actionType: 'createBus' }>
): MaterializableRuntimeAction {
    const payload: Extract<MaterializableRuntimeAction, { type: 'createBus' }>['payload'] = {
        ...action.payload,
        busId: identity.busId,
    };
    if (identity.initialGain !== undefined) {
        payload.initialGain = identity.initialGain;
    }
    if (identity.expectedAbsentTrackNames !== undefined) {
        payload.expectedAbsentTrackNames = identity.expectedAbsentTrackNames;
    }
    if (identity.expectedTrackOutputs !== undefined) {
        payload.expectedTrackOutputs = identity.expectedTrackOutputs;
    }
    return { type: 'createBus', payload };
}

type ApplyIdentity = {
    readonly [Type in IdentityType]: (
        action: RuntimeAction,
        identity: IdentityOf<Type>
    ) => MaterializableRuntimeAction | null;
};

const applyIdentityByActionType: ApplyIdentity = {
    createBus: (action, identity) => {
        if (action.type !== 'createBus') {
            return null;
        }
        return applyCreateBusIdentity(action, identity);
    },
    addDevice: (action, identity) => {
        if (action.type !== 'addDevice') {
            return null;
        }
        return { type: 'addDevice', payload: { ...action.payload, deviceId: identity.deviceId } };
    },
    addTrack: (action, identity) => {
        if (action.type !== 'addTrack') {
            return null;
        }
        const payload: Extract<MaterializableRuntimeAction, { type: 'addTrack' }>['payload'] = {
            ...action.payload,
            id: identity.trackId,
        };
        if (identity.initialDeviceId !== undefined) {
            payload.initialDeviceId = identity.initialDeviceId;
        }
        return { type: 'addTrack', payload };
    },
    addClip: (action, identity) => {
        if (action.type !== 'addClip') {
            return null;
        }
        return { type: 'addClip', payload: { ...action.payload, id: identity.clipId } };
    },
    addAutomationLane: (action, identity) => {
        if (action.type !== 'addAutomationLane') {
            return null;
        }
        return { type: 'addAutomationLane', payload: { ...action.payload, laneId: identity.laneId } };
    },
};

function lookupApplyIdentity<Type extends IdentityType>(
    action: RuntimeAction,
    identity: IdentityOf<Type>
): MaterializableRuntimeAction | null {
    return applyIdentityByActionType[identity.actionType](action, identity);
}

function applyBatchLocalActionIdentity(
    action: RuntimeAction,
    identity: BatchLocalActionIdentity
): MaterializableRuntimeAction | null {
    return lookupApplyIdentity(action, identity);
}

function isCreationActionType(actionType: string): actionType is BatchLocalActionIdentity['actionType'] {
    return Object.hasOwn(GENERATED_ID_PATTERNS, actionType);
}

export function materializeBatchLocalActionIdentities(
    actions: readonly RuntimeAction[],
    identities: readonly BatchLocalActionIdentity[]
): MaterializeBatchLocalActionIdentitiesResult {
    const identitiesByKey = indexBatchLocalActionIdentities(identities);
    if (identitiesByKey === null) {
        return { status: 'rejected', reason: 'Invalid or duplicate batch-local action identity' };
    }

    const ordinalsByActionType = new Map<string, number>();
    const consumedKeys = new Set<string>();
    const executableActions = actions.map((action): MaterializableRuntimeAction => {
        if (!isCreationActionType(action.type)) {
            return action;
        }
        const ordinal = ordinalsByActionType.get(action.type) ?? 0;
        ordinalsByActionType.set(action.type, ordinal + 1);
        const identityKey = `${action.type}:${String(ordinal)}`;
        const identity = identitiesByKey.get(identityKey);
        const materialized = identity === undefined ? null : applyBatchLocalActionIdentity(action, identity);
        if (materialized === null) {
            return action;
        }
        consumedKeys.add(identityKey);
        return materialized;
    });

    if (consumedKeys.size !== identitiesByKey.size) {
        const unmatchedIdentity = identities.find((identity) => !consumedKeys.has(getIdentityKey(identity)));
        return {
            status: 'rejected',
            reason: `Batch-local action identity has no validated ${unmatchedIdentity?.actionType ?? 'creation'} action`,
        };
    }
    return { status: 'accepted', actions: executableActions };
}
