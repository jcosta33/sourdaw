import { readRootListItemWritesSince } from '#/modules/CrdtDocument/useCases';

const FREEZE_FIELDS = ['frozen', 'frozenBufferId', 'freezeState'];
const TRACK_LIST_PATH = ['tracks', 'tracks'];

/** What the root document records as written to this track's freeze fields since `heads`. */
export function readFreezeFieldWrites(heads: readonly string[], trackId: string) {
    return readRootListItemWritesSince({
        heads,
        listPath: TRACK_LIST_PATH,
        itemId: trackId,
        keys: FREEZE_FIELDS,
    });
}
