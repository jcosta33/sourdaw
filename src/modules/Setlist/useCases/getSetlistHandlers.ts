import { handleNextSetlistItem } from '../handlers/setlist/handleNextSetlistItem';
import { handlePreviousSetlistItem } from '../handlers/setlist/handlePreviousSetlistItem';
import { handleSetSetlist } from '../handlers/setlist/handleSetSetlist';

export type SetlistHandlersMap = {
    nextSetlistItem: typeof handleNextSetlistItem;
    previousSetlistItem: typeof handlePreviousSetlistItem;
    setSetlist: typeof handleSetSetlist;
};

/**
 * Merges Setlist `ActionHandler` maps for Command. Does **not** call `createHandler` here.
 */
export function getSetlistHandlers(): SetlistHandlersMap {
    return {
        nextSetlistItem: handleNextSetlistItem,
        previousSetlistItem: handlePreviousSetlistItem,
        setSetlist: handleSetSetlist,
    };
}
