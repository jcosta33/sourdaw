import { type ProjectContext } from '../../models/ProjectContext';
import { type SemanticCommandListRoleFamily } from '../../models/SemanticCommandList';
import { resolveRoleFamily } from '../canonicalRoleFamilies';

import {
    BRACKET,
    LIST_OPENING,
    MIX_WORDS,
    OBJECT_MEMBER_SEPARATOR,
    QUOTE_MARK,
    ROLE_WORDS,
} from './constraintClauseWords';
import { normalizeObjectName } from './normalizeObjectName';
import { normalizeObjectText } from './normalizeObjectText';
import { normalizePhrase } from './normalizePhrase';

export type ObjectResolution =
    | { kind: 'mix' }
    | { kind: 'tracks'; trackIds: string[]; families: (SemanticCommandListRoleFamily | null)[] }
    | { kind: 'unresolved' };

const MEASURABLE_TRACK_KINDS = new Set(['audio', 'midi', 'bus']);
const BRACKETS = new RegExp(BRACKET, 'gu');
const LEADING_LIST_OPENING = new RegExp(String.raw`^${LIST_OPENING}\s+`, 'iu');

function normalizeWholeName(text: string): string {
    return normalizePhrase(text.replaceAll(QUOTE_MARK, ''));
}

function nameVariants(name: string, normalize: (value: string) => string): string[] {
    const normalized = normalize(name);
    return [normalized, `${normalized}s`, normalized.replace(/s$/u, '')];
}

function measurableTracks(context: ProjectContext): ProjectContext['tracks'] {
    return context.tracks.filter((track) => MEASURABLE_TRACK_KINDS.has(track.kind));
}

function findNamedTracksBy(tracks: ProjectContext['tracks'], member: string): ProjectContext['tracks'] {
    const byWholeName = tracksNamed(tracks, normalizeWholeName(member), normalizeWholeName);
    if (byWholeName.length > 0) {
        return byWholeName;
    }

    const strippedMember = normalizeObjectName(member);
    const byStrippedMember = tracksNamed(tracks, strippedMember, normalizeWholeName);
    if (byStrippedMember.length > 0) {
        return byStrippedMember;
    }

    return tracksNamed(tracks, strippedMember, normalizeObjectName);
}

/**
 * The tracks a member names, each by its whole name first (keeping its leading determiner before
 * dropping it) and by its name as written, brackets and all, so "Bass DI" never names Bass (DI):
 * the member's own words first, then, only where those name none, its words without the brackets
 * of an aside read inside its clause ("don't make (the) vocal louder" names Vocal).
 */
function findNamedTracks(member: string, context: ProjectContext): ProjectContext['tracks'] {
    const tracks = measurableTracks(context);
    const byName = findNamedTracksBy(tracks, member);
    return byName.length > 0 ? byName : findNamedTracksBy(tracks, member.replaceAll(BRACKETS, ''));
}

function tracksNamed(
    tracks: ProjectContext['tracks'],
    text: string,
    normalize: (value: string) => string
): ProjectContext['tracks'] {
    return tracks.filter((track) => nameVariants(track.name, normalize).includes(text));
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
    for (const [memberIndex, member] of members.entries()) {
        const direct = resolveMember(member, context);
        const resolved =
            direct.kind === 'unresolved' && memberIndex === 0 && members.length > 1
                ? resolveMember(member.replace(LEADING_LIST_OPENING, ''), context)
                : direct;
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
