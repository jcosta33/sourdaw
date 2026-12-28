import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';

import { isBuiltinSynthDevice } from '../../models/NoteInputKindByDeviceType';
import { isEngineHostedPluginDeviceType } from '../../repositories/deviceStrategy/isEngineHostedPluginDeviceType';
import { type TailDeclarationLike } from '../../services/estimateRenderTailSeconds';

import { engineParameterAdmissionRegistry } from '../engineParameterAdmissionRegistry';
import { type HostedTailSamplesByInstanceId, readHostedPluginTail } from './hostedPluginTail';

type DeviceChainEntry = {
    id: string;
    type: string;
    parameterValues: Record<string, number>;
    deviceState?: unknown;
    bypassed: boolean;
    externalInstanceId?: string;
};

/** What a tail estimate reads of a lane: what it targets, and how far its values go. */
export type TailAutomationLane = {
    parameterId: string;
    enabled?: boolean;
    linkedLaneId?: string;
    maxValue?: number;
    points?: ReadonlyArray<{ value: number; curve: string }>;
};

export type TailModulatorPlan = { deviceId: string; parameterId: string; paramMax: number; canIncrease: boolean };

export type ProjectDeviceTailsInput = {
    devices: ReadonlyArray<DeviceChainEntry>;
    automationLanes?: ReadonlyArray<TailAutomationLane>;
    modulatorPlans?: ReadonlyArray<TailModulatorPlan>;
    /**
     * Resolves a device type to its declared tail. Injected rather than looked
     * up here: the descriptors live in Arrangement's models, and AudioEngine
     * importing Arrangement's use-case barrel closes a module cycle. The caller,
     * which sits downstream of both, supplies the lookup.
     */
    tailForDeviceType: (deviceType: string) => TailDeclarationLike | undefined;
    /**
     * The tail each hosted plugin instance reported about itself, as PluginHost
     * records it. A hosted device declares none by type — every one spells
     * `external-plugin` — so its tail is its instance's. Passed in so the caller
     * that subscribes to the store hands over exactly what it rendered from.
     */
    hostedTailSamplesByInstanceId: HostedTailSamplesByInstanceId;
    /** The rate those frames are in: the running engine's, or `null` when none runs. */
    engineSampleRate: number | null;
};

function deviceTail(
    device: DeviceChainEntry,
    tailForDeviceType: ProjectDeviceTailsInput['tailForDeviceType'],
    hostedTailSamplesByInstanceId: HostedTailSamplesByInstanceId,
    engineSampleRate: number | null
): TailDeclarationLike | undefined {
    if (isEngineHostedPluginDeviceType(device.type) && device.externalInstanceId !== undefined) {
        return readHostedPluginTail(device.externalInstanceId, hostedTailSamplesByInstanceId, engineSampleRate);
    }
    return tailForDeviceType(device.type);
}

function declarationUsesAutomatedGate(tail: TailDeclarationLike | undefined, parameterId: string): boolean {
    if (!tail) {
        return false;
    }
    if (tail.kind === 'parallel') {
        return tail.tails.some((child) => declarationUsesAutomatedGate(child, parameterId));
    }
    return tail.kind === 'stateFeedbackLoop' && tail.automatableEnabledParameterId === parameterId;
}

/** Curves that never leave the range of the two points they join. */
const CONTAINED_CURVES: ReadonlySet<string> = new Set(['linear', 'exponential', 'step', 's-curve', 'stairs']);

/** The longest value a lane can reach: its points where its curves stay between them, else its range. */
function longestLaneValue({ linkedLaneId, maxValue, points = [] }: TailAutomationLane): number | undefined {
    const contained = !linkedLaneId && points.every((point) => CONTAINED_CURVES.has(point.curve));
    if (!contained) {
        return maxValue;
    }
    if (points.length === 0) {
        return undefined;
    }
    const longest = Math.max(...points.map((point) => point.value));
    return maxValue === undefined ? longest : Math.min(longest, maxValue);
}

