import { useSyncExternalStore } from 'react';

import { subscribeToFontLoads } from '#/utils/UI/canvasFont';

/**
 * One count for the page, not one per caller: a width measured before a font loaded must read as
 * stale to whoever asks next, mounted or not at the time of the load.
 */
let revision = 0;
let watchedFonts: FontFaceSet | undefined;
const listeners = new Set<() => void>();

const advance = (): void => {
    revision += 1;
    for (const listener of listeners) {
        listener();
    }
};

const readRevision = (): number => {
    // jsdom has no font set.
    if (!('fonts' in document)) {
        return revision;
    }
    const fonts = document.fonts;
    if (fonts !== watchedFonts) {
        watchedFonts = fonts;
        subscribeToFontLoads(advance);
        // Fonts already in have nothing to announce, and waiting on them would repaint every mount.
        if (fonts.status === 'loading') {
            void fonts.ready.then(advance);
        }
    }
    return revision;
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

/** Counts up as web fonts finish loading, so that text measured or drawn with a fallback is done again. */
export const useFontRevision = (): number => useSyncExternalStore(subscribe, readRevision);
