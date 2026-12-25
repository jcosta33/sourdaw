import { useLayoutEffect, useState } from 'react';

/** A number that changes when the document theme does, so canvas drawings can repaint. */
export function useThemeRevision(): number {
    const [themeRevision, setThemeRevision] = useState(0);

    useLayoutEffect(() => {
        if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
            return undefined;
        }

        let subscribed = true;
        const observer = new MutationObserver(() => {
            // Deferred so the token cache, which watches the same attributes, is cleared first.
            queueMicrotask(() => {
                if (subscribed) {
                    setThemeRevision((revision) => revision + 1);
                }
            });
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });

        return () => {
            subscribed = false;
            observer.disconnect();
        };
    }, []);

    return themeRevision;
}
