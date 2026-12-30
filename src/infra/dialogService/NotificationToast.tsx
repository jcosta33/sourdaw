import { type FocusEvent, type MouseEvent, type PointerEvent, type ReactElement, useRef, useState } from 'react';

import { cn } from '#/utils/Styles/cn';

import { DIALOG_SERVICE_LAYER } from './dialogServiceLayer';
import { NoticeRow } from './NoticeRow';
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
};

/** A pointer press on a button of the toast leaves the focus where the musician is working. */
const keepFocusOnPress = (event: MouseEvent<HTMLElement>): void => {
    if (event.target instanceof Element && event.target.closest('button')) {
        event.preventDefault();
    }
};

// An open dialog takes a press it can see outside itself as a wish to close.
const keepPressFromDialog = (event: PointerEvent<HTMLElement>): void => {
    event.stopPropagation();
};

const describeWaiting = (waitingCount: number): string =>
    waitingCount === 1 ? '1 more notice waiting' : `${waitingCount} more notices waiting`;

const NoticeToast = ({
    notice,
    waitingCount,
    closesToast,
    onDismiss,
    onFocusInsideChange,
}: NoticeToastProps): ReactElement => {
    const returnFocusRef = useRef<HTMLElement | null>(null);

    const enter = (event: FocusEvent<HTMLElement>): void => {
        const from = event.relatedTarget;
        if (from instanceof HTMLElement && !event.currentTarget.contains(from)) {
            returnFocusRef.current = from;
        }
        onFocusInsideChange(true);
    };
    const leave = (event: FocusEvent<HTMLElement>): void => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
            returnFocusRef.current = null;
            onFocusInsideChange(false);
        }
    };
    const dismiss = (): void => {
        // The toast goes with this notice, so the focus it holds has to be handed back first.
        if (closesToast) {
            returnFocusRef.current?.focus();
        }
        onDismiss();
    };

    return (
        <section
            aria-label="Notice"
            data-testid="notification-toast"
            data-notice-toast=""
            className={cn(
                'daw-floating-surface pointer-events-auto fixed right-3 bottom-[38px] max-h-[calc(100dvh-50px)] w-80 max-w-[calc(100vw-24px)] overflow-y-auto rounded-[6px]',
                'animate-in duration-120 fade-in-0 motion-reduce:animate-none',
                'min-[680px]:[body:has([data-bottom-right-window])_&]:right-[338px]',
                DIALOG_SERVICE_LAYER
            )}
            onMouseDown={keepFocusOnPress}
            onPointerDown={keepPressFromDialog}
            onFocus={enter}
            onBlur={leave}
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

// Both regions are always mounted and carry `aria-live`, which a modal dialog leaves readable outside itself.
// The inner element is keyed by notice, so that a repeated message is a new node and is spoken again.
const NotificationLiveRegions = ({ current }: { current: AppNotification | undefined }): ReactElement => (
    <>
        <div role="status" aria-live="polite" className="sr-only">
            {current && current.level !== 'error' ? <span key={current.id}>{current.message}</span> : null}
        </div>
        <div role="alert" aria-live="assertive" className="sr-only">
            {current?.level === 'error' ? <span key={current.id}>{current.message}</span> : null}
        </div>
    </>
);

export const NotificationToast = (): ReactElement => {
    const [focusInside, setFocusInside] = useState(false);
    const { items, current, hasNext, dismissCurrent } = useNotificationQueue({ expiryPaused: focusInside });
    // A toast removed while it holds the focus raises no blur, which would leave every later expiry paused.
    if (focusInside && !current) {
        setFocusInside(false);
    }

    return (
        <>
            <NotificationLiveRegions current={current} />
            {current ? (
                <NoticeToast
                    notice={current}
                    waitingCount={items.length - 1}
                    closesToast={!hasNext}
                    onDismiss={dismissCurrent}
                    onFocusInsideChange={setFocusInside}
                />
            ) : null}
        </>
    );
};
