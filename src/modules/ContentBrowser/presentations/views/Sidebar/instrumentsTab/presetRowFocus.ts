import { useEffect, useState } from 'react';

export function focusPresetRow(presetId: string): void {
    document.querySelector<HTMLElement>(`[data-preset-row="${presetId}"]`)?.focus();
}

/** The neighbouring row, else the list's Back control, else the search field when a search has nothing left. */
function focusAfterRemovedRow(neighbourId: string | null): void {
    if (neighbourId !== null) {
        focusPresetRow(neighbourId);
        return;
    }
    const back = document.querySelector<HTMLElement>('[data-browser-back]');
    const target = back ?? document.querySelector<HTMLElement>('[data-browser-search]');
    target?.focus();
}

export function useFocusAfterPresetDeletion(): (neighbourId: string | null) => void {
    const [deletion, setDeletion] = useState<{ neighbourId: string | null } | null>(null);

    useEffect(() => {
        if (deletion === null) {
            return undefined;
        }
        // The confirm dialog returns focus from a timer it queues as it closes, so this one is queued after it.
        const timer = window.setTimeout(() => focusAfterRemovedRow(deletion.neighbourId), 0);
        return () => window.clearTimeout(timer);
    }, [deletion]);

    return (neighbourId) => {
        setDeletion({ neighbourId });
    };
}
