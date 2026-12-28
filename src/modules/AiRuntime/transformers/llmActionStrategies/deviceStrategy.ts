import { normalizeDeviceParameterValueUnit } from '#/utils/deviceParameterValueUnit';

import { type ProjectContext } from '../../models/ProjectContext';
import { type RuntimeAction, type RuntimeActionType } from '../../models/RuntimeAction';
import { type LlmActionRejection, type SectionPlanningSignature } from '../llmActionBridgeContracts';
import { type ToolCallResult } from '../toolCallParser';

import {
    findAvailableDeviceType,
    findDevice,
    findDeviceTarget,
    findTrack,
    hasExactKeys,
    isFiniteNumber,
    isValidParameterValue,
    rejection,
} from './bridgeArgumentGuards';
import { createLlmActionStrategyRegistry } from './createLlmActionStrategyRegistry';

export const deviceActionNames = [
    'addDevice',
    'removeDevice',
    'bypassDevice',
    'setDeviceParameter',
    'createDrumPreviewBranches',
    'setYeastProcessorBypass',
    'addYeastProcessor',
    'reorderYeastProcessor',
    'removeYeastProcessor',
    'setYeastArpPattern',
    'setYeastProcessorParam',
] as const satisfies readonly Extract<RuntimeActionType, string>[];

export type DeviceCallName = (typeof deviceActionNames)[number];

type YeastSnapshot = Extract<RuntimeAction, { type: 'removeYeastProcessor' }>['payload']['expectedProcessor'];
type YeastSteps = Extract<RuntimeAction, { type: 'setYeastArpPattern' }>['payload']['steps'];
type YeastGrounding = {
    deviceId: string;
    trackId: string;
    trackFrozen: boolean;
    processors: readonly { snapshot: YeastSnapshot; arpSteps: YeastSteps | null }[];
};

type DeviceStrategyInput = {
    call: ToolCallResult;
    context: ProjectContext;
    index: number;
    sectionSignatures: readonly SectionPlanningSignature[];
    yeastRacks?: readonly {
        deviceId: string;
        trackId: string;
        trackFrozen: boolean;
        processorTypes?: readonly {
            type: Extract<RuntimeAction, { type: 'addYeastProcessor' }>['payload']['type'];
            name: string;
        }[];
        processors: readonly ({ id: string; bypassed: boolean } & Partial<{
            type: YeastSnapshot['type'];
            parameters: readonly { id: string; value: number; valuePresent: boolean }[];
        }>)[];
        grounding?: YeastGrounding;
    }[];
    parseYeastArpPattern?: (value: unknown) => YeastSteps | null;
    isYeastScalarValue?: (
        type: string,
        id: string,
        value: number,
        params?: Readonly<Record<string, number>>
    ) => boolean;
    mintYeastProcessorId?: () => string;
};

type DeviceStrategy<Name extends DeviceCallName> = (
    input: DeviceStrategyInput
) => Extract<RuntimeAction, { type: Name }> | LlmActionRejection;

type DeviceStrategyDefinition<Name extends DeviceCallName> = {
    [StrategyName in Name]: {
        name: StrategyName;
        transform: DeviceStrategy<StrategyName>;
    };
}[Name];

function findYeastRack(
    context: ProjectContext,
    racks: NonNullable<DeviceStrategyInput['yeastRacks']>,
    deviceId: string
) {
    const owners = context.tracks.flatMap((track) =>
        track.devices.filter((device) => device.id === deviceId).map((device) => ({ track, device }))
    );
    const matching = racks.filter((rack) => rack.deviceId === deviceId);
    const owner = owners[0];
    const rack = matching[0];
    if (
        owners.length !== 1 ||
        matching.length !== 1 ||
        !owner ||
        !rack ||
        owner.device.type !== 'yeast' ||
        owner.track.frozen === true ||
        rack.trackId !== owner.track.id ||
        rack.trackFrozen
    ) {
        return null;
    }
    return rack;
}

function isStableYeastId(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && !value.startsWith('$');
}

type YeastTargetArguments = Record<string, unknown> & { deviceId: string; processorId: string };
type YeastScalarArguments = YeastTargetArguments & { paramId: string; value: number };

