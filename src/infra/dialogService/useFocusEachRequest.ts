import { type RefObject, useEffect, useRef } from 'react';

import { readNoticeCard } from '#/utils/UI/noticeCard';

import { DIALOG_CONTENT_SELECTOR } from './useModalDialogOpen';

type FocusEachRequest = {
    contentRef: RefObject<HTMLDivElement | null>;
    onOpenAutoFocus: (event: Event) => void;
};

/** The notice card stands outside every dialog, so the focus on it counts as the top dialog's. */
const holdsFocus = (content: HTMLElement | null): boolean => {
    if (content?.contains(document.activeElement)) {
        return true;
    }
    const isTop = Array.from(document.querySelectorAll(DIALOG_CONTENT_SELECTOR)).at(-1) === content;
    return isTop && readNoticeCard()?.contains(document.activeElement) === true;
};

/**
 * Focuses a dialog's default control for every request it shows. A request
 * replacing an open one keeps the dialog content mounted, so Radix's open
 * autofocus does not run again and the replacement is focused from the effect
 * instead, where the content's focus trap is already live and records the
 * control. Focusing from the open handler, not a remount, keeps that trap
 * recording the control and avoids the close-time focus return. A replacement
 * leaves focus alone when this dialog no longer holds it: another dialog
 * layered above owns it, and pulling it back would clobber that dialog's field.
 */
export const useFocusEachRequest = <Request extends object>(
    pending: Request | null,
    focus: (request: Request) => void
): FocusEachRequest => {
    const focusedRef = useRef<Request | null>(null);
    const contentRef = useRef<HTMLDivElement>(null);

    const focusRequest = (request: Request): void => {
        focusedRef.current = request;
        focus(request);
    };

    useEffect(() => {
        if (pending === null) {
            focusedRef.current = null;
            return;
        }
        if (focusedRef.current === null || focusedRef.current === pending) {
            return;
        }
        if (!holdsFocus(contentRef.current)) {
            focusedRef.current = pending;
            return;
        }
        focusRequest(pending);
    }, [pending]);

    const onOpenAutoFocus = (event: Event): void => {
        event.preventDefault();
        if (pending !== null) {
            focusRequest(pending);
        }
    };

    return { contentRef, onOpenAutoFocus };
};
