import type { CSSProperties } from 'react';

const RESTING_RIGHT = 12;
const RESTING_BOTTOM = 38;
const EDGE_MARGIN = 12;
const DIALOG_GAP = 8;
const NOTICE_CARD_WIDTH = 320;
const DOCK_MAX_WIDTH = 640;
const DOCK_MAX_HEIGHT_RATIO = 0.25;
const DOCK_MIN_MAX_HEIGHT = 48;
const DOCK_MAX_HEIGHT_CAP = 180;

type Rect = Pick<DOMRectReadOnly, 'left' | 'right' | 'top' | 'bottom'>;

export type NoticePlacement =
    | { kind: 'rest' }
    | { kind: 'side-right' }
    | { kind: 'side-left' }
    | { kind: 'top-dock'; maxHeight: number; topClearance: number };

export type NoticePlacementInput = {
    cardHeight: number;
    dialog: Rect;
    viewportWidth: number;
    viewportHeight: number;
    currentlyDockedTop: boolean;
};

/** Maximum height of a top-docked notice so it leaves most of the viewport for the dialog. */
export function computeMaxDockedHeight(viewportHeight: number): number {
    return Math.max(
        DOCK_MIN_MAX_HEIGHT,
        Math.min(DOCK_MAX_HEIGHT_CAP, Math.floor(viewportHeight * DOCK_MAX_HEIGHT_RATIO))
    );
}

/** Chooses a notice placement around an open modal dialog so it never overlaps dialog controls. */
export function findNoticePlacement({
    cardHeight,
    dialog,
    viewportWidth,
    viewportHeight,
    currentlyDockedTop,
}: NoticePlacementInput): NoticePlacement {
    const restingCardWidth = Math.min(NOTICE_CARD_WIDTH, Math.max(0, viewportWidth - EDGE_MARGIN * 2));
    const rightSideNeeded = restingCardWidth + RESTING_RIGHT + DIALOG_GAP;
    if (viewportWidth - dialog.right >= rightSideNeeded) {
        return { kind: 'side-right' };
    }

    const leftSideNeeded = restingCardWidth + EDGE_MARGIN + DIALOG_GAP;
    if (dialog.left >= leftSideNeeded) {
        return { kind: 'side-left' };
    }

    // Once top-docked, skip vertical rest checks so a wider card that wraps shorter does not bounce back.
    if (!currentlyDockedTop) {
        const restingBottom = viewportHeight - RESTING_BOTTOM;
        const restingTop = Math.max(restingBottom - cardHeight, EDGE_MARGIN);
        if (restingTop >= dialog.bottom + DIALOG_GAP || restingBottom <= dialog.top - DIALOG_GAP) {
            return { kind: 'rest' };
        }
    }

    const maxHeight = computeMaxDockedHeight(viewportHeight);
    const dockedHeight = Math.min(cardHeight, maxHeight);
    return {
        kind: 'top-dock',
        maxHeight,
        topClearance: Math.ceil(EDGE_MARGIN + dockedHeight + DIALOG_GAP),
    };
}

/** Inline positioning overrides needed to realize a placement outside the resting bottom-right corner. */
export function noticePlacementStyle(placement: NoticePlacement): CSSProperties | undefined {
    if (placement.kind === 'rest' || placement.kind === 'side-right') {
        return undefined;
    }
    if (placement.kind === 'side-left') {
        return { left: EDGE_MARGIN, right: 'auto' };
    }
    return {
        top: EDGE_MARGIN,
        bottom: 'auto',
        left: '50%',
        right: 'auto',
        transform: 'translateX(-50%)',
        width: `min(${DOCK_MAX_WIDTH}px, calc(100vw - ${EDGE_MARGIN * 2}px))`,
        maxWidth: 'none',
        maxHeight: placement.maxHeight,
    };
}

/** Compares two notice placements so unchanged measurements do not trigger redundant renders. */
export function isSameNoticePlacement(a: NoticePlacement | undefined, b: NoticePlacement | undefined): boolean {
    if (a === b) {
        return true;
    }
    if (!a || !b || a.kind !== b.kind) {
        return false;
    }
    if (a.kind === 'top-dock' && b.kind === 'top-dock') {
        return a.maxHeight === b.maxHeight && a.topClearance === b.topClearance;
    }
    return true;
}
