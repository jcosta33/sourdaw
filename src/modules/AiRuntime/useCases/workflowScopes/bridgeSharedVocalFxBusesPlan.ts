import { getPluginById } from '#/modules/Arrangement/useCases';

import { type ProjectContext } from '../../models/ProjectContext';
import { type RuntimeAction } from '../../models/RuntimeAction';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { type BatchLocalActionIdentity } from '../batchBindings/BatchLocalActionIdentity';

import { getSharedVocalFxBusesPromptScope } from './getSharedVocalFxBusesPromptScope';

type BridgeSharedVocalFxBusesPlanInput = {
    calls: readonly ToolCallResult[];
    context: Parameters<typeof getSharedVocalFxBusesPromptScope>[0];
    selected: boolean;
};

type BridgeSharedVocalFxBusesPlanResult =
    | { status: 'none' }
    | { status: 'rejected'; reason: string }
    | {
          status: 'accepted';
          actions: RuntimeAction[];
          identities: BatchLocalActionIdentity[];
          providerKnownTargetIds: string[];
      };

function valuesEqual(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) {
        return true;
    }
    if (Array.isArray(left) || Array.isArray(right)) {
        return (
            Array.isArray(left) &&
            Array.isArray(right) &&
            left.length === right.length &&
            left.every((value, index) => valuesEqual(value, right[index]))
        );
    }
    if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) {
        return false;
    }
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).toSorted();
    const rightKeys = Object.keys(rightRecord).toSorted();
    return (
        leftKeys.length === rightKeys.length &&
        leftKeys.every((key, index) => key === rightKeys[index] && valuesEqual(leftRecord[key], rightRecord[key]))
    );
}

type GroupIdentity = {
    group: Extract<
        ReturnType<typeof getSharedVocalFxBusesPromptScope>,
        { status: 'request' }
    >['capability']['effectGroups'][number];
    busId: string;
    deviceId: string;
};

function buildGroupBusActions({ group, busId, deviceId }: GroupIdentity): RuntimeAction[] {
    const descriptor = getPluginById(group.deviceType);
    if (!descriptor) {
        return [];
    }
    const targetParameters = [
        ...group.sharedParameterValues.map(({ parameterId, value }) => ({ parameterId, value })),
        { parameterId: group.mixParameterId, value: 1 },
    ];
    const parameterActions = targetParameters.flatMap(({ parameterId, value }) => {
        const parameter = descriptor.parameters.find((candidate) => candidate.id === parameterId);
        if (!parameter || !Number.isFinite(parameter.defaultValue) || Object.is(parameter.defaultValue, value)) {
            return [];
        }
        return [
            {
                type: 'setDeviceParameter' as const,
                payload: {
                    deviceId,
                    paramId: parameterId,
                    value,
                    expectedTrackId: busId,
                    expectedDeviceType: group.deviceType,
                    expectedDeviceIds: [deviceId],
                    expectedValue: parameter.defaultValue,
                    expectedTrackFrozen: false,
                },
            },
        ];
    });
    const expectedChangedCount = targetParameters.filter(({ parameterId, value }) => {
        const parameter = descriptor.parameters.find((candidate) => candidate.id === parameterId);
        return parameter && !Object.is(parameter.defaultValue, value);
    }).length;
    if (parameterActions.length !== expectedChangedCount) {
        return [];
    }
    return [
        { type: 'createBus' as const, payload: { name: group.busName } },
        { type: 'addDevice' as const, payload: { trackId: busId, deviceType: group.deviceType } },
        ...parameterActions,
    ];
}