function hasYeastTarget(args: Record<string, unknown>): args is YeastTargetArguments {
    return isStableYeastId(args.deviceId) && isStableYeastId(args.processorId);
}

function isYeastAddArguments(args: Record<string, unknown>): args is Record<string, unknown> & {
    deviceId: string;
    type: string;
    name: string;
} {
    return (
        hasExactKeys(args, ['deviceId', 'type', 'name']) &&
        isStableYeastId(args.deviceId) &&
        typeof args.type === 'string' &&
        typeof args.name === 'string' &&
        Boolean(args.name.trim())
    );
}

function isYeastScalarArguments(args: Record<string, unknown>): args is YeastScalarArguments {
    return (
        hasExactKeys(args, ['deviceId', 'processorId', 'paramId', 'value']) &&
        hasYeastTarget(args) &&
        typeof args.paramId === 'string' &&
        Boolean(args.paramId.trim()) &&
        isFiniteNumber(args.value)
    );
}

function isMatchingHumanizerPreimage(
    type: YeastSnapshot['type'] | undefined,
    matches: readonly { snapshot: YeastSnapshot }[]
): boolean {
    if (type !== 'humanizer') {
        return true;
    }
    return matches.length === 1 && matches[0]?.snapshot.type === type;
}

function validScalarValues(input: {
    type: YeastSnapshot['type'];
    args: YeastScalarArguments;
    control: { value: number; valuePresent: boolean };
    saved: YeastSnapshot | undefined;
    validate: NonNullable<DeviceStrategyInput['isYeastScalarValue']>;
}): boolean {
    const { type, args, control, saved, validate } = input;
    if (!validate(type, args.paramId, args.value, saved?.params)) {
        return false;
    }
    return !control.valuePresent || validate(type, args.paramId, control.value);
}

function readUniqueScalar(rack: NonNullable<DeviceStrategyInput['yeastRacks']>[number], args: YeastScalarArguments) {
    const matches = rack.processors.filter((processor) => processor.id === args.processorId);
    const processor = matches[0];
    const controls = processor?.parameters?.filter((control) => control.id === args.paramId) ?? [];
    const control = controls[0];
    if (matches.length !== 1 || !processor?.type || controls.length !== 1 || !control) {
        return null;
    }
    return { processor, type: processor.type, control };
}

function isDeviceParameterArguments(
    args: Record<string, unknown>
): args is Record<string, unknown> & { deviceId: string; paramId: string; value: number } {
    return (
        hasExactKeys(args, ['deviceId', 'paramId', 'value']) &&
        typeof args.deviceId === 'string' &&
        typeof args.paramId === 'string' &&
        isFiniteNumber(args.value)
    );
}

function readValidScalarControl(
    rack: NonNullable<DeviceStrategyInput['yeastRacks']>[number],
    args: YeastScalarArguments,
    isYeastScalarValue: NonNullable<DeviceStrategyInput['isYeastScalarValue']>
) {
    const resolved = readUniqueScalar(rack, args);
    if (!resolved) {
        return null;
    }
    const { processor, type, control } = resolved;
    const grounding = readMatchingGrounding(rack);
    const groundedProcessors = grounding?.processors.filter((item) => item.snapshot.id === args.processorId) ?? [];
    const saved = groundedProcessors[0]?.snapshot;
    if (!isMatchingHumanizerPreimage(type, groundedProcessors)) {
        return null;
    }
    if (!validScalarValues({ type, args, control, saved, validate: isYeastScalarValue })) {
        return null;
    }

    return { processor, control };
}

function readMatchingGrounding(rack: NonNullable<DeviceStrategyInput['yeastRacks']>[number] | null) {
    const grounding = rack?.grounding;
    if (
        !rack ||
        !grounding ||
        grounding.deviceId !== rack.deviceId ||
        grounding.trackId !== rack.trackId ||
        grounding.trackFrozen
    ) {
        return null;
    }
    return grounding;
}