/** A built-in synth's values with its release raised to the longest a lane reaches; any other device's as stored. */
function withAutomatedRelease(
    device: Pick<DeviceChainEntry, 'type' | 'parameterValues'> & { tail: TailDeclarationLike | undefined },
    release: number | undefined
): DeviceChainEntry['parameterValues'] {
    const stored =
        device.parameterValues.release ??
        (device.tail?.kind === 'decaySeconds' ? device.tail.defaultSeconds : undefined);
    if (release === undefined || !isBuiltinSynthDevice(device.type) || stored === undefined) {
        return device.parameterValues;
    }
    return { ...device.parameterValues, release: Math.max(stored, release) };
}

type ProjectedTailDevice = DeviceChainEntry & { tail: TailDeclarationLike | undefined };

function collectAutomatedTails(
    projected: readonly ProjectedTailDevice[],
    automationLanes: readonly TailAutomationLane[],
    modulatorPlans: readonly TailModulatorPlan[]
) {
    const automatedParameterIds = projected.map(() => new Set<string>());
    // The built-in synth's release is its tail, so a lane on it can ring longer than the stored setting.
    const automatedReleases = new Map<number, number>();
    for (const lane of automationLanes) {
        if (lane.enabled === false) {
            continue;
        }
        const deviceIndex = resolveDeviceAutomationTargetIndex(lane.parameterId, projected, (device, parameterId) => {
            return (
                device.parameterValues[parameterId] !== undefined &&
                (declarationUsesAutomatedGate(device.tail, parameterId) ||
                    (parameterId === 'release' && isBuiltinSynthDevice(device.type)))
            );
        });
        if (deviceIndex < 0) {
            continue;
        }
        const parameterId = getDeviceAutomationParameterId(lane.parameterId);
        if (!parameterId) {
            continue;
        }
        automatedParameterIds[deviceIndex]?.add(parameterId);
        const longest = longestLaneValue(lane);
        if (parameterId === 'release' && longest !== undefined) {
            automatedReleases.set(deviceIndex, Math.max(longest, automatedReleases.get(deviceIndex) ?? 0));
        }
    }

    addModulatedReleases(projected, modulatorPlans, automatedReleases);
    return { automatedParameterIds, automatedReleases };
}

function addModulatedReleases(
    projected: readonly ProjectedTailDevice[],
    modulatorPlans: readonly TailModulatorPlan[],
    automatedReleases: Map<number, number>
): void {
    for (const plan of modulatorPlans) {
        if (plan.parameterId !== 'release' || !plan.canIncrease) {
            continue;
        }
        const index = projected.findIndex(
            (device) => device.id === plan.deviceId && !device.bypassed && isBuiltinSynthDevice(device.type)
        );
        if (index >= 0) {
            automatedReleases.set(index, Math.max(plan.paramMax, automatedReleases.get(index) ?? 0));
        }
    }
}

/**
 * Carry each device's declared tail from its descriptor into the estimator's
 * shape.
 *
 * One function rather than a line inlined at each call site, because the number
 * of places that answer "how long does this chain ring?" is exactly the number
 * of answers that can disagree. Freeze used to answer it with a substring test
 * on the device type that no descriptor fed; that is the defect this seam
 * exists to make unrepeatable.
 */
export function projectDeviceTails({
    devices,
    automationLanes = [],
    modulatorPlans = [],
    tailForDeviceType,
    hostedTailSamplesByInstanceId,
    engineSampleRate,
}: ProjectDeviceTailsInput) {
    const projected = devices.map((device) => {
        const admittedParameterValues = engineParameterAdmissionRegistry.resolve(device);
        const resolvedDevice: DeviceChainEntry =
            admittedParameterValues === device.parameterValues
                ? device
                : { ...device, parameterValues: { ...admittedParameterValues } };
        return {
            id: resolvedDevice.id,
            type: resolvedDevice.type,
            parameterValues: resolvedDevice.parameterValues,
            deviceState: resolvedDevice.deviceState,
            bypassed: resolvedDevice.bypassed,
            tail: deviceTail(resolvedDevice, tailForDeviceType, hostedTailSamplesByInstanceId, engineSampleRate),
        };
    });

    const { automatedParameterIds, automatedReleases } = collectAutomatedTails(
        projected,
        automationLanes,
        modulatorPlans
    );

    return projected.map((device, index) => ({
        ...device,
        parameterValues: withAutomatedRelease(device, automatedReleases.get(index)),
        automatedParameterIds: Array.from(automatedParameterIds[index] ?? []),
    }));
}
