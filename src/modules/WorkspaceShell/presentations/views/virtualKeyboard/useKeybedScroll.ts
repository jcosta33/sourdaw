import { type RefObject, useLayoutEffect } from 'react';

import { octaveScrollLeft, resizedScrollLeft } from './keyboardKeys';

/**
 * Keeps the computer keyboard's keys on the keybed. Only mount, an octave change and a change of width move the
 * strip, so a render never undoes the musician's scrolling.
 */
export function useKeybedScroll(scrollRef: RefObject<HTMLDivElement | null>, octave: number): void {
    useLayoutEffect(() => {
        const scroller = scrollRef.current;
        if (!scroller) {
            return undefined;
        }

        let width = scroller.clientWidth;
        scroller.scrollLeft = octaveScrollLeft(octave, width);

        const observer = new ResizeObserver(() => {
            const nextWidth = scroller.clientWidth;
            // A hidden keybed has no width to follow.
            if (nextWidth === 0) {
                return;
            }
            scroller.scrollLeft = resizedScrollLeft(octave, scroller.scrollLeft, { from: width, to: nextWidth });
            width = nextWidth;
        });
        observer.observe(scroller);
        return () => observer.disconnect();
    }, [scrollRef, octave]);
}
