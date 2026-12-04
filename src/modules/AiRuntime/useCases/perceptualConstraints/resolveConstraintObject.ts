import { type ProjectContext } from '../../models/ProjectContext';
import { type SemanticCommandListRoleFamily } from '../../models/SemanticCommandList';
import { resolveRoleFamily } from '../canonicalRoleFamilies';

import { MIX_WORDS, OBJECT_MEMBER_SEPARATOR, ROLE_WORDS } from './constraintClauseWords';
import { normalizeObjectName } from './normalizeObjectName';
import { normalizeObjectText } from './normalizeObjectText';

export type ObjectResolution =
    | { kind: 'mix' }
    | { kind: 'tracks'; trackIds: string[]; families: (SemanticCommandListRoleFamily | null)[] }
    | { kind: 'unresolved' };

const MEASURABLE_TRACK_KINDS = new Set(['audio', 'midi', 'bus']);

function nameVariants(name: string): string[] {
    const normalized = normalizeObjectName(name);
    return [normalized, `${normalized}s`, normalized.replace(/s$/u, '')];
}

function measurableTracks(context: ProjectContext): ProjectContext['tracks'] {
    return context.tracks.filter((track) => MEASURABLE_TRACK_KINDS.has(track.kind));
}

/**
 * The tracks a member names, each by its name as written, brackets and all, so "Bass DI" never names Bass
 * (DI): the member's own words first, then, only where those name none, its words without the brackets
 * of an aside read inside its clause ("don't make (the) vocal louder" names Vocal).
 */
function findNamedTracks(member: string, context: ProjectContext): ProjectContext['tracks'] {
    const tracks = measurableTracks(context);
    const byName = tracksNamed(tracks, normalizeObjectName(member));
    return byName.length > 0 ? byName : tracksNamed(tracks, normalizeObjectText(member));
}

function tracksNamed(tracks: ProjectContext['tracks'], text: string): ProjectContext['tracks'] {
    return tracks.filter((track) => nameVariants(track.name).includes(text));
}

function resolveMember(member: string, context: ProjectContext): ObjectResolution {
    const normalized = normalizeObjectText(member);
    if (normalized.length === 0) {
        return { kind: 'unresolved' };
    }
    if (MIX_WORDS.has(normalized)) {
        return { kind: 'mix' };
    }
    const named = findNamedTracks(member, context);
    if (named.length > 0) {
        return { kind: 'tracks', trackIds: named.map((track) => track.id), families: named.map(resolveRoleFamily) };
    }
    const family = ROLE_WORDS.get(normalized);
    const tracks = measurableTracks(context);
    const byRole = family === undefined ? [] : tracks.filter((track) => resolveRoleFamily(track) === family);
    if (byRole.length > 0) {
        return {
            kind: 'tracks',
            trackIds: byRole.map((track) => track.id),
            families: byRole.map(() => family ?? null),
        };
    }
    return { kind: 'unresolved' };
}

/** A list ("the Bass and the Keys") resolves member by member; any unresolved member leaves the whole unresolved. */
function resolveMemberList(object: string, context: ProjectContext): ObjectResolution {
    const members = object.split(OBJECT_MEMBER_SEPARATOR).filter((member) => member.trim().length > 0);
    const trackIds: string[] = [];
    const families: (SemanticCommandListRoleFamily | null)[] = [];
    for (const member of members) {
        const resolved = resolveMember(member, context);
        if (resolved.kind !== 'tracks') {
            return members.length === 1 ? resolved : { kind: 'unresolved' };
        }
        for (const [index, trackId] of resolved.trackIds.entries()) {
            if (!trackIds.includes(trackId)) {
                trackIds.push(trackId);
                families.push(resolved.families[index] ?? null);
            }
        }
    }
    if (trackIds.length === 0) {
        return { kind: 'unresolved' };
    }
    return { kind: 'tracks', trackIds, families };
}

/**
 * The whole object text first, so a name holding a separator ("Lead or Rhythm", "Salt and Pepper")
 * is one object; only text that names nothing whole is read as a list.
 */
export function resolveConstraintObject(object: string, context: ProjectContext): ObjectResolution {
    const whole = resolveMember(object, context);
    if (whole.kind !== 'unresolved') {
        return whole;
    }
    return resolveMemberList(object, context);
}
