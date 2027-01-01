import { useSyncExternalStore } from 'react';

import { readTimelinePalette, type TimelinePalette } from '../renderers/timelinePalette';

function subscribeToTheme(onChange: () => void): () => void {
    // Deferred so the token cache, which watches the same attributes, is cleared first.
    const observer = new MutationObserver(() => queueMicrotask(onChange));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => observer.disconnect();
}

/** The colours the timeline draws with, for DOM that must follow them through a theme change. */
export function useTimelinePalette(): TimelinePalette {
    return useSyncExternalStore(subscribeToTheme, readTimelinePalette);
}
