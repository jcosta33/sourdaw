import { type RefObject, useEffect, useRef, useState } from 'react';

type ElementSize = { width: number; innerWidth: number; height: number };
type ElementSizeRefs = {
    boxRef: RefObject<HTMLDivElement | null>;
    scrollerRef: RefObject<HTMLDivElement | null>;
};

/**
 * The inner width of the element at `boxRef`, and the inner width and height of the one at `scrollerRef`, or
 * `initial` for as long as they have none to report.
 */
export function useElementSize(initial: ElementSize): ElementSize & ElementSizeRefs {
    const boxRef = useRef<HTMLDivElement>(null);
    const scrollerRef = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState(initial);

    useEffect(() => {
        const box = boxRef.current;
        const scroller = scrollerRef.current;
        if (!box || !scroller) {
            return undefined;
        }
        const observer = new ResizeObserver(() => {
            const width = box.clientWidth;
            const innerWidth = scroller.clientWidth;
            const height = scroller.clientHeight;
            if (width > 0 && innerWidth > 0 && height > 0) {
                setSize({ width, innerWidth, height });
            }
        });
        observer.observe(box);
        observer.observe(scroller);

        return () => observer.disconnect();
    }, []);

    return { ...size, boxRef, scrollerRef };
}
