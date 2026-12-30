import type { CSSProperties } from 'react';

/** The distance from the window's bottom at which the notice card rests. */
const RESTING_BOTTOM = 38;
const TOP_MARGIN = 12;
const GAP_ABOVE_FOOT = 8;
/** The height of the shared dialog foot, taken for a dialog that marks none. */
const UNMARKED_FOOT_HEIGHT = 64;

type Box = Pick<DOMRectReadOnly, 'left' | 'right' | 'top' | 'bottom'>;

type NoticeLiftInput = {
    /** `height` is what all the card says needs, whether or not the card is clamped now. */
    card: { left: number; right: number; height: number };
    dialog: Box;
    /** The dialog's button row, where it marks one. */
    foot: Box | undefined;
    viewportHeight: number;
};

/**
 * The bottom offset that stands the card just above the dialog's foot, or nothing while the card at rest
 * leaves the foot uncovered.
 */
export function findNoticeLift({ card, dialog, foot, viewportHeight }: NoticeLiftInput): number | undefined {
    const { left, right, top, bottom } = foot ?? {
        left: dialog.left,
        right: dialog.right,
        top: dialog.bottom - UNMARKED_FOOT_HEIGHT,
        bottom: dialog.bottom,
    };
    const restingBottom = viewportHeight - RESTING_BOTTOM;
    const restingTop = Math.max(restingBottom - card.height, TOP_MARGIN);

    const besideFoot = card.right <= left || card.left >= right;
    const clearOfFoot = restingTop >= bottom || restingBottom <= top;
    if (besideFoot || clearOfFoot) {
        return undefined;
    }
    return viewportHeight - top + GAP_ABOVE_FOOT;
}

/** Stands the card at the lifted offset and keeps it inside the window from there. */
export function liftedNoticeStyle(lift: number): CSSProperties {
    return { bottom: lift, maxHeight: `calc(100dvh - ${lift + TOP_MARGIN}px)` };
}
