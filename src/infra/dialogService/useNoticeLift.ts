import { type CSSProperties, type RefObject, useLayoutEffect, useState } from 'react';

import { findNoticeLift, liftedNoticeStyle } from './noticeLift';
import { DIALOG_CONTENT_SELECTOR, useModalDialogOpen } from './useModalDialogOpen';

const DIALOG_FOOT_SELECTOR = '[data-slot="dialog-footer"]';

function readLift(card: HTMLElement, dialog: Element, foot: Element | null): number | undefined {
    const { left, right, height } = card.getBoundingClientRect();
    return findNoticeLift({
        // A clamped card is measured by all it holds, so that lifting it does not change the answer.
        card: { left, right, height: Math.max(height, card.scrollHeight) },
        dialog: dialog.getBoundingClientRect(),
        foot: foot?.getBoundingClientRect(),
        viewportHeight: window.innerHeight,
    });
}

/** Reports the lift as the card, the window or the top dialog change. Returns what ends the watch. */
function watchDialogFoot(card: HTMLElement, onLift: (lift: number | undefined) => void): () => void {
    const sized = new Set<Element>();
    const measure = (): void => {
        const dialog = Array.from(document.querySelectorAll(DIALOG_CONTENT_SELECTOR)).at(-1);
        if (!dialog) {
            onLift(undefined);
            return;
        }
        const foot = dialog.querySelector(DIALOG_FOOT_SELECTOR);
        for (const element of [card, dialog, foot]) {
            // Observing an element again reports it again, which would measure without end.
            if (element && !sized.has(element)) {
                sized.add(element);
                sizes.observe(element);
            }
        }
        contents.observe(dialog, { childList: true, subtree: true });
        onLift(readLift(card, dialog, foot));
    };
    const sizes = new ResizeObserver(measure);
    const contents = new MutationObserver(measure);

    contents.observe(document.body, { childList: true });
    window.addEventListener('resize', measure);
    // A dialog that is still opening is drawn smaller than it will be, and growing into place resizes nothing.
    document.addEventListener('animationend', measure);
    measure();

    return () => {
        sizes.disconnect();
        contents.disconnect();
        window.removeEventListener('resize', measure);
        document.removeEventListener('animationend', measure);
    };
}

/** Where the notice card has to stand so as not to cover the foot of an open dialog. */
export function useNoticeLift(cardRef: RefObject<HTMLElement | null>): CSSProperties | undefined {
    const dialogOpen = useModalDialogOpen();
    const [lift, setLift] = useState<number>();

    useLayoutEffect(() => {
        const card = cardRef.current;
        if (!dialogOpen || !card) {
            return undefined;
        }
        return watchDialogFoot(card, setLift);
    }, [dialogOpen, cardRef]);

    if (!dialogOpen || lift === undefined) {
        return undefined;
    }
    return liftedNoticeStyle(lift);
}
