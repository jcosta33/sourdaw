function enabledKey(key: 'undo' | 'redo'): HTMLElement | null {
    return document.querySelector<HTMLElement>(`[data-history-key="${key}"]:not(:disabled)`);
}

/**
 * Hands focus back to the key the undo history was opened from. Stepping through the history can disable
 * it, in which case the other key takes focus, else Stop.
 */
export function focusUndoHistoryOpener(openedFrom: 'undo' | 'redo'): void {
    const otherKey = openedFrom === 'undo' ? 'redo' : 'undo';
    const target =
        enabledKey(openedFrom) ??
        enabledKey(otherKey) ??
        document.querySelector<HTMLElement>('[aria-label="Transport controls"] [aria-label="Stop"]');
    target?.focus();
}
