import { collectProtectedScopes, isProjectWideScope } from '#/modules/Project/useCases';

import { type ProjectContext, type ProjectContextTrack } from '../models/ProjectContext';

/** An object scope may name the track itself or anything it owns, as batch admission reads it. */
function trackOwnsObject(track: ProjectContextTrack, objectId: string): boolean {
    return (
        track.id === objectId ||
        track.clips.some((clip) => clip.id === objectId) ||
        track.devices.some((device) => device.id === objectId)
    );
}

/** Resolves the tracks named by scoped protections, through track ownership as admission reads it. */
function collectProtectedTrackIds(
    context: Pick<ProjectContext, 'tracks'>,
    protections: ReturnType<typeof collectProtectedScopes>
): Set<string> {
    const protectedIds = new Set<string>();
    for (const track of context.tracks) {
        const isProtected = protections.some(
            ({ scope }) =>
                (scope.kind === 'track' && scope.trackId === track.id) ||
                (scope.kind === 'object' && trackOwnsObject(track, scope.objectId))
        );
        if (isProtected) {
            protectedIds.add(track.id);
        }
    }
    return protectedIds;
}

/**
 * The tracks the brief protects, read through the same protected-scope source batch admission reads:
 * locks and locked decisions alike. A project-wide protection reaches every track. A range, section
 * or decision scope guards what a time-ranged or brief-naming action touches, which a device recipe
 * on a track does not.
 */
export function readBriefProtectedTrackIds(context: Pick<ProjectContext, 'tracks' | 'productionBrief'>): Set<string> {
    const brief = context.productionBrief;
    if (brief === undefined) {
        return new Set();
    }
    const protections = collectProtectedScopes(brief);
    if (protections.some(({ scope }) => isProjectWideScope(scope))) {
        return new Set(context.tracks.map((track) => track.id));
    }
    return collectProtectedTrackIds(context, protections);
}

/**
 * The tracks protected by track, owned-object or locked-decision scopes, leaving project-wide
 * protections out so an explicitly named target stays published for admission to refuse.
 */
export function readBriefScopedProtectedTrackIds(
    context: Pick<ProjectContext, 'tracks' | 'productionBrief'>
): Set<string> {
    const brief = context.productionBrief;
    if (brief === undefined) {
        return new Set();
    }
    const protections = collectProtectedScopes(brief).filter(({ scope }) => !isProjectWideScope(scope));
    return collectProtectedTrackIds(context, protections);
}
