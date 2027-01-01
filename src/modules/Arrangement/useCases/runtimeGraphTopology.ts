import {
    createRuntimeGraphTopologyFingerprint,
    isBuiltinSynthDevice,
    isDrumDevice,
    isMidiTransformDevice,
} from '#/modules/AudioEngine/useCases';
import {
    BACTERIA_LINEAR_CROSSOVER_REVISION_KEY,
    projectBacteriaConstructionParameterIds,
} from '#/utils/bacteriaParameterReplay';
import { resolveBuiltinDeviceType } from '#/utils/builtinDeviceTypes';

import { BUILTIN_PLUGINS } from '../models/DeviceParameter';
import { BACTERIA_DESCRIPTOR } from '../models/PluginDescriptors/BacteriaDescriptor';
import { getAllTracks } from '../repositories/track/getAllTracks';

import type { Track, TrackKind } from '../stores/trackStore';

const WEB_AUDIO_CONTROL_IDS = new Map(
    BUILTIN_PLUGINS.map(
        (descriptor) =>
            [
                descriptor.id,
                Object.freeze(
                    descriptor.parameters.map(({ id }) => id).sort((left, right) => left.localeCompare(right))
                ),
            ] as const
    )
);

function getWebAudioControlIds(deviceType: string): readonly string[] | undefined {
    const exactMatch = WEB_AUDIO_CONTROL_IDS.get(deviceType);
    if (exactMatch !== undefined) {
        return exactMatch;
    }
    const builtinType = resolveBuiltinDeviceType(deviceType);
    return builtinType !== null ? WEB_AUDIO_CONTROL_IDS.get(builtinType) : undefined;
}

export type RuntimeGraphTopologyNode = Readonly<{
    id: string;
    kind: TrackKind;
    devices: readonly Readonly<{
        id: string;
        type: string;
        externalInstanceId?: string;
        parameterIds: readonly string[];
    }>[];
}>;

/** Builds the graph-protocol shape from the Arrangement-owned project record. */
function createRuntimeGraphTopologyNode(track: Track): RuntimeGraphTopologyNode {
    return {
        id: track.id,
        kind: track.kind,
        devices: track.devices.map((device) => ({
            id: device.id,
            type: device.type,
            ...(device.externalInstanceId !== undefined ? { externalInstanceId: device.externalInstanceId } : {}),
            parameterIds: projectBacteriaConstructionParameterIds(device.type, device.parameterValues),
        })),
    };
}

/** Scheduler instruments and MIDI-transform devices remain project/native truth but have no Web Audio chain node. */
function createWebAudioGraphTopologyNode(track: Track): RuntimeGraphTopologyNode {
    const node = createRuntimeGraphTopologyNode(track);
    return {
        ...node,
        devices: node.devices
            .filter(
                (device) =>
                    !isBuiltinSynthDevice(device.type) &&
                    !isDrumDevice(device.type) &&
                    !isMidiTransformDevice(device.type)
            )
            // Built-in devices persist sparse patch fields without changing the node's declared controls.
            .map((device) => {
                const parameterIds = getWebAudioControlIds(device.type);
                if (!parameterIds) {
                    return device;
                }
                if (
                    device.type === BACTERIA_DESCRIPTOR.id &&
                    device.parameterIds.includes(BACTERIA_LINEAR_CROSSOVER_REVISION_KEY)
                ) {
                    return {
                        ...device,
                        parameterIds: [...parameterIds, BACTERIA_LINEAR_CROSSOVER_REVISION_KEY].sort((left, right) =>
                            left.localeCompare(right)
                        ),
                    };
                }
                return { ...device, parameterIds };
            }),
    };
}

/**
 * Compares compiled topology to exactly one current project owner per node.
 * Parameter values stay out of this topology identity; their IDs describe the
 * available control shape, not a claim that a runtime value was restored.
 */
function doesRuntimeGraphDeltaMatchCurrentProjectTopology(nodes: readonly RuntimeGraphTopologyNode[]): boolean {
    const tracks = getAllTracks();
    return nodes.every((node) => {
        const matches = tracks.filter((track) => track.id === node.id);
        if (matches.length !== 1) {
            return false;
        }
        const track = matches[0];
        return (
            track !== undefined &&
            createRuntimeGraphTopologyFingerprint(createWebAudioGraphTopologyNode(track)) ===
                createRuntimeGraphTopologyFingerprint(node)
        );
    });
}

function doesTrackMatchRuntimeGraphTopologyNode(track: Track, node: RuntimeGraphTopologyNode): boolean {
    return (
        createRuntimeGraphTopologyFingerprint(createRuntimeGraphTopologyNode(track)) ===
        createRuntimeGraphTopologyFingerprint(node)
    );
}

/** Project actions and Web Audio have separate topology projections. */
export const runtimeGraphTopology = Object.freeze({
    createNode: createRuntimeGraphTopologyNode,
    createWebAudioNode: createWebAudioGraphTopologyNode,
    matchesNode: doesTrackMatchRuntimeGraphTopologyNode,
    matchesCurrentProject: doesRuntimeGraphDeltaMatchCurrentProjectTopology,
});
