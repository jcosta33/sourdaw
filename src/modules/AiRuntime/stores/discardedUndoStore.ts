import { createStore } from '#/infra/store/createStore';
import { type UndoHistoryStoreState } from '#/modules/Command/stores';

type UndoEntry = UndoHistoryStoreState['past'][number];

/** The entries of each undone request change that the undo history has since dropped, by revert group. */
type DiscardedUndoState = { entriesByGroupId: ReadonlyMap<string, readonly UndoEntry[]> };

/** Kept for this session only. */
export const discardedUndoStore = createStore<DiscardedUndoState>({
    initialData: { entriesByGroupId: new Map() },
});
