import { type Track } from './Track';

/** Folders nested past this draw no further in. */
const MAX_FOLDER_INDENT_LEVEL = 3;

/** How many folders a row sits inside, as far as it is indented for them. A parent cycle counts once. */
export function getFolderIndentLevel(track: Track, tracks: readonly Track[]): number {
    const counted = new Set([track.id]);
    let parentId = track.parentId;
    let level = 0;

    while (parentId !== null && !counted.has(parentId) && level < MAX_FOLDER_INDENT_LEVEL) {
        counted.add(parentId);
        const parent = tracks.find((candidate) => candidate.id === parentId);
        if (!parent) {
            break;
        }
        level += 1;
        parentId = parent.parentId;
    }

    return level;
}
