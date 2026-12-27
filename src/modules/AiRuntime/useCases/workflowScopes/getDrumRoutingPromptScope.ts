import {
    type DrumRoutingCandidate,
    type DrumRoutingCapability,
    type DrumRoutingProtectedTrack,
    type DrumRoutingRole,
} from '../../models/DrumRoutingCapability';
import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import { resolveWorkflowTrackIds } from '../resolveWorkflowTrackIds';

import { getDrumRoutingRole } from './getDrumRoutingRole';

type DrumRoutingPromptScope =
    | { status: 'invalid'; reason: string }
    | {
          status: 'request';
          busId: string;
          busName: string;
          protectedReturnId: string;
          protectedReturnName: string;
          targetIds: string[];
          capability?: DrumRoutingCapability;
      };

function normalizeText(value: string): string {
    return value
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function isLocked(track: ProjectContextTrack): boolean {
    return track.clips.some((clip) => clip.locked === true);
}

type RoutingClassification =
    | { classification: 'drum'; role: DrumRoutingRole; evidence: string }
    | { classification: 'non-drum'; role: string; evidence: string }
    | { classification: 'ambiguous' };

type RoutableTrack = ProjectContextTrack & { kind: 'audio' | 'midi' };

function isRoutableTrack(track: ProjectContextTrack): track is RoutableTrack {
    return track.kind === 'audio' || track.kind === 'midi';
}

function describeCanonicalRole(canonicalRole: ProjectContextTrack['canonicalRole']): {
    role: string;
    evidence: string;
} {
    const role = canonicalRole?.role ?? 'drums';
    return { role, evidence: `canonical-role:${role}:${canonicalRole?.source ?? 'unknown'}` };
}

function resolveDrumTrackIds(context: ProjectContext): ReadonlySet<string> {
    return new Set(resolveWorkflowTrackIds(context, 'drum-routing-drums', { all: [{ roleFamily: 'drums' }] }));
}

function classifyRoutingTrack(track: RoutableTrack, drumTrackIds: ReadonlySet<string>): RoutingClassification {
    const canonicalRole = track.canonicalRole;
    if (drumTrackIds.has(track.id)) {
        const described = describeCanonicalRole(canonicalRole);
        return {
            classification: 'drum',
            role: getDrumRoutingRole(described.role) ?? 'drums',
            evidence: described.evidence,
        };
    }
    if (canonicalRole === undefined || canonicalRole.role === 'unknown') {
        return { classification: 'ambiguous' };
    }
    return { classification: 'non-drum', ...describeCanonicalRole(canonicalRole) };
}

function toProtectedTrack(track: ProjectContextTrack, role: string, evidence: string): DrumRoutingProtectedTrack {
    return {
        id: track.id,
        name: track.name,
        kind: track.kind,
        role,
        roleEvidence: evidence,
        currentOutputId: typeof track.outputId === 'string' ? track.outputId : null,
        frozen: track.frozen === true,
        locked: isLocked(track),
    };
}

function collectDrumRoutingCandidates(
    context: ProjectContext,
    busId: string,
    parallelReturnId: string
):
    | { status: 'invalid'; reason: string }
    | { status: 'ok'; candidateDrums: DrumRoutingCandidate[]; protectedNonDrums: DrumRoutingProtectedTrack[] } {
    const drumTrackIds = resolveDrumTrackIds(context);
    const candidateDrums: DrumRoutingCandidate[] = [];
    const protectedNonDrums: DrumRoutingProtectedTrack[] = [];
    for (const track of context.tracks) {
        if (track.id === busId || track.id === parallelReturnId) {
            continue;
        }
        if (!isRoutableTrack(track)) {
            protectedNonDrums.push(toProtectedTrack(track, 'structural', `track-kind:${track.kind}`));
            continue;
        }
        const projection = classifyRoutingTrack(track, drumTrackIds);
        if (projection.classification === 'ambiguous') {
            return { status: 'invalid', reason: `MF-01 track role is ambiguous: ${track.id}` };
        }
        if (projection.classification === 'non-drum') {
            protectedNonDrums.push(toProtectedTrack(track, projection.role, projection.evidence));
            continue;
        }
        if (track.frozen === true || isLocked(track)) {
            return { status: 'invalid', reason: `MF-01 drum target is protected or locked: ${track.id}` };
        }
        if (typeof track.outputId !== 'string') {
            return { status: 'invalid', reason: `MF-01 drum target has no authoritative output: ${track.id}` };
        }
        candidateDrums.push({
            id: track.id,
            name: track.name,
            kind: track.kind,
            role: projection.role,
            roleEvidence: projection.evidence,
            currentOutputId: track.outputId,
            frozen: false,
            locked: false,
        });
    }
    return { status: 'ok', candidateDrums, protectedNonDrums };
}

export function getDrumRoutingPromptScope(context: ProjectContext, projectRevision?: string): DrumRoutingPromptScope {
    const buses = context.tracks.filter((track) => track.kind === 'bus' && normalizeText(track.name) === 'drum bus');
    const bus = buses.length === 1 ? buses[0] : undefined;
    if (!bus) {
        return { status: 'invalid', reason: 'MF-01 requires exactly one existing Drum Bus' };
    }
    const parallelReturns = context.tracks.filter((track) => {
        const name = normalizeText(track.name);
        return name === 'parallel compression' || name === 'parallel compression return';
    });
    const parallelReturn = parallelReturns.length === 1 ? parallelReturns[0] : undefined;
    if (!parallelReturn) {
        return { status: 'invalid', reason: 'MF-01 requires exactly one unambiguous Parallel Compression return' };
    }
    const collected = collectDrumRoutingCandidates(context, bus.id, parallelReturn.id);
    if (collected.status === 'invalid') {
        return collected;
    }
    const { candidateDrums, protectedNonDrums } = collected;
    if (candidateDrums.length === 0) {
        return { status: 'invalid', reason: 'MF-01 found no unambiguous drum tracks' };
    }
    const targetIds = candidateDrums.filter((track) => track.currentOutputId !== bus.id).map((track) => track.id);
    const protectedReturn = toProtectedTrack(parallelReturn, 'parallel-compression-return', 'exact-protected-name');
    let capability: DrumRoutingCapability | undefined;
    if (projectRevision !== undefined) {
        capability = {
            schemaVersion: 1,
            baseRevision: projectRevision,
            actionType: 'setTrackOutput',
            bus: { id: bus.id, name: bus.name, kind: 'bus' },
            candidateDrums,
            protectedReturn,
            protectedNonDrums,
            allowedAction: {
                type: 'setTrackOutput',
                exactTargetIds: targetIds,
                outputId: bus.id,
                requiredPayloadKeys: ['trackId', 'outputId'],
                forbiddenTargetIds: [parallelReturn.id, ...protectedNonDrums.map((track) => track.id)],
            },
            constraints: {
                requireCompleteExactTargetSet: true,
                requireFreshConfirmation: true,
                preserveProtectedTracks: true,
            },
        };
    }
    return {
        status: 'request',
        busId: bus.id,
        busName: bus.name,
        protectedReturnId: parallelReturn.id,
        protectedReturnName: parallelReturn.name,
        targetIds,
        capability,
    };
}
