import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

export type AgentReferenceCapability =
    | 'track'
    | 'folder-track'
    | 'armable-track'
    | 'duplicable-track'
    | 'removable-track'
    | 'hideable-track'
    | 'disableable-track'
    | 'frozen-track'
    | 'routable-source'
    | 'bus'
    | 'output'
    | 'device-host-track'
    | 'device'
    | 'sidechain-capable-device'
    | 'device-parameter'
    | 'adjustment-layer'
    | 'vca-group'
    | 'vca-member-track'
    | 'automation-lane'
    | 'clip'
    | 'editable-clip'
    | 'editable-audio-clip'
    | 'editable-midi-clip'
    | 'writable-midi-clip';

const duplicableTrackKinds: ReadonlySet<string> = new Set(['audio', 'midi', 'bus', 'folder']);
const routableTrackKinds: ReadonlySet<string> = new Set(['audio', 'midi', 'bus']);
const vcaMemberTrackKinds: ReadonlySet<string> = new Set(['audio', 'midi', 'bus', 'folder']);

type ContextTrack = ProjectContext['tracks'][number];

function isNotVca(track: ContextTrack): boolean {
    return track.kind !== 'vca';
}

/** Which tracks satisfy each track capability. */
const trackRules: ReadonlyMap<string, (track: ContextTrack) => boolean> = new Map([
    ['track', () => true],
    ['removable-track', (track: ContextTrack) => track.kind !== 'master'],
    ['hideable-track', (track: ContextTrack) => track.kind !== 'master'],
    ['disableable-track', (track: ContextTrack) => track.kind !== 'master'],
    ['frozen-track', (track: ContextTrack) => track.frozen === true],
    ['folder-track', (track: ContextTrack) => track.kind === 'folder'],
    ['armable-track', isNotVca],
    ['device-host-track', isNotVca],
    ['duplicable-track', (track: ContextTrack) => duplicableTrackKinds.has(track.kind)],
    ['routable-source', (track: ContextTrack) => routableTrackKinds.has(track.kind)],
    ['bus', (track: ContextTrack) => track.kind === 'bus'],
    ['output', (track: ContextTrack) => track.kind === 'bus' || track.kind === 'master'],
    ['vca-member-track', (track: ContextTrack) => vcaMemberTrackKinds.has(track.kind)],
]);

/** Applies the canonical target-capability contract to one immutable-context ID. */
export function isAgentReferenceCapabilityCandidate(input: {
    capability: string;
    context: ProjectContext;
    dependencyId?: string;
    id: string;
}): boolean {
    const trackRule = trackRules.get(input.capability);
    const track = input.context.tracks.find((candidate) => candidate.id === input.id);
    if (track && trackRule) {
        return trackRule(track);
    }
    if (input.capability === 'device') {
        return input.context.tracks.some(
            (candidate) =>
                (input.dependencyId === undefined || candidate.id === input.dependencyId) &&
                candidate.devices.some((device) => device.id === input.id)
        );
    }
    if (input.capability === 'sidechain-capable-device') {
        return input.context.tracks.some(
            (candidate) =>
                (input.dependencyId === undefined || candidate.id === input.dependencyId) &&
                candidate.devices.some(
                    (device) => device.id === input.id && getSidechainTargetCapability(device.type) !== null
                )
        );
    }
    if (input.capability === 'device-parameter') {
        return input.context.tracks.some((candidate) =>
            candidate.devices.some(
                (device) =>
                    (input.dependencyId === undefined || device.id === input.dependencyId) &&
                    (device.parameters ?? []).some((parameter) => parameter.id === input.id)
            )
        );
    }
    if (input.capability === 'adjustment-layer') {
        return (input.context.adjustmentLayers ?? []).some((layer) => layer.id === input.id);
    }
    if (input.capability === 'automation-lane') {
        return (input.context.automationLanes ?? []).some((lane) => lane.id === input.id);
    }
    if (input.capability === 'vca-group') {
        return (input.context.vcaGroups ?? []).some((group) => group.id === input.id);
    }
    const owningTrack = input.context.tracks.find((candidate) => candidate.clips.some((clip) => clip.id === input.id));
    const clip = owningTrack?.clips.find((candidate) => candidate.id === input.id);
    if (
        !clip ||
        !['clip', 'editable-clip', 'editable-audio-clip', 'editable-midi-clip', 'writable-midi-clip'].includes(
            input.capability
        )
    ) {
        return false;
    }
    if (input.capability === 'clip') {
        return true;
    }
    if (clip.locked === true) {
        return false;
    }
    if (input.capability === 'editable-audio-clip') {
        return clip.type === 'audio';
    }
    if (input.capability === 'writable-midi-clip') {
        return clip.type === 'midi' && owningTrack !== undefined && owningTrack.frozen !== true;
    }
    return input.capability !== 'editable-midi-clip' || (clip.type === 'midi' && clip.noteCount > 0);
}
