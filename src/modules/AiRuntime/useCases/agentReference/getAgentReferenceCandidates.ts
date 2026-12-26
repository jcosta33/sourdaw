import { type ProjectContext } from '../../models/ProjectContext';

import { getAgentReferenceCapabilityKind } from '../batchBindings/agentReferenceCapabilityKinds';
import { hasExplicitClipSelection } from './hasExplicitClipSelection';
import { hasExplicitTrackSelection } from './hasExplicitTrackSelection';
import {
    isAgentReferenceCapabilityCandidate,
    type AgentReferenceCapability,
} from '../batchBindings/isAgentReferenceCapabilityCandidate';
import { namesTrackAsQualifiedOwner } from './namesTrackAsQualifiedOwner';
import { normalizeAgentReferenceText } from './normalizeAgentReferenceText';
import { resolveTrackOwnerReference } from './resolveTrackOwnerReference';

/**
 * One project object the prompt could be naming, drawn from the capability's collection: `name` is the
 * name it is reported by, `names` every name the prompt may state it by, that one first.
 */
export type AgentReferenceCandidate = {
    id: string;
    name: string;
    names: readonly string[];
    ownerQualified: boolean;
};

export type AgentReferenceCandidateInput = {
    prompt: string;
    capability: AgentReferenceCapability;
    context: ProjectContext;
    dependencyId?: string;
};

type Track = ProjectContext['tracks'][number];

function namedCandidate(id: string, name: string, ownerQualified: boolean): AgentReferenceCandidate {
    return { id, name, names: [name], ownerQualified };
}

function getTrackCandidates({ capability, context }: AgentReferenceCandidateInput): AgentReferenceCandidate[] {
    return context.tracks
        .filter((track) => isAgentReferenceCapabilityCandidate({ capability, context, id: track.id }))
        .map((track) => namedCandidate(track.id, track.name, false));
}

/** The tracks an owner-qualified phrase narrows to ("the EQ on Vocals"): one, none when it names several, or all. */
function getOwnerQualifiedTracks(prompt: string, context: ProjectContext): readonly Track[] {
    const ownerReference = resolveTrackOwnerReference(prompt, context);
    if (ownerReference.status === 'ambiguous') {
        return [];
    }
    if (ownerReference.status === 'unique') {
        return context.tracks.filter((track) => track.id === ownerReference.id);
    }
    return context.tracks;
}

/** The selected track when the prompt refers to it ("this track"), otherwise the owner-qualified tracks. */
function getSelectedOrOwnerQualifiedTracks(prompt: string, context: ProjectContext): readonly Track[] {
    if (!hasExplicitTrackSelection(prompt)) {
        return getOwnerQualifiedTracks(prompt, context);
    }
    return context.tracks.filter((track) => track.id === context.selectedTrackId);
}

function getClipCandidates({ prompt, context }: AgentReferenceCandidateInput): AgentReferenceCandidate[] {
    const tracks = hasExplicitClipSelection(prompt) ? context.tracks : getOwnerQualifiedTracks(prompt, context);
    return tracks.flatMap((track) => {
        const ownerQualified = namesTrackAsQualifiedOwner(prompt, track);
        return track.clips.map((clip) => namedCandidate(clip.id, clip.name, ownerQualified));
    });
}

/** The dependency's track when one is given, otherwise the selected or owner-qualified tracks. */
function getDeviceOwnerTracks({ prompt, context, dependencyId }: AgentReferenceCandidateInput): readonly Track[] {
    if (dependencyId) {
        return context.tracks.filter((track) => track.id === dependencyId);
    }
    return getSelectedOrOwnerQualifiedTracks(prompt, context);
}

/**
 * A device is stated by its type's catalog name and by the name the user gave it, unless that name
 * is a catalog type's own name: a Saturator the user called "EQ" is never what "the EQ" states.
 */
