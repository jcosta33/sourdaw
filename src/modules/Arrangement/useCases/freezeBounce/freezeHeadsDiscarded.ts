import { readFreezeFieldWrites } from './readFreezeFieldWrites';

/** Whether the document no longer holds `heads`, so what was written since them cannot be known. */
export function freezeHeadsDiscarded(heads: readonly string[], trackId: string): boolean {
    return readFreezeFieldWrites(heads, trackId).status === 'unknown';
}
