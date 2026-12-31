import { useEffect } from 'react';

import { type CrustWallFeed } from '../helpers/crustWallFeed';

/** How often the picture is redrawn when reduced motion is asked for. */
const STILL_REDRAW_MS = 250;

/**
 * Draws from the feed now and after every change of it, so no reading renders React. With reduced motion asked
 * for, the picture is redrawn a few times a second instead of at every reading.
 */
export function useCrustFeedDrawing(feed: CrustWallFeed, draw: () => void): void {
    useEffect(() => {
        const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
        let timer: number | null = null;

        function drawStill(): void {
            timer = null;
            draw();
        }

        draw();
        const unsubscribe = feed.subscribe(() => {
            if (!reducedMotion.matches) {
                draw();
                return;
            }
            timer ??= window.setTimeout(drawStill, STILL_REDRAW_MS);
        });

        return () => {
            unsubscribe();
            if (timer !== null) {
                window.clearTimeout(timer);
            }
        };
    }, [feed, draw]);
}
