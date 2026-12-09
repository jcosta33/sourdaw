type ParentLinked = {
    id: string;
    parentId: string | null;
};

/**
 * Finds the tracks whose parent link closes a cycle. Tracks are visited in list
 * order and each walk follows `parentId` until it leaves the list, reaches a
 * track an earlier walk settled, or returns to a track on its own path; that
 * last track's link is the one to cut. A link to a missing track ends a walk
 * and is left alone.
 */
function findCycleClosingTrackIds(tracks: readonly ParentLinked[]): Set<string> {
    const tracksById = new Map(tracks.map((track) => [track.id, track]));
    const settled = new Set<string>();
    const closing = new Set<string>();

    for (const start of tracks) {
        const onPath = new Set<string>();
        let current: ParentLinked | undefined = start;
        while (current && !settled.has(current.id)) {
            onPath.add(current.id);
            const parent: ParentLinked | undefined =
                current.parentId === null ? undefined : tracksById.get(current.parentId);
            if (parent && onPath.has(parent.id)) {
                closing.add(current.id);
                break;
            }
            current = parent;
        }
        for (const id of onPath) {
            settled.add(id);
        }
    }
    return closing;
}

/**
 * Returns the tracks with every parent cycle broken by clearing the `parentId`
 * of the track whose link closes it. Project hydration and the CRDT sanitizer
 * both run it, because no in-app action can create a cycle but a hand-edited or
 * foreign project can carry one, and the parent walks (folder reveal, folder
 * visibility, pad ordering) assume a forest. Tracks outside a cycle keep their
 * identity, and the input array is returned when there is nothing to break.
 */
export function breakTrackParentCycles<T extends ParentLinked>(tracks: T[]): T[] {
    const closing = findCycleClosingTrackIds(tracks);
    if (closing.size === 0) {
        return tracks;
    }
    return tracks.map((track) => (closing.has(track.id) ? { ...track, parentId: null } : track));
}
