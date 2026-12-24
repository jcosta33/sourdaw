import { type RefObject, useLayoutEffect, useRef, useState } from 'react';

/** Where the card was asked for: the pointer, or the step it opens under. */
export type StepCardAnchor = { x: number; top: number; bottom: number };

export const STEP_CARD_WIDTH_PX = 360;
const WINDOW_INSET_PX = 8;

/**
 * What the menu surface is given so that the whole card stands in the window: under the anchor, over it, or as
 * low as it fits. A card taller than the window starts at the top, where the surface lets it scroll.
 */
function getPlacement(anchor: StepCardAnchor, height: number) {
    const lowest = window.innerHeight - WINDOW_INSET_PX - height;
    const above = anchor.top - height;
    let y = anchor.bottom;
    if (y > lowest) {
        y = above >= WINDOW_INSET_PX ? above : lowest;
    }

    return {
        x: Math.max(WINDOW_INSET_PX, anchor.x),
        y: Math.max(WINDOW_INSET_PX, y),
        xClampOffset: Math.min(STEP_CARD_WIDTH_PX + WINDOW_INSET_PX, window.innerWidth - WINDOW_INSET_PX),
        // The height is already accounted for, so the surface has no reason to turn the card upward itself.
        yClampOffset: 0,
    };
}

export function useStepCardPlacement(
    anchor: StepCardAnchor,
    soundCount: number
): {
    cardRef: RefObject<HTMLDivElement | null>;
    placement: ReturnType<typeof getPlacement>;
} {
    const cardRef = useRef<HTMLDivElement>(null);
    const [height, setHeight] = useState(0);

    // Measured before the paint, and again when another kit brings more or fewer sounds under the open card.
    useLayoutEffect(() => {
        const card = cardRef.current;
        if (card) {
            setHeight(card.scrollHeight + card.offsetHeight - card.clientHeight);
        }
    }, [soundCount]);

    return { cardRef, placement: getPlacement(anchor, height) };
}
