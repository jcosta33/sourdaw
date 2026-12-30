import { type RefObject, useEffect, useRef, useState } from 'react';

type ElementSize = { width: number; height: number };
type ElementSizeRefs = {
    widthRef: RefObject<HTMLDivElement | null>;
    heightRef: RefObject<HTMLDivElement | null>;
};

/**
 * The inner width of the element at `widthRef` and the inner height of the one at `heightRef`, or `initial`
 * for as long as they have none to report.
 */
export function useElementSize(initial: ElementSize): ElementSize & ElementSizeRefs {
    const widthRef = useRef<HTMLDivElement>(null);
    const heightRef = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState(initial);

    useEffect(() => {
        const widthElement = widthRef.current;
        const heightElement = heightRef.current;
        if (!widthElement || !heightElement) {
            return undefined;
        }
        const observer = new ResizeObserver(() => {
            const width = widthElement.clientWidth;
            const height = heightElement.clientHeight;
            if (width > 0 && height > 0) {
                setSize({ width, height });
            }
        });
        observer.observe(widthElement);
        observer.observe(heightElement);

        return () => observer.disconnect();
    }, []);

    return { ...size, widthRef, heightRef };
}
