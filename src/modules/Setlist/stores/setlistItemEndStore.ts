import { createStore } from '#/infra/store/createStore';

export type SetlistItemEndState = {
    itemId: string | null;
    endPassed: boolean;
    blockedByLoop: boolean;
};

export const DEFAULT_SETLIST_ITEM_END_STATE: SetlistItemEndState = {
    itemId: null,
    endPassed: false,
    blockedByLoop: false,
};

export const setlistItemEndStore = createStore<SetlistItemEndState>({
    initialData: DEFAULT_SETLIST_ITEM_END_STATE,
});
