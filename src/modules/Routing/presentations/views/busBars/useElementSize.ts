import { type RefObject, useEffect, useRef, useState } from 'react';

type ElementSize = { width: number; height: number };

/** The element's inner size, or `initial` for as long as it has none to report. */
export function useElementSize(initial: ElementSize): ElementSize & { ref: RefObject<HTMLDivElement | null> } {
    const ref = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState(initial);

    useEffect(() => {
        const element = ref.current;
        if (!element) {
            return undefined;
        }
        const observer = new ResizeObserver(() => {
            const { clientWidth: width, clientHeight: height } = element;
            if (width > 0 && height > 0) {
                setSize({ width, height });
            }
        });
        observer.observe(element);

        return () => observer.disconnect();
    }, []);

    return { ...size, ref };
}
