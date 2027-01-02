import { type CSSProperties, type RefObject, useLayoutEffect, useState } from 'react';

import {
    findNoticePlacement,
    isSameNoticePlacement,
    type NoticePlacement,
    noticePlacementStyle,
} from './noticeLift';
import { DIALOG_CONTENT_SELECTOR } from './useModalDialogOpen';

const NOTICE_CLEARANCE_ATTR = 'data-notice-top-clearance';
const NOTICE_CLEARANCE_VAR = '--notice-top-clearance';

function measureCardHeight(card: HTMLElement): number {
    const { height } = card.getBoundingClientRect();
    const borderY = Math.max(0, card.offsetHeight - card.clientHeight);
    return Math.max(height, card.scrollHeight + borderY);
}

function clearDialogInset(dialog: HTMLElement | null): void {
    if (!dialog) {
        return;
    }
    if (dialog.hasAttribute(NOTICE_CLEARANCE_ATTR)) {
        dialog.removeAttribute(NOTICE_CLEARANCE_ATTR);
    }
    if (dialog.style.getPropertyValue(NOTICE_CLEARANCE_VAR)) {
        dialog.style.removeProperty(NOTICE_CLEARANCE_VAR);
    }
}

function applyDialogInset(dialog: HTMLElement, clearance: number): void {
    const value = `${clearance}px`;
    if (dialog.getAttribute(NOTICE_CLEARANCE_ATTR) !== '') {
        dialog.setAttribute(NOTICE_CLEARANCE_ATTR, '');
    }
    if (dialog.style.getPropertyValue(NOTICE_CLEARANCE_VAR) !== value) {
        dialog.style.setProperty(NOTICE_CLEARANCE_VAR, value);
    }
}

function observeNewElements(sizes: ResizeObserver, sized: Set<Element>, elements: Element[]): void {
    for (const element of elements) {
        if (!sized.has(element)) {
            sized.add(element);
            sizes.observe(element);
        }
    }
}

/** Watches the card, the window, and the active modal dialog to keep notices clear of dialog controls. */
function watchDialog(card: HTMLElement, onPlacement: (placement: NoticePlacement | undefined) => void): () => void {
    const sized = new Set<Element>();
    let activeDialog: HTMLElement | null = null;
    let clearedDialog: HTMLElement | null = null;
    let currentlyDockedTop = false;
    let lastPlacement: NoticePlacement | undefined;

    const report = (next: NoticePlacement | undefined): void => {
        if (!isSameNoticePlacement(lastPlacement, next)) {
            lastPlacement = next;
            onPlacement(next);
        }
    };

    const measure = (): void => {
        const dialog = Array.from(document.querySelectorAll<HTMLElement>(DIALOG_CONTENT_SELECTOR)).at(-1);
        if (!dialog) {
            clearDialogInset(clearedDialog);
            activeDialog = null;
            clearedDialog = null;
            currentlyDockedTop = false;
            report(undefined);
            return;
        }
        if (dialog !== activeDialog) {
            currentlyDockedTop = false;
            activeDialog = dialog;
        }
        observeNewElements(sizes, sized, [card, dialog]);
        const next = findNoticePlacement({
            cardHeight: measureCardHeight(card),
            dialog: dialog.getBoundingClientRect(),
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            currentlyDockedTop,
        });
        if (next.kind === 'top-dock') {
            if (clearedDialog && clearedDialog !== dialog) {
                clearDialogInset(clearedDialog);
            }
            currentlyDockedTop = true;
            applyDialogInset(dialog, next.topClearance);
            clearedDialog = dialog;
        } else {
            currentlyDockedTop = false;
            clearDialogInset(clearedDialog);
            clearedDialog = null;
        }
        report(next);
    };

    const sizes = new ResizeObserver(measure);
    const contents = new MutationObserver(measure);
    contents.observe(document.body, { childList: true });
    contents.observe(card, { childList: true, subtree: true, characterData: true });
    window.addEventListener('resize', measure);
    measure();

    return () => {
        sizes.disconnect();
        contents.disconnect();
        window.removeEventListener('resize', measure);
        clearDialogInset(clearedDialog);
    };
}

type NoticeLiftOptions = {
    cardRef: RefObject<HTMLElement | null>;
    dialogOpen: boolean;
};

/** Computes placement styles for the notice card while a modal dialog is open. */
export function useNoticeLift({ cardRef, dialogOpen }: NoticeLiftOptions): CSSProperties | undefined {
    const [placement, setPlacement] = useState<NoticePlacement | undefined>();
    if (!dialogOpen && placement !== undefined) {
        setPlacement(undefined);
    }

    useLayoutEffect(() => {
        const card = cardRef.current;
        if (!dialogOpen || !card) {
            return undefined;
        }
        return watchDialog(card, setPlacement);
    }, [dialogOpen, cardRef]);

    if (!dialogOpen || placement === undefined) {
        return undefined;
    }
    return noticePlacementStyle(placement);
}