const deviceStrategyDefinitions = [
    {
        name: 'addDevice',
        transform: ({ call, context, index }) => {
            const args = call.arguments;
            const track = findTrack(context, args.trackId);
            const deviceType = findAvailableDeviceType(context, args.deviceType);
            const hasSupportedKeys =
                hasExactKeys(args, ['trackId', 'deviceType']) ||
                hasExactKeys(args, ['trackId', 'deviceType', 'afterDeviceId']);
            let afterDevice;
            if (typeof args.afterDeviceId === 'string') {
                afterDevice = track?.devices.find((device) => device.id === args.afterDeviceId);
            }
            if (
                !hasSupportedKeys ||
                !track ||
                track.kind === 'vca' ||
                track.frozen === true ||
                !deviceType ||
                (args.afterDeviceId !== undefined && !afterDevice)
            ) {
                return rejection(
                    index,
                    call.name,
                    'Expected a non-frozen device-capable track, one platform-available built-in device type, and an optional anchor device on that track'
                );
            }
            return {
                type: 'addDevice',
                payload: {
                    trackId: track.id,
                    deviceType: deviceType.id,
                    ...(afterDevice ? { afterDeviceId: afterDevice.id } : {}),
                },
            };
        },
    },
    {
        name: 'removeDevice',
        transform: ({ call, context, index }) => {
            const args = call.arguments;
            const target = findDeviceTarget(context, args.deviceId);
            if (!hasExactKeys(args, ['deviceId']) || !target) {
                return rejection(index, call.name, 'Expected one existing deviceId');
            }
            return { type: 'removeDevice', payload: { deviceId: target.device.id } };
        },
    },
    {
        name: 'setDeviceParameter',
        transform: ({ call, context, index }) => {
            const args = call.arguments;
            if (!isDeviceParameterArguments(args)) {
                return rejection(index, call.name, 'Expected an available device parameter and finite value');
            }
            const target = findDeviceTarget(context, args.deviceId);
            const parameter = (target?.device.parameters ?? []).find((candidate) => candidate.id === args.paramId);
            if (target && !parameter) {
                // Name what the device does declare, so a retired or misremembered id
                // (a drum kit's former `gain`, now `level`) points at its replacement.
                const declaredIds = (target.device.parameters ?? []).map((candidate) => candidate.id);
                return rejection(
                    index,
                    call.name,
                    `Device ${target.device.type} declares no parameter "${args.paramId}"; its parameters are: ${declaredIds.join(', ') || 'none'}`
                );
            }
            if (!target || !parameter) {
                return rejection(
                    index,
                    call.name,
                    'Expected a descriptor-backed parameter value within project bounds'
                );
            }
            if (target.track.frozen === true || !isValidParameterValue(parameter, args.value)) {
                return rejection(
                    index,
                    call.name,
                    'Expected a descriptor-backed parameter value within project bounds'
                );
            }
            const valueUnit = normalizeDeviceParameterValueUnit(parameter.unit);
            let valueGuard: { expectedValue?: number; expectedValuePresent?: boolean } = {
                expectedValue: parameter.value,
            };
            if (parameter.valuePresent === false) {
                valueGuard = { expectedValuePresent: false };
            }
            return {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: target.device.id,
                    paramId: parameter.id,
                    value: args.value,
                    ...(valueUnit === null ? {} : { valueUnit }),
                    expectedTrackId: target.track.id,
                    expectedDeviceType: target.device.type,
                    expectedDeviceIds: target.track.devices.map((device) => device.id),
                    ...valueGuard,
                    expectedTrackFrozen: false,
                },
            };
        },
    },
    {
        name: 'bypassDevice',
        transform: ({ call, context, index }) => {
            const args = call.arguments;
            if (
                !hasExactKeys(args, ['deviceId', 'bypassed']) ||
                !findDevice(context, args.deviceId) ||
                typeof args.deviceId !== 'string' ||
                typeof args.bypassed !== 'boolean'
            ) {
                return rejection(index, call.name, 'Expected an available deviceId and boolean bypassed value');
            }
            return { type: 'bypassDevice', payload: { deviceId: args.deviceId, bypassed: args.bypassed } };
        },
    },
    {
        name: 'setYeastProcessorBypass',
        transform: ({ call, context, index, yeastRacks = [] }) => {
            const args = call.arguments;
            if (
                !hasExactKeys(args, ['deviceId', 'processorId', 'bypassed']) ||
                !hasYeastTarget(args) ||
                typeof args.bypassed !== 'boolean'
            ) {
                return rejection(
                    index,
                    call.name,
                    'Expected an exact Yeast device and processor with a boolean bypass value'
                );
            }
            const rack = findYeastRack(context, yeastRacks, args.deviceId);
            const processors = rack?.processors.filter((processor) => processor.id === args.processorId) ?? [];
            const processor = processors[0];
            if (!rack || processors.length !== 1 || !processor) {
                return rejection(index, call.name, 'Expected one existing processor on an unfrozen Yeast device');
            }
            return {
                type: 'setYeastProcessorBypass',
                payload: {
                    deviceId: rack.deviceId,
                    processorId: processor.id,
                    bypassed: args.bypassed,
                    expectedBypassed: processor.bypassed,
                },
            };
        },
    },
    {
        name: 'addYeastProcessor',
        transform: ({ call, context, index, yeastRacks = [], mintYeastProcessorId }) => {
            const args = call.arguments;
            if (!isYeastAddArguments(args)) {
                return rejection(
                    index,
                    call.name,
                    'Expected an existing Yeast device, processor type, and nonempty name'
                );
            }
            const rack = findYeastRack(context, yeastRacks, args.deviceId);
            const type = rack?.processorTypes?.find((entry) => entry.type === args.type);
            if (!rack || !type || !mintYeastProcessorId) {
                return rejection(
                    index,
                    call.name,
                    'Expected an unfrozen Yeast device and an owner-catalog processor type'
                );
            }
            const processorId = mintYeastProcessorId();
            if (
                !processorId ||
                processorId === rack.deviceId ||
                rack.processors.some((processor) => processor.id === processorId)
            ) {
                return rejection(index, call.name, 'Could not assign a distinct Yeast processor ID');
            }
            return {
                type: 'addYeastProcessor',
                payload: { deviceId: rack.deviceId, processorId, type: type.type, name: args.name },
            };
        },
    },
    {
        name: 'reorderYeastProcessor',
        transform: ({ call, context, index, yeastRacks = [] }) => {
            const args = call.arguments;
            if (
                !hasExactKeys(args, ['deviceId', 'processorId', 'toIndex']) ||
                !hasYeastTarget(args) ||
                typeof args.toIndex !== 'number' ||
                !Number.isInteger(args.toIndex)
            ) {
                return rejection(
                    index,
                    call.name,
                    'Expected an exact Yeast device, processor, and integer destination'
                );
            }
            const rack = findYeastRack(context, yeastRacks, args.deviceId);
            const order = rack?.processors.map((processor) => processor.id) ?? [];
            if (
                !rack ||
                order.filter((id) => id === args.processorId).length !== 1 ||
                args.toIndex < 0 ||
                args.toIndex >= order.length
            ) {
                return rejection(index, call.name, 'Expected one rack member and a destination inside that rack');
            }
            return {
                type: 'reorderYeastProcessor',
                payload: {
                    deviceId: rack.deviceId,
                    processorId: args.processorId,
                    toIndex: args.toIndex,
                    expectedOrder: order,
                },
            };
        },
    },
    {
        name: 'removeYeastProcessor',
        transform: ({ call, context, index, yeastRacks = [] }) => {
            const args = call.arguments;
            if (!hasExactKeys(args, ['deviceId', 'processorId']) || !hasYeastTarget(args)) {
                return rejection(index, call.name, 'Expected an exact Yeast device and processor');
            }
            const rack = findYeastRack(context, yeastRacks, args.deviceId);
            const grounding = readMatchingGrounding(rack);
            if (!rack || !grounding) {
                return rejection(index, call.name, 'Expected an unfrozen Yeast rack with saved owner state');
            }
            const matches = grounding.processors.flatMap((item, position) =>
                item.snapshot.id === args.processorId ? [{ item, position }] : []
            );
            const match = matches[0];
            if (matches.length !== 1 || !match) {
                return rejection(index, call.name, 'Expected one existing processor on the named Yeast rack');
            }
            return {
                type: 'removeYeastProcessor',
                payload: {
                    deviceId: rack.deviceId,
                    processorId: match.item.snapshot.id,
                    expectedProcessor: structuredClone(match.item.snapshot),
                    expectedIndex: match.position,
                },
            };
        },
    },
    {
        name: 'setYeastArpPattern',
        transform: ({ call, context, index, yeastRacks = [], parseYeastArpPattern }) => {
            const args = call.arguments;
            if (
                !hasExactKeys(args, ['deviceId', 'processorId', 'steps']) ||
                !hasYeastTarget(args) ||
                !parseYeastArpPattern
            ) {
                return rejection(index, call.name, 'Expected an exact Yeast arpeggiator and a valid pattern');
            }
            const steps = parseYeastArpPattern(args.steps);
            const rack = findYeastRack(context, yeastRacks, args.deviceId);
            const grounding = readMatchingGrounding(rack);
            if (!steps || !rack || !grounding) {
                return rejection(index, call.name, 'Expected an unfrozen Yeast rack and a valid pattern');
            }
            const matches = grounding.processors.filter((item) => item.snapshot.id === args.processorId);
            const match = matches[0];
            if (matches.length !== 1 || !match || match.snapshot.type !== 'arpeggiator' || !match.arpSteps) {
                return rejection(index, call.name, 'Expected one existing arpeggiator on the named Yeast rack');
            }
            return {
                type: 'setYeastArpPattern',
                payload: {
                    deviceId: rack.deviceId,
                    processorId: match.snapshot.id,
                    steps,
                    expectedSteps: structuredClone(match.arpSteps),
                },
            };
        },
    },
    {
        name: 'setYeastProcessorParam',
        transform: ({ call, context, index, yeastRacks = [], isYeastScalarValue }) => {
            const args = call.arguments;
            if (!isYeastScalarArguments(args) || !isYeastScalarValue) {
                return rejection(index, call.name, 'Expected an exact Yeast device, processor and scalar value');
            }
            const rack = findYeastRack(context, yeastRacks, args.deviceId);
            const resolved = rack ? readValidScalarControl(rack, args, isYeastScalarValue) : null;
            if (!rack || !resolved) {
                return rejection(
                    index,
                    call.name,
                    'Expected one plain scalar control with valid saved and requested values'
                );
            }
            const { processor, control } = resolved;
            const payload: Extract<RuntimeAction, { type: 'setYeastProcessorParam' }>['payload'] = {
                deviceId: rack.deviceId,
                processorId: processor.id,
                paramId: control.id,
                value: args.value,
                expectedValuePresent: control.valuePresent,
            };
            if (control.valuePresent) {
                payload.expectedValue = control.value;
            }
            return { type: 'setYeastProcessorParam', payload };
        },
    },
    {
        name: 'createDrumPreviewBranches',
        transform: ({ call, index, sectionSignatures }) => {
            const args = call.arguments;
            const varyingRoles = args.varyingRoles;
            const sectionMatches = sectionSignatures.filter(({ sectionId }) => sectionId === args.sectionId);
            if (
                !hasExactKeys(args, ['sectionId', 'candidateCount', 'varyingRoles']) ||
                typeof args.sectionId !== 'string' ||
                sectionMatches.length !== 1 ||
                args.candidateCount !== 3 ||
                !Array.isArray(varyingRoles) ||
                varyingRoles.length !== 2 ||
                varyingRoles[0] !== 'snare' ||
                varyingRoles[1] !== 'hi-hat'
            ) {
                return rejection(
                    index,
                    call.name,
                    'Expected one exact section, exactly three candidates, and ordered Snare then Hi-Hat variation roles'
                );
            }
            return {
                type: 'createDrumPreviewBranches',
                payload: {
                    sectionId: args.sectionId,
                    candidateCount: 3,
                    varyingRoles: ['snare', 'hi-hat'],
                },
            };
        },
    },
] as const satisfies readonly DeviceStrategyDefinition<DeviceCallName>[];

export const deviceStrategyRegistry = createLlmActionStrategyRegistry<
    DeviceCallName,
    DeviceStrategyInput,
    RuntimeAction | LlmActionRejection
>(deviceStrategyDefinitions, deviceActionNames);

function isDeviceCallName(value: string): value is DeviceCallName {
    return deviceActionNames.some((actionName) => actionName === value);
}

export function bridgeDeviceToolCall(input: DeviceStrategyInput): RuntimeAction | LlmActionRejection | null {
    if (!isDeviceCallName(input.call.name)) {
        return null;
    }
    const strategy = deviceStrategyRegistry.get(input.call.name);
    if (!strategy) {
        throw new Error(`Missing LLM action strategy: ${input.call.name}`);
    }
    return strategy(input);
}
