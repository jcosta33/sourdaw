import { type RefObject, useLayoutEffect, useState } from 'react';

import { SONG_PICTURE_WIDTH } from './exportSongPicture';

/** The width the picture has to draw in, in pixels; the drawn width until it is first measured. */
export const useSongPictureWidth = (ref: RefObject<HTMLElement | null>): number => {
    const [width, setWidth] = useState(SONG_PICTURE_WIDTH);

    useLayoutEffect(() => {
        const element = ref.current;
        if (!element) {
            return undefined;
        }
        // The observer reports once on its own as it starts, before the first paint.
        const observer = new ResizeObserver((entries) => {
            for (const entry of entries) {
                if (entry.contentRect.width > 0) {
                    setWidth(entry.contentRect.width);
                }
            }
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, [ref]);

    return width;
};
