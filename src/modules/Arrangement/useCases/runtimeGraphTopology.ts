import {
    createRuntimeGraphTopologyFingerprint,
    isBuiltinSynthDevice,
    isDrumDevice,
    isMidiTransformDevice,
} from '#/modules/AudioEngine/useCases';

import { GRINDER_DESCRIPTOR } from '../models/PluginDescriptors/GrinderDescriptor';
import { getAllTracks } from '../repositories/track/getAllTracks';

import type { Track, TrackKind } from '../stores/trackStore';

const GRINDER_WEB_AUDIO_CONTROL_IDS = Object.freeze(
    GRINDER_DESCRIPTOR.parameters.map(({ id }) => id).sort((left, right) => left.localeCompare(right))
);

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
        devices: track.devices
            .filter((device) => !isMidiTransformDevice(device.type))
            .map((device) => ({
                id: device.id,
                type: device.type,
                ...(device.externalInstanceId !== undefined ? { externalInstanceId: device.externalInstanceId } : {}),
                parameterIds: Object.keys(device.parameterValues).sort((left, right) => left.localeCompare(right)),
            })),
    };
}

/** Scheduler instruments remain project/native truth but have no Web Audio chain node. */
function createWebAudioGraphTopologyNode(track: Track): RuntimeGraphTopologyNode {
    const node = createRuntimeGraphTopologyNode(track);
    return {
        ...node,
        devices: node.devices
            .filter((device) => !isBuiltinSynthDevice(device.type) && !isDrumDevice(device.type))
            // Grinder presets persist additional patch fields without changing the node's declared controls.
            .map((device) => {
                if (device.type !== GRINDER_DESCRIPTOR.id) {
                    return device;
                }
                return { ...device, parameterIds: GRINDER_WEB_AUDIO_CONTROL_IDS };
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
