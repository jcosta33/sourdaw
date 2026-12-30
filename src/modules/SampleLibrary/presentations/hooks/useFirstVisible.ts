import { type RefObject, useEffect, useEffectEvent, useRef } from 'react';

export type VisibleRequest = {
    /** A new key asks again. */
    key: string;
    run: () => void;
};

/** Runs the request once, when the element is first seen in the viewport of its scrolling ancestors. */
export function useFirstVisible<TElement extends Element>(
    request: VisibleRequest | undefined
): RefObject<TElement | null> {
    const ref = useRef<TElement>(null);
    const key = request?.key;
    const run = useEffectEvent(() => request?.run());

    useEffect(() => {
        const element = ref.current;
        if (key === undefined || element === null || typeof IntersectionObserver === 'undefined') {
            return undefined;
        }
        const observer = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
                observer.disconnect();
                run();
            }
        });
        observer.observe(element);
        return () => {
            observer.disconnect();
        };
    }, [key]);

    return ref;
}
