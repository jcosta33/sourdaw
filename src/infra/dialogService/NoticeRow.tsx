import { type ReactElement, type ReactNode, useLayoutEffect, useRef } from 'react';

import { Check, CircleX, Info, type LucideIcon, TriangleAlert, X } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { type NotificationAction } from '#/utils/Notification/notificationEventBus';
import { cn } from '#/utils/Styles/cn';

import { type AppNotification, isActionOffered, runNotificationAction } from './notificationStore';

type NoticeRowProps = {
    notice: AppNotification;
    dismissLabel: string;
    onDismiss: () => void;
    /** Lets a list find this row's dismiss button to hand it the focus. */
    dismissMarker?: string;
    /** The message and the lines that belong to it. */
    children: ReactNode;
    /** A line under the action and its result. */
    footer?: ReactNode;
};

const LEVEL_ICON: Record<AppNotification['level'], { Icon: LucideIcon; className: string }> = {
    error: { Icon: CircleX, className: 'text-state-danger' },
    warning: { Icon: TriangleAlert, className: 'text-state-warning' },
    success: { Icon: Check, className: 'text-state-success' },
    info: { Icon: Info, className: 'text-text-tertiary' },
};

type IndexedNoticeAction = {
    action: NotificationAction;
    actionIndex: number;
    variant: 'default' | 'ghost';
    key: string;
};

function collectNoticeActions(notice: AppNotification): IndexedNoticeAction[] {
    const actions: IndexedNoticeAction[] = [];
    if (notice.action) {
        actions.push({ action: notice.action, actionIndex: 0, variant: 'default', key: 'primary' });
    }
    const secondary = notice.secondaryActions ?? [];
    for (let offset = 0; offset < secondary.length; offset += 1) {
        const action = secondary[offset];
        if (action) {
            actions.push({
                action,
                actionIndex: offset + 1,
                variant: 'ghost',
                key: `secondary-${offset}-${action.label}`,
            });
        }
    }
    return actions;
}

const NoticeActionKey = ({
    notice,
    onFocusChange,
}: {
    notice: AppNotification;
    onFocusChange: (focused: boolean) => void;
}): ReactElement | null => {
    const actions = collectNoticeActions(notice);
    if (actions.length === 0) {
        return null;
    }
    const running = notice.actionStatus === 'running';

    return (
        <div
            className="mt-[9px] flex flex-wrap gap-1.5"
            onFocus={() => onFocusChange(true)}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) {
                    onFocusChange(false);
                }
            }}
        >
            {/* Not `disabled` while it runs: that would take the focus off the key. */}
            {actions.map(({ action, actionIndex, variant, key }) => {
                const isRunningThis = running && notice.runningActionIndex === actionIndex;
                return (
                    <Button
                        key={key}
                        variant={variant}
                        size="bar"
                        lamp={false}
                        aria-disabled={running || undefined}
                        onClick={() => {
                            void runNotificationAction(notice.id, actionIndex);
                        }}
                    >
                        {isRunningThis ? `${action.label}…` : action.label}
                    </Button>
                );
            })}
        </div>
    );
};

/** One notice, in the toast and in the list: its level mark, its words, its action and its dismiss button. */
export const NoticeRow = ({
    notice,
    dismissLabel,
    onDismiss,
    dismissMarker,
    children,
    footer,
}: NoticeRowProps): ReactElement => {
    const { Icon, className } = LEVEL_ICON[notice.level];
    const dismissRef = useRef<HTMLButtonElement>(null);
    const keyHoldsFocusRef = useRef(false);
    const keyOffered = isActionOffered(notice);

    // A key that goes away while it holds the focus raises no blur, so the focus is handed on here.
    useLayoutEffect(() => {
        if (!keyOffered && keyHoldsFocusRef.current) {
            keyHoldsFocusRef.current = false;
            dismissRef.current?.focus();
        }
    }, [keyOffered]);

    return (
        <div className="grid grid-cols-[16px_minmax(0,1fr)_auto] gap-x-[10px] py-[11px] pr-[9px] pl-4 text-xs leading-4">
            <Icon aria-hidden="true" className={cn('size-4', className)} />
            <div className="min-w-0">
                {children}
                {keyOffered ? (
                    <NoticeActionKey
                        notice={notice}
                        onFocusChange={(focused) => {
                            keyHoldsFocusRef.current = focused;
                        }}
                    />
                ) : null}
                {notice.actionFeedback ? (
                    <p className="mt-[7px] text-caption leading-[15px] text-text-tertiary" role="status">
                        {notice.actionFeedback}
                    </p>
                ) : null}
                {footer}
            </div>
            <Button
                ref={dismissRef}
                variant="ghost"
                size="icon-sm"
                className="-my-[5px] text-text-tertiary"
                aria-label={dismissLabel}
                data-notice-dismiss={dismissMarker}
                onClick={onDismiss}
            >
                <X className="size-3.5" aria-hidden="true" />
            </Button>
        </div>
    );
};
