import { type Track } from '../models/Track';

export type FolderMemberTrack = Pick<Track, 'id' | 'kind' | 'parentId' | 'collapsed'>;

/** The closed folder nearest the root that holds the track, or `null` when no folder above it is closed. */
export function getOutermostCollapsedFolderId(
    track: FolderMemberTrack,
    tracksById: ReadonlyMap<string, FolderMemberTrack>
): string | null {
    const visited = new Set<string>([track.id]);
    let parentId = track.parentId;
    let outermostId: string | null = null;

    while (parentId !== null && !visited.has(parentId)) {
        const parent = tracksById.get(parentId);
        if (!parent) {
            break;
        }
        if (parent.kind === 'folder' && parent.collapsed) {
            outermostId = parent.id;
        }
        visited.add(parentId);
        parentId = parent.parentId;
    }

    return outermostId;
}