function buildSourceRemovalActions(context: ProjectContext, effectGroups: GroupIdentity['group'][]): RuntimeAction[] {
    const remainingDeviceIdsByTrack = new Map(
        context.tracks.map((track) => [track.id, track.devices.map((device) => device.id)] as const)
    );
    return effectGroups.flatMap((group) =>
        group.sources.flatMap((source) => {
            const owners = context.tracks.filter((track) =>
                track.devices.some((device) => device.id === source.deviceId)
            );
            const owner = owners.length === 1 ? owners[0] : undefined;
            const expectedDeviceIds = owner ? remainingDeviceIdsByTrack.get(owner.id) : undefined;
            if (
                !owner ||
                owner.id !== source.trackId ||
                owner.gain !== source.originalGain ||
                !expectedDeviceIds?.includes(source.deviceId)
            ) {
                return [];
            }
            remainingDeviceIdsByTrack.set(
                owner.id,
                expectedDeviceIds.filter((candidate) => candidate !== source.deviceId)
            );
            return [
                {
                    type: 'removeDevice' as const,
                    payload: { deviceId: source.deviceId, expectedTrackId: owner.id, expectedDeviceIds },
                },
                { type: 'setTrackGain' as const, payload: { trackId: owner.id, gain: source.targetGain } },
            ];
        })
    );
}

function countExpectedGroupActions(effectGroups: GroupIdentity['group'][]): number {
    return effectGroups.reduce((count, group) => {
        const descriptor = getPluginById(group.deviceType);
        if (!descriptor) {
            return count;
        }
        const targets = [
            ...group.sharedParameterValues.map(({ parameterId, value }) => ({ parameterId, value })),
            { parameterId: group.mixParameterId, value: 1 },
        ];
        const changedTargets = targets.filter(({ parameterId, value }) => {
            const parameter = descriptor.parameters.find((candidate) => candidate.id === parameterId);
            return parameter && !Object.is(parameter.defaultValue, value);
        }).length;
        return count + 2 + changedTargets + group.sources.length;
    }, 0);
}

export function bridgeSharedVocalFxBusesPlan({
    calls,
    context,
    selected,
}: BridgeSharedVocalFxBusesPlanInput): BridgeSharedVocalFxBusesPlanResult {
    if (!selected) {
        return { status: 'none' };
    }
    const scope = getSharedVocalFxBusesPromptScope(context);
    if (scope.status === 'invalid') {
        return { status: 'rejected', reason: scope.reason };
    }
    if (!valuesEqual(calls, scope.capability.orderedToolPlan)) {
        return {
            status: 'rejected',
            reason: 'Provider plan does not match the selected shared vocal-effects workflow',
        };
    }
    const groupIdentities: GroupIdentity[] = scope.capability.effectGroups.map((group) => ({
        group,
        busId: `bus-ai-${crypto.randomUUID()}`,
        deviceId: `device-ai-${crypto.randomUUID()}`,
    }));
    const sourceActions = buildSourceRemovalActions(context, scope.capability.effectGroups);
    const expectedSourceActionCount = scope.capability.effectGroups.reduce(
        (count, group) => count + group.sources.length * 2,
        0
    );
    if (sourceActions.length !== expectedSourceActionCount) {
        return { status: 'rejected', reason: 'EX-08 removal targets are not uniquely owned by the current project' };
    }
    const actions: RuntimeAction[] = [
        ...sourceActions,
        ...groupIdentities.flatMap(buildGroupBusActions),
        ...groupIdentities.flatMap(({ group, busId }) =>
            group.sources.map((source) => ({
                type: 'addSend' as const,
                payload: {
                    trackId: source.trackId,
                    busId,
                    level: source.sendLevel,
                    preFader: source.preFader,
                    expectedAbsent: true as const,
                },
            }))
        ),
    ];
    if (actions.length !== sourceActions.length + countExpectedGroupActions(scope.capability.effectGroups)) {
        return { status: 'rejected', reason: 'EX-08 device parameter descriptors are incomplete' };
    }
    return {
        status: 'accepted',
        actions,
        identities: groupIdentities.flatMap(({ busId, deviceId }, index) => [
            { actionType: 'createBus' as const, actionOrdinal: index, busId, initialGain: 1 },
            { actionType: 'addDevice' as const, actionOrdinal: index, deviceId },
        ]),
        providerKnownTargetIds: [
            ...new Set(
                scope.capability.effectGroups.flatMap((group) =>
                    group.sources.flatMap((source) => [source.deviceId, source.trackId])
                )
            ),
        ],
    };
}
