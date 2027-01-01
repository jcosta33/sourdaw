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

function isNotVca(kind: string): boolean {
    return kind !== 'vca';
}

/** Which track kinds satisfy each track capability. */
const trackKindRules: ReadonlyMap<string, (kind: string) => boolean> = new Map([
    ['track', () => true],
    ['removable-track', (kind: string) => kind !== 'master'],
    ['hideable-track', (kind: string) => kind !== 'master'],
    ['disableable-track', (kind: string) => kind !== 'master'],
    ['folder-track', (kind: string) => kind === 'folder'],
    ['armable-track', isNotVca],
    ['device-host-track', isNotVca],
    ['duplicable-track', (kind: string) => duplicableTrackKinds.has(kind)],
    ['routable-source', (kind: string) => routableTrackKinds.has(kind)],
    ['bus', (kind: string) => kind === 'bus'],
    ['output', (kind: string) => kind === 'bus' || kind === 'master'],
    ['vca-member-track', (kind: string) => vcaMemberTrackKinds.has(kind)],
    ['vca-group', (kind: string) => kind === 'vca'],
]);

const clipCapabilities: ReadonlySet<string> = new Set([
    'clip',
    'editable-clip',
    'editable-audio-clip',
    'editable-midi-clip',
    'writable-midi-clip',
]);

function matchesClipCapability(input: { capability: string; context: ProjectContext; id: string }): boolean {
    if (!clipCapabilities.has(input.capability)) {
        return false;
    }
    const owningTrack = input.context.tracks.find((candidate) => candidate.clips.some((clip) => clip.id === input.id));
    const clip = owningTrack?.clips.find((candidate) => candidate.id === input.id);
    if (!clip) {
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

/** Applies the canonical target-capability contract to one immutable-context ID. */
export function isAgentReferenceCapabilityCandidate(input: {
    capability: string;
    context: ProjectContext;
    dependencyId?: string;
    id: string;
}): boolean {
    const trackKindRule = trackKindRules.get(input.capability);
    const track = input.context.tracks.find((candidate) => candidate.id === input.id);
    if (track && trackKindRule) {
        return trackKindRule(track.kind);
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
    return matchesClipCapability(input);
}
