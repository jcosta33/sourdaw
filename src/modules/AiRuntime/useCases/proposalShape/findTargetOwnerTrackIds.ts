import { type getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

type TargetCapability = NonNullable<
    ReturnType<typeof getExecutableAppActionGroundingRules>
>['targetRules'][number]['capability'];

type OwnerReader = (context: ProjectContext, targetId: string) => string[];

function ownsItself(): string[] {
    return [];
}

function findDeviceOwner(context: ProjectContext, deviceId: string): string[] {
    const owner = context.tracks.find((track) => track.devices.some((device) => device.id === deviceId));
    return owner === undefined ? [] : [owner.id];
}

function findClipOwner(context: ProjectContext, clipId: string): string[] {
    const owner = context.tracks.find((track) => track.clips.some((clip) => clip.id === clipId));
    return owner === undefined ? [] : [owner.id];
}

function findLaneOwner(context: ProjectContext, laneId: string): string[] {
    const lane = (context.automationLanes ?? []).find((candidate) => candidate.id === laneId);
    return lane === undefined ? [] : [lane.trackId];
}

function findLayerTracks(context: ProjectContext, layerId: string): string[] {
    const layer = (context.adjustmentLayers ?? []).find((candidate) => candidate.id === layerId);
    if (layer === undefined) {
        return [];
    }
    if (layer.affectedTrackIds.length === 0) {
        return context.tracks.map((track) => track.id);
    }
    return Array.from(layer.affectedTrackIds);
}

function findVcaMembers(context: ProjectContext, vcaTrackId: string): string[] {
    return context.tracks.filter((candidate) => candidate.vcaGroupId === vcaTrackId).map((candidate) => candidate.id);
}

function findTrackOrVcaMembers(context: ProjectContext, targetId: string): string[] {
    const target = context.tracks.find((candidate) => candidate.id === targetId);
    if (target?.kind !== 'vca') {
        return [];
    }
    return findVcaMembers(context, targetId);
}

function collectModulatorTargetTrackIds(context: ProjectContext, targetId: string, affectedIds: Set<string>): void {
    for (const modulator of context.modulators ?? []) {
        if (modulator.trackId !== targetId) {
            continue;
        }
        for (const mapping of modulator.mappings) {
            if (mapping.targetTrackId !== targetId) {
                affectedIds.add(mapping.targetTrackId);
            }
        }
    }
}

function collectLinkedLaneFollowerTrackIds(context: ProjectContext, targetId: string, affectedIds: Set<string>): void {
    const lanes = context.automationLanes ?? [];
    const visitedLaneIds = new Set<string>();
    const queue: string[] = [];
    for (const lane of lanes) {
        if (lane.trackId === targetId) {
            visitedLaneIds.add(lane.id);
            queue.push(lane.id);
        }
    }
    for (let index = 0; index < queue.length; index++) {
        const sourceLaneId = queue[index];
        for (const lane of lanes) {
            if (lane.linkedLaneId !== sourceLaneId || visitedLaneIds.has(lane.id)) {
                continue;
            }
            visitedLaneIds.add(lane.id);
            queue.push(lane.id);
            if (lane.trackId !== targetId) {
                affectedIds.add(lane.trackId);
            }
        }
    }
}

function findRemovableTrackAffectedIds(context: ProjectContext, targetId: string): string[] {
    const affectedIds = new Set<string>(findTrackOrVcaMembers(context, targetId));
    collectModulatorTargetTrackIds(context, targetId, affectedIds);
    collectLinkedLaneFollowerTrackIds(context, targetId, affectedIds);
    return [...affectedIds];
}

/** One reader per target capability, so a capability the registry adds must say whose object it names. */
const OWNER_READERS: Readonly<Record<TargetCapability, OwnerReader>> = {
    track: findTrackOrVcaMembers,
    'folder-track': ownsItself,
    'armable-track': ownsItself,
    'duplicable-track': ownsItself,
    'removable-track': findRemovableTrackAffectedIds,
    'hideable-track': findTrackOrVcaMembers,
    'disableable-track': findTrackOrVcaMembers,
    'routable-source': ownsItself,
    bus: ownsItself,
    output: ownsItself,
    'device-host-track': ownsItself,
    'vca-member-track': ownsItself,
    'device-parameter': ownsItself,
    device: findDeviceOwner,
    'sidechain-capable-device': findDeviceOwner,
    clip: findClipOwner,
    'editable-clip': findClipOwner,
    'editable-audio-clip': findClipOwner,
    'editable-midi-clip': findClipOwner,
    'writable-midi-clip': findClipOwner,
    'automation-lane': findLaneOwner,
    'adjustment-layer': findLayerTracks,
    'vca-group': findVcaMembers,
};

/**
 * The tracks an existing object a target names belongs to, read by the capability the target takes:
 * a device's or clip's track, an automation lane's track, the tracks an adjustment layer processes
 * and a VCA group's members. A track-like target is its own object, and a device parameter belongs
 * to the device its sibling target names, so neither has an owner here.
 */
export function findTargetOwnerTrackIds(
    capability: TargetCapability,
    targetId: string,
    context: ProjectContext
): string[] {
    return OWNER_READERS[capability](context, targetId);
}
