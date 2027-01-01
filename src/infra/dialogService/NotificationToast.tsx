import {
    type FocusEvent,
    type KeyboardEvent,
    type MouseEvent,
    type PointerEvent,
    type ReactElement,
    type RefObject,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { cn } from '#/utils/Styles/cn';
import { carryTab, publishNoticeCard } from '#/utils/UI/noticeCard';

import { DIALOG_SERVICE_LAYER, NOTICE_LAYER } from './dialogServiceLayer';
import { NoticeRow } from './NoticeRow';
import { swallowKeyRepeats } from './swallowKeyRepeats';
import { DIALOG_CONTENT_SELECTOR, useModalDialogOpen } from './useModalDialogOpen';
import { useNoticeLift } from './useNoticeLift';
import { useNotificationQueue } from './useNotificationQueue';

import type { AppNotification } from './notificationStore';

export { notifyUser } from '#/utils/Notification/notifyUser';

type NoticeToastProps = {
    notice: AppNotification;
    waitingCount: number;
    /** Whether dismissing this notice takes the toast away. */
    closesToast: boolean;
    onDismiss: () => void;
    onFocusInsideChange: (inside: boolean) => void;
    onPointerOverChange: (over: boolean) => void;
};

/** A pointer press anywhere in the toast leaves the focus where the musician is working. */
const keepFocusOnPress = (event: MouseEvent<HTMLElement>): void => {
    event.preventDefault();
};

// An open dialog takes a press it can see outside itself as a wish to close.
const keepPressFromDialog = (event: PointerEvent<HTMLElement>): void => {
    event.stopPropagation();
};

const describeWaiting = (waitingCount: number): string =>
    waitingCount === 1 ? '1 more notice waiting' : `${waitingCount} more notices waiting`;

const findTopDialog = (): HTMLElement | undefined =>
    Array.from(document.querySelectorAll<HTMLElement>(DIALOG_CONTENT_SELECTOR)).at(-1);

/** Puts the focus back where it came from, or on the dialog or the workspace when that cannot take it. */
const returnFocus = (target: HTMLElement | null): void => {
    target?.focus();
    if (!target || document.activeElement !== target) {
        (findTopDialog() ?? document.querySelector<HTMLElement>('[data-focus-landmark]'))?.focus();
    }
};

/** While a dialog is open, the card answers Escape and Tab itself. */
const handleCardKey = (event: KeyboardEvent<HTMLElement>, dismiss: () => void): void => {
    // Dismissing hands the focus back, where the rest of a held key would act on whatever takes it. Space
    // presses a button only as it comes up, so it leaves nothing to repeat.
    if (event.key === 'Enter') {
        swallowKeyRepeats(event.key);
    }

    const dialog = findTopDialog();
    if (!dialog) {
        return;
    }
    // The card stands outside the dialog, so nothing else keeps its keys from the app behind.
    event.stopPropagation();
    if (event.key === 'Escape') {
        event.preventDefault();
        swallowKeyRepeats(event.key);
        dismiss();
        return;
    }
    carryTab(event.nativeEvent, event.currentTarget, dialog);
};

/** Lets an open dialog reach the card for as long as the card is mounted. */
const usePublishNoticeCard = (cardRef: RefObject<HTMLElement | null>): void => {
    useLayoutEffect(() => {
        const card = cardRef.current;
        if (!card) {
            return undefined;
        }
        return publishNoticeCard(card);
    }, [cardRef]);
};

const NoticeToast = ({
    notice,
    waitingCount,
    closesToast,
    onDismiss,
    onFocusInsideChange,
    onPointerOverChange,
}: NoticeToastProps): ReactElement => {
    const toastRef = useRef<HTMLElement>(null);
    const returnFocusRef = useRef<HTMLElement | null>(null);
    const dialogOpen = useModalDialogOpen();
    const liftedStyle = useNoticeLift({ cardRef: toastRef, dialogOpen });
    usePublishNoticeCard(toastRef);

    const enter = (event: FocusEvent<HTMLElement>): void => {
        const from = event.relatedTarget;
        if (from instanceof HTMLElement && !event.currentTarget.contains(from)) {
            returnFocusRef.current = from;
        }
        onFocusInsideChange(true);
    };
    const leave = (event: FocusEvent<HTMLElement>): void => {
        const toast = event.currentTarget;
        // Switching windows blurs with nowhere to go, while the toast still holds the focus.
        if (!toast.contains(event.relatedTarget) && !toast.contains(document.activeElement)) {
            returnFocusRef.current = null;
            onFocusInsideChange(false);
        }
    };
    const dismiss = (): void => {
        // The toast goes with this notice, so the focus it holds has to be handed back first.
        if (closesToast && toastRef.current?.contains(document.activeElement)) {
            returnFocus(returnFocusRef.current);
        }
        onDismiss();
    };

    return (
        <section
            ref={toastRef}
            aria-label="Notice"
            data-testid="notification-toast"
            data-notice-toast=""
            // Keeps the card exposed to a screen reader while a dialog hides the rest behind it.
            data-radix-aria-hidden-exclude=""
            className={cn(
                'daw-floating-surface pointer-events-auto fixed right-3 bottom-[38px] max-h-[calc(100dvh-50px)] w-80 max-w-[calc(100vw-24px)] overflow-y-auto rounded-[6px]',
                'transition-opacity duration-120 motion-reduce:transition-none starting:opacity-0',
                // Under a dialog the shift would move the card onto its buttons, with nothing to measure it again.
                !dialogOpen && 'min-[680px]:[body:has([data-bottom-right-window])_&]:right-[338px]',
                dialogOpen ? NOTICE_LAYER : DIALOG_SERVICE_LAYER
            )}
            style={liftedStyle}
            onMouseDown={keepFocusOnPress}
            onPointerDown={keepPressFromDialog}
            onPointerEnter={() => onPointerOverChange(true)}
            onPointerLeave={() => onPointerOverChange(false)}
            onFocus={enter}
            onBlur={leave}
            onKeyDown={(event) => handleCardKey(event, dismiss)}
        >
            <NoticeRow
                notice={notice}
                dismissLabel="Dismiss notification"
                onDismiss={dismiss}
                footer={
                    waitingCount > 0 ? (
                        <p className="mt-2 text-caption leading-[15px] text-text-tertiary">
                            {describeWaiting(waitingCount)}
                        </p>
                    ) : null
                }
            >
                {/* The live regions speak the message. */}
                <p aria-hidden="true" className="break-words text-foreground">
                    {notice.message}
                </p>
            </NoticeRow>
        </section>
    );
};

// Keyed by the telling as well, so that a repeated message is a new node and is spoken again.
const announce = ({ id, told, message }: AppNotification): ReactElement => <span key={`${id}:${told}`}>{message}</span>;

// Both regions are always mounted and carry `aria-live`, which a modal dialog leaves readable outside itself.
// They hold every queued notice, so each is announced when it arrives, whether or not it is on screen.
const NotificationLiveRegions = ({ notices }: { notices: AppNotification[] }): ReactElement => (
    <>
        <div role="status" aria-live="polite" aria-atomic="false" className="sr-only">
            {notices.filter((notice) => notice.level !== 'error').map(announce)}
        </div>
        <div role="alert" aria-live="assertive" aria-atomic="false" className="sr-only">
            {notices.filter((notice) => notice.level === 'error').map(announce)}
        </div>
    </>
);

export const NotificationToast = (): ReactElement => {
    const [focusInside, setFocusInside] = useState(false);
    const [pointerOver, setPointerOver] = useState(false);
    const held = focusInside || pointerOver;
    const { items, current, waitingCount, hasNext, dismissCurrent } = useNotificationQueue({ held });
    // A toast removed while held raises no blur and no pointer leave, which would hold every later notice.
    if (held && !current) {
        setFocusInside(false);
        setPointerOver(false);
    }

    return (
        <>
            <NotificationLiveRegions notices={items} />
            {current ? (
                <NoticeToast
                    notice={current}
                    waitingCount={waitingCount}
                    closesToast={!hasNext}
                    onDismiss={dismissCurrent}
                    onFocusInsideChange={setFocusInside}
                    onPointerOverChange={setPointerOver}
                />
            ) : null}
        </>
    );
};
