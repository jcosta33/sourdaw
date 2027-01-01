import { type RefObject, useLayoutEffect, useState } from 'react';

export type CrustScreenSize = { width: number; height: number };

/**
 * A screen's size in CSS pixels, so its picture is drawn at that size and its figures keep theirs. The size the
 * picture is laid out for stands until the screen reports one.
 */
export function useCrustScreenSize(ref: RefObject<HTMLElement | null>, fallback: CrustScreenSize): CrustScreenSize {
    const [size, setSize] = useState(fallback);

    useLayoutEffect(() => {
        const element = ref.current;
        if (element === null) {
            return undefined;
        }
        const observer = new ResizeObserver(([entry]) => {
            const measured = entry?.contentRect;
            if (measured !== undefined && measured.width > 0 && measured.height > 0) {
                setSize({ width: measured.width, height: measured.height });
            }
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, [ref]);

    return size;
}
