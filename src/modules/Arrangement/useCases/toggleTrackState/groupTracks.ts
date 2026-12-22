import { createTrack, type Track } from '../../models/Track';
import { getTrackState } from '../../repositories/track/getTrackState';
import { setTrackState } from '../../repositories/track/setTrackState';

function hasAncestorInSet(track: Track, targetIds: ReadonlySet<string>, byId: ReadonlyMap<string, Track>): boolean {
    const visited = new Set<string>([track.id]);
    let currentParentId = track.parentId;
    while (currentParentId !== null) {
        if (visited.has(currentParentId)) {
            return false;
        }
        if (targetIds.has(currentParentId)) {
            return true;
        }
        visited.add(currentParentId);
        currentParentId = byId.get(currentParentId)?.parentId ?? null;
    }
    return false;
}

function collectSubtreeIds(rootId: string, tracks: readonly Track[], visited: Set<string>): Track[] {
    if (visited.has(rootId)) {
        return [];
    }
    const result: Track[] = [];
    const stack: string[] = [rootId];
    while (stack.length > 0) {
        const currentId = stack.shift();
        if (currentId === undefined || visited.has(currentId)) {
            continue;
        }
        const current = tracks.find((track) => track.id === currentId);
        if (!current) {
            continue;
        }
        visited.add(currentId);
        result.push(current);
        const childIds = tracks.filter((track) => track.parentId === currentId).map((track) => track.id);
        stack.unshift(...childIds);
    }
    return result;
}

function resolveSharedParentId(topLevelTargets: readonly Track[], byId: ReadonlyMap<string, Track>): string | null {
    const firstParentId = topLevelTargets[0]?.parentId ?? null;
    if (firstParentId === null || !byId.has(firstParentId)) {
        return null;
    }
    const allShareParent = topLevelTargets.every((track) => track.parentId === firstParentId);
    return allShareParent ? firstParentId : null;
}

export function groupTracks(
    trackIds: readonly string[],
    name: string,
    folderTrackId?: string,
    identity?: { color: string; initialAlternativeId: string }
): string | null {
    const state = getTrackState();
    if (!state) {
        return null;
    }

    const byId = new Map(state.tracks.map((track) => [track.id, track] as const));
    if (folderTrackId && byId.has(folderTrackId)) {
        return null;
    }

    const requestedIds = new Set(trackIds);
    const eligibleTargets = state.tracks.filter((track) => requestedIds.has(track.id) && track.kind !== 'master');
    const eligibleIdSet = new Set(eligibleTargets.map((track) => track.id));
    const topLevelTargets = eligibleTargets.filter((track) => !hasAncestorInSet(track, eligibleIdSet, byId));
    if (topLevelTargets.length === 0) {
        return null;
    }

    const folderParentId = resolveSharedParentId(topLevelTargets, byId);
    const folder = createTrack({
        name: name.trim() || 'Group',
        kind: 'folder',
        id: folderTrackId || undefined,
        parentId: folderParentId ?? undefined,
        color: identity?.color,
        initialAlternativeId: identity?.initialAlternativeId,
    });

    const movedIds = new Set<string>();
    const movedBlock: Track[] = [];
    for (const target of topLevelTargets) {
        movedBlock.push(...collectSubtreeIds(target.id, state.tracks, movedIds));
    }

    const firstMovedIndex = state.tracks.findIndex((track) => movedIds.has(track.id));
    let insertionIndex = state.tracks.length;
    if (firstMovedIndex !== -1) {
        insertionIndex = state.tracks.slice(0, firstMovedIndex).filter((track) => !movedIds.has(track.id)).length;
    }

    const topLevelIdSet = new Set(topLevelTargets.map((track) => track.id));
    const reparentedMovedBlock = movedBlock.map((track) =>
        topLevelIdSet.has(track.id) ? { ...track, parentId: folder.id } : track
    );
    const remaining = state.tracks.filter((track) => !movedIds.has(track.id));
    const nextTracks = [
        ...remaining.slice(0, insertionIndex),
        folder,
        ...reparentedMovedBlock,
        ...remaining.slice(insertionIndex),
    ];

    setTrackState({ ...state, tracks: nextTracks });
    return folder.id;
}
