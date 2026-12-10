type ParentLinked = {
    id: string;
    parentId: string | null;
};

function smallestId(ids: readonly string[]): string | undefined {
    return ids.reduce<string | undefined>(
        (smallest, id) => (smallest === undefined || id < smallest ? id : smallest),
        undefined
    );
}

/**
 * Finds, for every parent cycle, the track whose link is cut: the member with
 * the smallest id. Choosing by id keeps the repair independent of row order, so
 * a document that keeps its cycle and only reorders its rows is repaired to the
 * same hierarchy. Each walk follows `parentId` until it leaves the list,
 * reaches a track an earlier walk settled, or returns to a track on its own
 * path, which closes a cycle made of the path from that track onward. A link to
 * a missing track ends a walk and is left alone.
 */
function findCycleCutTrackIds(tracks: readonly ParentLinked[]): Set<string> {
    const tracksById = new Map(tracks.map((track) => [track.id, track]));
    const settled = new Set<string>();
    const cuts = new Set<string>();

    for (const start of tracks) {
        const path: string[] = [];
        let current: ParentLinked | undefined = start;
        while (current && !settled.has(current.id)) {
            const closesAt = path.indexOf(current.id);
            if (closesAt !== -1) {
                const cut = smallestId(path.slice(closesAt));
                if (cut !== undefined) {
                    cuts.add(cut);
                }
                break;
            }
            path.push(current.id);
            current = current.parentId === null ? undefined : tracksById.get(current.parentId);
        }
        for (const id of path) {
            settled.add(id);
        }
    }
    return cuts;
}

/**
 * Returns the tracks with every parent cycle broken by clearing the `parentId`
 * of the cycle's member with the smallest id. Project hydration and the track
 * store's sanitizer, which also repairs a restored saved arrangement, both run
 * it, because no in-app action can create a cycle but a hand-edited or foreign
 * project can carry one, and the parent walks (folder reveal, folder
 * visibility, pad ordering) assume a forest. Tracks outside a cycle keep their
 * identity, and the input array is returned when there is nothing to break.
 */
export function breakTrackParentCycles<TTrack extends ParentLinked>(tracks: TTrack[]): TTrack[] {
    const cuts = findCycleCutTrackIds(tracks);
    if (cuts.size === 0) {
        return tracks;
    }
    return tracks.map((track) => (cuts.has(track.id) ? { ...track, parentId: null } : track));
}
