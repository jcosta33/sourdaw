import { type RefObject, useEffect, useRef } from 'react';

import { glutenMeterStore } from '../../stores/glutenStore';
import { createLevelHistory, isAudibleReading } from '../helpers/glutenLevelHistory';

/** How often the picture is redrawn when reduced motion is asked for. */
const STILL_REDRAW_MS = 250;

type LevelHistoryRefs = {
    beforeRef: RefObject<SVGPathElement | null>;
    afterRef: RefObject<SVGPathElement | null>;
    reductionFillRef: RefObject<SVGPathElement | null>;
    reductionLineRef: RefObject<SVGPathElement | null>;
};

/**
 * Draw a device's meter readings over time by writing the paths, so no reading or frame renders React.
 * Frames are only asked for while signal is on screen. With reduced motion asked for, the picture is redrawn
 * a few times a second instead of scrolling.
 */
export function useLevelHistory(deviceId: string): LevelHistoryRefs {
    const beforeRef = useRef<SVGPathElement>(null);
    const afterRef = useRef<SVGPathElement>(null);
    const reductionFillRef = useRef<SVGPathElement>(null);
    const reductionLineRef = useRef<SVGPathElement>(null);

    useEffect(() => {
        // One history per device, so another device starts empty.
        const history = createLevelHistory();
        const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
        let frame: number | null = null;
        let timer: number | null = null;

        function draw(nowMs: number): void {
            const paths = history.paths(nowMs);
            beforeRef.current?.setAttribute('d', paths.before);
            afterRef.current?.setAttribute('d', paths.after);
            reductionFillRef.current?.setAttribute('d', paths.reductionFill);
            reductionLineRef.current?.setAttribute('d', paths.reductionLine);
        }

        function redraw(): void {
            frame = null;
            timer = null;
            const nowMs = performance.now();
            draw(nowMs);
            if (history.isShowing(nowMs)) {
                schedule();
            }
        }

        function schedule(): void {
            if (frame !== null || timer !== null) {
                return;
            }
            if (reducedMotion.matches) {
                timer = window.setTimeout(redraw, STILL_REDRAW_MS);
            } else {
                frame = requestAnimationFrame(redraw);
            }
        }

        draw(performance.now());

        // Every tick of this device replaces its slice. A slice already seen is another device's tick.
        let seen = glutenMeterStore.value?.[deviceId];
        const unsubscribe = glutenMeterStore.subscribe((meters) => {
            const reading = meters?.[deviceId];
            if (reading === undefined || reading === seen) {
                return;
            }
            seen = reading;
            history.push(performance.now(), reading);
            if (isAudibleReading(reading)) {
                schedule();
            }
        });

        return () => {
            unsubscribe();
            if (frame !== null) {
                cancelAnimationFrame(frame);
            }
            if (timer !== null) {
                window.clearTimeout(timer);
            }
        };
    }, [deviceId]);

    return { beforeRef, afterRef, reductionFillRef, reductionLineRef };
}
