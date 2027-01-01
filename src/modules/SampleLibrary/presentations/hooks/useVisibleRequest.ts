import { type RefObject, useEffect, useEffectEvent, useRef } from 'react';

export type VisibleRequest = {
    /** A new key asks again. */
    key: string;
    /** Whether it has been asked and not yet answered. */
    isAsked: boolean;
    ask: () => void;
    withdraw: () => void;
};

/**
 * Asks when the element is seen in the viewport of its scrolling ancestors, and withdraws when it is not. A
 * request taken back by someone else is asked again while the element is still in view.
 */
export function useVisibleRequest<TElement extends Element>(
    request: VisibleRequest | undefined
): RefObject<TElement | null> {
    const ref = useRef<TElement>(null);
    const key = request?.key;
    const isAsked = request?.isAsked;
    const ask = useEffectEvent(() => request?.ask());
    const withdraw = useEffectEvent(() => request?.withdraw());

    useEffect(() => {
        const element = ref.current;
        if (key === undefined || element === null || typeof IntersectionObserver === 'undefined') {
            return undefined;
        }
        // A new observer reports where the element already stands, so a change of `isAsked` looks again.
        const observer = new IntersectionObserver((entries) => {
            if (entries.at(-1)?.isIntersecting) {
                ask();
                return;
            }
            withdraw();
        });
        observer.observe(element);
        return () => {
            observer.disconnect();
        };
    }, [key, isAsked]);

    return ref;
}
