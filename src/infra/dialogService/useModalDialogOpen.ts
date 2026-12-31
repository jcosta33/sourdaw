import { useSyncExternalStore } from 'react';

export const DIALOG_CONTENT_SELECTOR = '[data-slot="dialog-content"]';

// The shared dialog portals straight under the body, so the body's own children are all there is to watch.
function subscribeToBodyChildren(onChange: () => void): () => void {
    const observer = new MutationObserver(onChange);
    observer.observe(document.body, { childList: true });
    return () => observer.disconnect();
}

function readModalDialogOpen(): boolean {
    return document.querySelector(DIALOG_CONTENT_SELECTOR) !== null;
}

export function useModalDialogOpen(): boolean {
    return useSyncExternalStore(subscribeToBodyChildren, readModalDialogOpen);
}
