import { FIRST_LOAD_HINT_KEY } from './firstLoadHintStorageKey';

export function readFirstLoadHintShown(): boolean | null {
    try {
        const storage = window.localStorage;
        return storage.getItem(FIRST_LOAD_HINT_KEY) === '1';
    } catch {
        return null;
    }
}
