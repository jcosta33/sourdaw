/**
 * Whether an element can be seen: part of it is on screen and the page is showing.
 */
import { type RefObject, useEffect, useState, useSyncExternalStore } from 'react';

function subscribeToPageVisibility(onChange: () => void): () => void {
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
}

const isPageShown = (): boolean => document.visibilityState !== 'hidden';

export function useElementVisible(elementRef: RefObject<Element | null>): boolean {
    const pageShown = useSyncExternalStore(subscribeToPageVisibility, isPageShown);
    // Without an observer nothing can say the element is off screen.
    const [onScreen, setOnScreen] = useState(() => typeof IntersectionObserver === 'undefined');

    useEffect(() => {
        const element = elementRef.current;
        if (!element || typeof IntersectionObserver === 'undefined') {
            return undefined;
        }
        const observer = new IntersectionObserver((entries) => {
            setOnScreen(entries.at(-1)?.isIntersecting ?? false);
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, [elementRef]);

    return pageShown && onScreen;
}
