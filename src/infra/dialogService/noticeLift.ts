import type { CSSProperties } from 'react';

/** The distance from the window's bottom at which the notice card rests. */
const RESTING_BOTTOM = 38;
const TOP_MARGIN = 12;
const GAP_ABOVE_FOOT = 8;

type NoticeLiftInput = {
    /** `height` is what all the card says needs, whether or not the card is clamped now. */
    card: { left: number; right: number; height: number };
    /** The dialog's button row. */
    foot: Pick<DOMRectReadOnly, 'left' | 'right' | 'top' | 'bottom'>;
    viewportHeight: number;
};

/**
 * The bottom offset that stands the card just above the dialog's foot, or nothing while the card at rest
 * leaves the foot uncovered.
 */
export function findNoticeLift({ card, foot, viewportHeight }: NoticeLiftInput): number | undefined {
    const { left, right, top, bottom } = foot;
    const restingBottom = viewportHeight - RESTING_BOTTOM;
    const restingTop = Math.max(restingBottom - card.height, TOP_MARGIN);

    const besideFoot = card.right <= left || card.left >= right;
    const clearOfFoot = restingTop >= bottom || restingBottom <= top;
    if (besideFoot || clearOfFoot) {
        return undefined;
    }
    return viewportHeight - top + GAP_ABOVE_FOOT;
}

/** How far a control has to rise to clear the card standing at `lift`, or 0 while the card leaves it in sight. */
export function findControlRise({ card, foot: box, viewportHeight }: NoticeLiftInput, lift = RESTING_BOTTOM): number {
    const cardBottom = viewportHeight - lift;
    const cardTop = Math.max(cardBottom - card.height, TOP_MARGIN);
    const beside = card.right <= box.left || card.left >= box.right;
    const clear = beside || box.bottom <= cardTop || box.top >= cardBottom;
    if (clear) {
        return 0;
    }
    return box.bottom - cardTop + GAP_ABOVE_FOOT;
}

/** Stands the card at the lifted offset and keeps it inside the window from there. */
export function liftedNoticeStyle(lift: number): CSSProperties {
    return { bottom: lift, maxHeight: `calc(100dvh - ${lift + TOP_MARGIN}px)` };
}
