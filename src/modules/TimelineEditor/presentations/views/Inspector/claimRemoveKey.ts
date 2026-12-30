import { type KeyboardEvent } from 'react';

/**
 * Keeps an unmodified Delete or Backspace on a row from the app, whose own Delete takes the selected clips,
 * and runs the row's removal, where it has one, once per press.
 */
export function claimRemoveKey(event: KeyboardEvent, remove?: () => void): void {
    const isDeletion = event.key === 'Delete' || event.key === 'Backspace';
    if (!isDeletion || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    // Focus moves on to the next row, where the repeats of a held key would remove that one too.
    if (!event.repeat) {
        remove?.();
    }
}
