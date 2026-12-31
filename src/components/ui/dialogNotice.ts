import { type KeyboardEvent, useSyncExternalStore } from 'react';

import { FocusScope } from 'radix-ui/internal';

import { carryTab, readNoticeCard, subscribeNoticeCard } from '#/utils/UI/noticeCard';

export function useNoticeCard(): HTMLElement | null {
    return useSyncExternalStore(subscribeNoticeCard, readNoticeCard);
}

/** Lets the focus reach the notice card while the dialog keeps everything else out of reach. */
export function DialogNoticeBranch(): null {
    FocusScope.useFocusScopeBranch(useNoticeCard());
    return null;
}

/** The notice comes after the dialog's last control in the Tab order. */
export function carryDialogTabToNotice(event: KeyboardEvent<HTMLElement>): void {
    const card = readNoticeCard();
    // A menu opened from the dialog sends its keys through here from outside it.
    if (card && event.target instanceof Node && event.currentTarget.contains(event.target)) {
        carryTab(event.nativeEvent, event.currentTarget, card);
    }
}

export function isNoticeEvent(event: Event): boolean {
    return event.target instanceof Node && readNoticeCard()?.contains(event.target) === true;
}
