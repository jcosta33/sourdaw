import { type FolderMemberTrack, getOutermostCollapsedFolderId } from '../transformers/getOutermostCollapsedFolderId';

/** Maps each track inside a closed folder to the outermost one; other tracks have no entry. */
export function getOutermostCollapsedFolderIds(tracks: readonly FolderMemberTrack[]): Map<string, string> {
    const tracksById = new Map(tracks.map((track) => [track.id, track]));
    const folderIds = new Map<string, string>();

    for (const track of tracks) {
        const folderId = getOutermostCollapsedFolderId(track, tracksById);
        if (folderId !== null) {
            folderIds.set(track.id, folderId);
        }
    }

    return folderIds;
}