function getDeviceNames(typeName: string, userName: string | undefined, catalogNames: ReadonlySet<string>): string[] {
    if (userName === undefined || userName === typeName || catalogNames.has(normalizeAgentReferenceText(userName))) {
        return [typeName];
    }
    return [typeName, userName];
}

function getDeviceCandidates(input: AgentReferenceCandidateInput): AgentReferenceCandidate[] {
    const { prompt, capability, context } = input;
    const tracks = getDeviceOwnerTracks(input);
    const deviceTypes = context.availableDeviceTypes ?? [];
    const canonicalNamesByType = new Map(deviceTypes.map((deviceType) => [deviceType.id, deviceType.name]));
    const catalogNames = new Set(deviceTypes.map((deviceType) => normalizeAgentReferenceText(deviceType.name)));
    return tracks.flatMap((track) => {
        const ownerQualified = namesTrackAsQualifiedOwner(prompt, track);
        return track.devices
            .filter((device) =>
                isAgentReferenceCapabilityCandidate({ capability, context, dependencyId: track.id, id: device.id })
            )
            .map((device) => {
                const typeName = canonicalNamesByType.get(device.type) ?? device.type;
                const names = getDeviceNames(typeName, device.name, catalogNames);
                return { id: device.id, name: typeName, names, ownerQualified };
            });
    });
}

function getDeviceParameterCandidates({
    context,
    dependencyId,
}: AgentReferenceCandidateInput): AgentReferenceCandidate[] {
    if (!dependencyId) {
        return [];
    }
    const device = context.tracks.flatMap((track) => track.devices).find((candidate) => candidate.id === dependencyId);
    return (device?.parameters ?? []).map((parameter) => namedCandidate(parameter.id, parameter.name, false));
}

/** The lanes of the selected track when the prompt refers to it, otherwise of an owner-qualified track, or all. */
function getNarrowedAutomationLanes(prompt: string, context: ProjectContext) {
    const lanes = context.automationLanes ?? [];
    if (hasExplicitTrackSelection(prompt)) {
        return lanes.filter((lane) => lane.trackId === context.selectedTrackId);
    }
    const ownerReference = resolveTrackOwnerReference(prompt, context);
    if (ownerReference.status === 'ambiguous') {
        return [];
    }
    if (ownerReference.status === 'unique') {
        return lanes.filter((lane) => lane.trackId === ownerReference.id);
    }
    return lanes;
}

function getAutomationLaneCandidates({ prompt, context }: AgentReferenceCandidateInput): AgentReferenceCandidate[] {
    return getNarrowedAutomationLanes(prompt, context).map((lane) => {
        const owner = context.tracks.find((track) => track.id === lane.trackId);
        return namedCandidate(lane.id, lane.name, owner !== undefined && namesTrackAsQualifiedOwner(prompt, owner));
    });
}

/**
 * The objects of the capability the prompt can refer to before any is read from it: an owned object
 * only on the dependency, or on the selected or owner-qualified track ("the EQ on Vocals") when the
 * prompt narrows to one.
 */
export function getAgentReferenceCandidates(input: AgentReferenceCandidateInput): AgentReferenceCandidate[] {
    const kind = getAgentReferenceCapabilityKind(input.capability);
    if (kind === 'track') {
        return getTrackCandidates(input);
    }
    if (kind === 'clip') {
        return getClipCandidates(input);
    }
    if (input.capability === 'device' || input.capability === 'sidechain-capable-device') {
        return getDeviceCandidates(input);
    }
    if (input.capability === 'device-parameter') {
        return getDeviceParameterCandidates(input);
    }
    if (input.capability === 'automation-lane') {
        return getAutomationLaneCandidates(input);
    }
    if (input.capability === 'adjustment-layer') {
        return (input.context.adjustmentLayers ?? []).map((layer) => namedCandidate(layer.id, layer.name, false));
    }
    if (input.capability === 'vca-group') {
        return input.context.tracks
            .filter((track) => track.kind === 'vca')
            .map((track) => namedCandidate(track.id, track.name, false));
    }
    return [];
}
