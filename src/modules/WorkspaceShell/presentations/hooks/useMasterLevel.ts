import { type RefObject, useEffect } from 'react';

import { getMasterPeakLevel } from '#/modules/AudioEngine/useCases';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { type MasterLevelPainter } from '../helpers/masterLevelPainters';

/**
 * Reads the master peak once per frame and hands it to a painter. Pass a module-level factory:
 * the painter it returns lives as long as the meter is mounted.
 */
export function useMasterLevel(
    scaleRef: RefObject<HTMLElement | null>,
    textRef: RefObject<HTMLElement | null>,
    createPainter: () => MasterLevelPainter
): void {
    useEffect(() => {
        const paint = createPainter();
        const animationId = `master-level-${crypto.randomUUID()}`;
        animationScheduler.register(animationId, (frameTime: DOMHighResTimeStamp) => {
            paint(getMasterPeakLevel(frameTime), {
                scale: scaleRef.current,
                text: textRef.current,
            });
        });
        return () => animationScheduler.unregister(animationId);
    }, [scaleRef, textRef, createPainter]);
}
