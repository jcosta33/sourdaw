import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';

import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import {
    type SidechainRoutingCapability,
    type SidechainRoutingProtectedTarget,
    type SidechainRoutingTarget,
} from '../../models/SidechainRoutingCapability';

type SidechainRoutingPromptScope =
    | { status: 'none' }
    | { status: 'invalid'; reason: string }
    | {
          status: 'request';
          sourceTrackId: string;
          routes: Array<{ sourceTrackId: string; targetTrackId: string; targetDeviceId: string }>;
          protectedTargets: SidechainRoutingProtectedTarget[];
          capability?: SidechainRoutingCapability;
      };

const KICK_PATTERN = /^(?:kick|kick drum|bass drum|bd)(?: (?:in|out|inside|outside|sub|close|far|mic|[0-9]+))*$/u;
const BASS_PATTERN =
    /^(?:bass|bass di|di bass|bass guitar|electric bass|upright bass|bass synth|synth bass|sub bass)(?: [0-9]+)*$/u;

function normalizeText(value: string): string {
    return value
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function isLocked(track: ProjectContextTrack): boolean {
    return track.clips.some((clip) => clip.locked === true);
}

function isRoutable(track: ProjectContextTrack): boolean {
    return track.kind === 'audio' || track.kind === 'midi' || track.kind === 'bus';
}

function addProtection(
    protections: SidechainRoutingProtectedTarget[],
    protection: SidechainRoutingProtectedTarget
): void {
    if (!protections.some((candidate) => candidate.id === protection.id)) {
        protections.push(protection);
    }
}

function buildSidechainCapability(input: {
    projectRevision: string;
    source: ProjectContextTrack;
    targets: SidechainRoutingTarget[];
    protectedTargets: SidechainRoutingProtectedTarget[];
    routes: Array<{ sourceTrackId: string; targetTrackId: string; targetDeviceId: string }>;
}): SidechainRoutingCapability {
    return {
        schemaVersion: 1,
        baseRevision: input.projectRevision,
        actionType: 'addSidechainRoute',
        source: {
            trackId: input.source.id,
            trackName: input.source.name,
            role: 'kick',
            roleEvidence: `canonical-name:${normalizeText(input.source.name)}`,
        },
        targets: input.targets,
        protectedTargets: input.protectedTargets,
        allowedAction: {
            type: 'addSidechainRoute',
            exactRoutes: input.routes,
            requiredPayloadKeys: ['sourceTrackId', 'targetTrackId', 'targetDeviceId'],
        },
        constraints: {
            requireCompleteExactTargetSet: true,
            requireFreshConfirmation: true,
            preserveProtectedTargets: true,
        },
    };
}

function collectDeviceSidechainTargets(input: {
    track: ProjectContextTrack;
    normalizedName: string;
    sourceId: string;
    context: ProjectContext;
    protectedTargets: SidechainRoutingProtectedTarget[];
    targets: SidechainRoutingTarget[];
}): void {
    const { track, normalizedName, sourceId, context, protectedTargets, targets } = input;
    for (const device of track.devices) {
        const capability = getSidechainTargetCapability(device.type);
        const deviceLabel = `${track.name} ${device.name ?? device.type}`;
        if (!capability) {
            addProtection(protectedTargets, { id: device.id, name: deviceLabel, reason: 'unsupported-device' });
            continue;
        }
        const existing = (context.sidechainRoutes ?? []).some(
            (route) => route.sourceTrackId === sourceId && route.targetDeviceId === device.id
        );
        if (existing) {
            addProtection(protectedTargets, { id: device.id, name: deviceLabel, reason: 'already-routed' });
            continue;
        }
        targets.push({
            trackId: track.id,
            trackName: track.name,
            trackRole: 'bass',
            roleEvidence: `canonical-name:${normalizedName}`,
            deviceId: device.id,
            deviceName: device.name ?? device.type,
            deviceType: device.type,
            targetParameterId: capability.targetParameterId,
        });
    }
}

function collectTrackSidechainTargets(input: {
    track: ProjectContextTrack;
    sourceId: string;
    context: ProjectContext;
    protectedTargets: SidechainRoutingProtectedTarget[];
    targets: SidechainRoutingTarget[];
}): { status: 'invalid'; reason: string } | { status: 'ok' } {
    const { track, sourceId, context, protectedTargets, targets } = input;
    const normalizedName = normalizeText(track.name);
    const bassRole = isRoutable(track) && BASS_PATTERN.test(normalizedName);
    if (!bassRole) {
        if (/\b(?:bass|kick)\b/u.test(normalizedName)) {
            return { status: 'invalid', reason: `MF-06 track role is ambiguous: ${track.id}` };
        }
        addProtection(protectedTargets, { id: track.id, name: track.name, reason: 'non-bass' });
        return { status: 'ok' };
    }
    if (track.frozen === true) {
        addProtection(protectedTargets, { id: track.id, name: track.name, reason: 'frozen' });
        return { status: 'ok' };
    }
    if (isLocked(track)) {
        addProtection(protectedTargets, { id: track.id, name: track.name, reason: 'locked' });
        return { status: 'ok' };
    }
    collectDeviceSidechainTargets({ track, normalizedName, sourceId, context, protectedTargets, targets });
    return { status: 'ok' };
}

export function getSidechainRoutingPromptScope(
    context: ProjectContext,
    projectRevision?: string
): SidechainRoutingPromptScope {
    const kickTracks = context.tracks.filter(
        (track) => isRoutable(track) && KICK_PATTERN.test(normalizeText(track.name))
    );
    const source = kickTracks.length === 1 ? kickTracks[0] : undefined;
    if (source === undefined) {
        return { status: 'invalid', reason: 'MF-06 requires exactly one canonical Kick source' };
    }
    if (source.frozen === true || isLocked(source)) {
        return { status: 'invalid', reason: `MF-06 Kick source is protected or locked: ${source.id}` };
    }

    const protectedTargets: SidechainRoutingProtectedTarget[] = [];
    const targets: SidechainRoutingTarget[] = [];
    for (const track of context.tracks) {
        if (track.id === source.id) {
            continue;
        }
        const collected = collectTrackSidechainTargets({
            track,
            sourceId: source.id,
            context,
            protectedTargets,
            targets,
        });
        if (collected.status === 'invalid') {
            return collected;
        }
    }
    if (targets.length === 0) {
        return { status: 'invalid', reason: 'MF-06 found no eligible bass compressor sidechain targets' };
    }

    const routes = targets.map((target) => ({
        sourceTrackId: source.id,
        targetTrackId: target.trackId,
        targetDeviceId: target.deviceId,
    }));
    let capability: SidechainRoutingCapability | undefined;
    if (projectRevision !== undefined) {
        capability = buildSidechainCapability({ projectRevision, source, targets, protectedTargets, routes });
    }
    return { status: 'request', sourceTrackId: source.id, routes, protectedTargets, capability };
}
