import { type RefObject, useEffect, useRef } from 'react';

import { dampedReduction, METER_FULL_DB, needleTransform } from '../helpers/glutenMeterScale';

/** Close enough to the target, in dB, to stop asking for frames. */
const SETTLED_DB = 0.01;

/**
 * Swing the meter's needle towards the reduction by writing its transform, so no frame renders React.
 * With reduced motion asked for, the needle stands on the value at once.
 */
export function useNeedleMotion(reductionDb: number): RefObject<SVGPathElement | null> {
    const needleRef = useRef<SVGPathElement>(null);
    const motionRef = useRef({ shown: 0, target: 0, frame: 0, previous: 0 });

    useEffect(() => {
        const motion = motionRef.current;
        motion.target = Math.min(METER_FULL_DB, Math.max(0, reductionDb));

        function show(db: number): void {
            motion.shown = db;
            needleRef.current?.setAttribute('transform', needleTransform(db));
        }

        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            cancelAnimationFrame(motion.frame);
            motion.frame = 0;
            show(motion.target);
            return;
        }

        function step(now: number): void {
            const next = dampedReduction(motion.shown, motion.target, Math.max(0, now - motion.previous));
            motion.previous = now;
            if (Math.abs(motion.target - next) < SETTLED_DB) {
                motion.frame = 0;
                show(motion.target);
                return;
            }
            show(next);
            motion.frame = requestAnimationFrame(step);
        }

        // A swing already under way picks the new target up on its next frame. Cancelling it on every meter
        // tick could keep it from ever running.
        if (motion.frame === 0 && motion.shown !== motion.target) {
            motion.previous = performance.now();
            motion.frame = requestAnimationFrame(step);
        }
    }, [reductionDb]);

    useEffect(() => {
        const motion = motionRef.current;
        return () => {
            cancelAnimationFrame(motion.frame);
            motion.frame = 0;
        };
    }, []);

    return needleRef;
}
