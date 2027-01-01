import { type CSSProperties, type RefObject, useLayoutEffect, useState } from 'react';

import { findControlRise, findNoticeLift, liftedNoticeStyle } from './noticeLift';
import { DIALOG_CONTENT_SELECTOR } from './useModalDialogOpen';

const DIALOG_FOOT_SELECTOR = '[data-slot="dialog-footer"]';
// Controls only: a focused dialog, tab panel or scroll region is large enough to hide the card for good.
const CONTROL_SELECTOR =
    'input, textarea, select, button, a[href], summary, [contenteditable="true"], ' +
    '[role="slider"], [role="spinbutton"], [role="option"]';

/** The card's lift over a dialog. A crowded card has no room beside the focused control, and is not drawn. */
type NoticeLift = number | 'crowded' | undefined;

function measureAgainst(card: HTMLElement, element: Element): Parameters<typeof findNoticeLift>[0] {
    const { left, right, height } = card.getBoundingClientRect();
    return {
        // A clamped card is measured by all it holds, so that lifting it does not change the answer.
        card: { left, right, height: Math.max(height, card.scrollHeight) },
        foot: element.getBoundingClientRect(),
        viewportHeight: window.innerHeight,
    };
}

/** The lift that clears the dialog's foot, or nothing for a dialog without one. */
function findFootLift(card: HTMLElement, foot: Element | null): number | undefined {
    if (!foot) {
        return undefined;
    }
    return findNoticeLift(measureAgainst(card, foot));
}

/** Where each box was last scrolled to from here, which tells that scroll from the musician's own. */
const placedScrolls = new WeakMap<Element, number>();

/** Scrolls the focused control out from under the card. False when the card has to give way instead. */
function clearFocusedControl(card: HTMLElement, dialog: Element, lift: number | undefined, held: boolean): boolean {
    const control = document.activeElement;
    if (!(control instanceof HTMLElement) || !dialog.contains(control) || !control.matches(CONTROL_SELECTOR)) {
        return true;
    }
    const rise = (): number => findControlRise(measureAgainst(card, control), lift);
    const first = held ? null : control.parentElement;
    for (let box = first; rise() > 0 && box && dialog.contains(box); box = box.parentElement) {
        if (/auto|scroll/.test(getComputedStyle(box).overflowY)) {
            // No further than the top of the box, so that the scroll itself never hides the control.
            box.scrollTop += Math.min(rise(), control.getBoundingClientRect().top - box.getBoundingClientRect().top);
            placedScrolls.set(box, box.scrollTop);
        }
    }
    return rise() === 0;
}

/** Reports the lift as the card, the window or the top dialog change. Returns what ends the watch. */
function watchDialogFoot(card: HTMLElement, onLift: (lift: NoticeLift) => void): () => void {
    const sized = new Set<Element>();
    // A scroll that follows the musician's input is theirs, and scrolling the control back would undo it, so the
    // card gives way instead until the focus moves.
    let acted = false;
    let held = false;
    // A focus that arrives while the pointer is down is held too: a scroll would move what is being pressed.
    let pointerDown = false;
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
        const lift = findFootLift(card, foot);
        onLift(clearFocusedControl(card, dialog, lift, held) ? lift : 'crowded');
    };
    // A Tab press is followed by the focus moving, which takes the hand off again.
    const follow = (event: Event): void => {
        pointerDown ||= event.type === 'pointerdown';
        acted = event.type !== 'focusin';
        if (!acted) {
            held = pointerDown;
            measure();
        }
    };
    const release = (): void => {
        pointerDown = false;
    };
    const scrolled = (event: Event): void => {
        const box = event.target;
        const control = document.activeElement;
        // Only a scroll that moves the focused control counts, and not one made from here.
        if (acted && box instanceof Element && box !== control && box.contains(control)) {
            held ||= placedScrolls.get(box) !== box.scrollTop;
        }
        measure();
    };
    const sizes = new ResizeObserver(measure);
    const contents = new MutationObserver(measure);

    contents.observe(document.body, { childList: true });
    window.addEventListener('resize', measure);
    // Captured, because a scroll does not bubble and a foot can sit in a part of the dialog that scrolls.
    document.addEventListener('scroll', scrolled, true);
    document.addEventListener('focusin', follow);
    document.addEventListener('wheel', follow, true);
    // A press on a scrollbar and the scrolling keys move the content as a wheel does.
    document.addEventListener('pointerdown', follow, true);
    document.addEventListener('keydown', follow, true);
    // A tap moves the focus after its pointerup, so the press ends with the mouse release, or with the click where
    // that is not sent. A scrollbar may report neither, so a key ends the press too.
    document.addEventListener('mouseup', release, true);
    document.addEventListener('click', release, true);
    document.addEventListener('pointercancel', release, true);
    document.addEventListener('keydown', release, true);
    window.addEventListener('blur', release);
    measure();

    return () => {
        sizes.disconnect();
        contents.disconnect();
        window.removeEventListener('resize', measure);
        document.removeEventListener('scroll', scrolled, true);
        document.removeEventListener('focusin', follow);
        document.removeEventListener('wheel', follow, true);
        document.removeEventListener('pointerdown', follow, true);
        document.removeEventListener('keydown', follow, true);
        document.removeEventListener('mouseup', release, true);
        document.removeEventListener('click', release, true);
        document.removeEventListener('pointercancel', release, true);
        document.removeEventListener('keydown', release, true);
        window.removeEventListener('blur', release);
    };
}

type NoticeLiftOptions = {
    cardRef: RefObject<HTMLElement | null>;
    dialogOpen: boolean;
};

/** Where the notice card has to stand so as not to cover the foot of an open dialog. */
export function useNoticeLift({ cardRef, dialogOpen }: NoticeLiftOptions): CSSProperties | undefined {
    const [lift, setLift] = useState<NoticeLift>();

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
    // Not hidden, so that it stays a Tab stop and the focus arriving brings it back.
    if (lift === 'crowded') {
        return { opacity: 0, pointerEvents: 'none' };
    }
    return liftedNoticeStyle(lift);
}
