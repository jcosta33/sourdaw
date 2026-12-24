import { type RefObject, useLayoutEffect, useState } from 'react';

/** The client width of an element as it is resized; 0 until it is measured. */
export const useMeasuredWidth = (ref: RefObject<HTMLElement | null>): number => {
    const [width, setWidth] = useState(0);

    useLayoutEffect(() => {
        const element = ref.current;
        if (!element) {
            return undefined;
        }
        const measure = (): void => setWidth(element.clientWidth);
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        measure();
        return () => observer.disconnect();
    }, [ref]);

    return width;
};
