import { type KeyboardEvent, type ReactElement, type RefObject, useRef, useState } from 'react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { useStore } from '#/infra/store/useStore';
import { recordingStartStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';

import { appUpdateStore, defaultAppUpdateState } from '../../stores/appUpdateStore';
import { dismissAppUpdateNotice } from '../../useCases/appUpdate/dismissAppUpdateNotice';
import { openAppUpdateReleasePage } from '../../useCases/appUpdate/openAppUpdateReleasePage';

import { StatusBarKey } from './StatusBarKey';

const buildSummaryItems = (lines: readonly string[]): readonly { readonly id: string; readonly line: string }[] => {
    const counts = new Map<string, number>();
    return lines.map((line) => {
        const count = counts.get(line) ?? 0;
        counts.set(line, count + 1);
        return {
            id: count === 0 ? line : `${line}#${String(count)}`,
            line,
        };
    });
};

const withdrawStatusBarFocus = (event: FocusEvent): void => {
    const statusBar = event.currentTarget;
    if (!(statusBar instanceof HTMLElement) || document.activeElement === statusBar) {
        return;
    }
    statusBar.removeAttribute('tabindex');
    statusBar.removeEventListener('blur', withdrawStatusBarFocus);
};

const focusStatusBar = (statusBar: HTMLElement): void => {
    statusBar.tabIndex = -1;
    statusBar.addEventListener('blur', withdrawStatusBarFocus);
    statusBar.focus();
};

const handleCardKeyDown = (event: KeyboardEvent<HTMLDivElement>, usedByPointerRef: RefObject<boolean>): void => {
    if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) {
        return;
    }
    usedByPointerRef.current = false;
    if (event.shiftKey && event.target === event.currentTarget) {
        event.preventDefault();
        Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button, a[href]')).at(-1)?.focus();
    }
};

const AppUpdatePopoverBody = ({
    update,
    onDismiss,
}: {
    readonly update: SourdawAppUpdateNotice;
    readonly onDismiss: () => void;
}): ReactElement => {
    const summaryItems = buildSummaryItems(update.summaryLines);

    return (
        <Stack gap={2.5}>
            <Stack gap={0.5}>
                <div className="font-medium text-text-primary">Sourdaw v{update.latestVersion} available</div>
                <div className="text-[11px] text-muted-foreground">Current: v{update.currentVersion}</div>
            </Stack>

            {summaryItems.length > 0 ? (
                <ul className="list-disc space-y-1 pl-4 text-[11px] leading-4 text-text-secondary">
                    {summaryItems.map(({ id, line }) => (
                        <li key={id}>{line}</li>
                    ))}
                </ul>
            ) : null}

            {update.projectFormatNotice !== undefined ? (
                <div
                    role="note"
                    className="rounded-sm border border-[var(--color-state-warning)]/30 bg-surface-overlay px-2 py-1.5 text-[11px] leading-4 text-[var(--color-state-warning)]"
                >
                    <span className="font-medium">Project format change:</span> {update.projectFormatNotice}
                </div>
            ) : null}

            <Row justify="end" gap={2}>
                <Button variant="ghost" size="sm" onClick={onDismiss}>
                    Dismiss
                </Button>
                <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                        void openAppUpdateReleasePage(update.releaseUrl);
                    }}
                >
                    View release
                </Button>
            </Row>
        </Stack>
    );
};

const AppUpdatePopover = ({ update }: { readonly update: SourdawAppUpdateNotice }): ReactElement => {
    const [open, setOpen] = useState(false);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const cardRef = useRef<HTMLDivElement>(null);
    const usedByPointerRef = useRef(false);
    const closeToStatusBarRef = useRef(false);

    const changeOpen = (next: boolean): void => {
        if (next) {
            closeToStatusBarRef.current = false;
        }
        setOpen(next);
    };

    return (
        <Popover open={open} onOpenChange={changeOpen}>
            <PopoverTrigger asChild>
                <StatusBarKey
                    ref={triggerRef}
                    className="gap-1.5 text-text-secondary aria-expanded:text-text-primary"
                    aria-label={`Update v${update.latestVersion} available`}
                    data-testid="status-app-update"
                    onClick={(event) => {
                        usedByPointerRef.current = event.detail > 0;
                    }}
                >
                    <span
                        aria-hidden="true"
                        className="inline-block size-[5px] rounded-full bg-[var(--color-accent-cyan)]"
                    />
                    <span>Update v{update.latestVersion}</span>
                </StatusBarKey>
            </PopoverTrigger>
            <PopoverContent
                ref={cardRef}
                tabIndex={-1}
                side="top"
                align="end"
                aria-label="Update available"
                className="w-80 p-3 text-xs"
                onPointerDownCapture={() => {
                    usedByPointerRef.current = true;
                }}
                onKeyDownCapture={(event) => handleCardKeyDown(event, usedByPointerRef)}
                onOpenAutoFocus={(event) => {
                    if (usedByPointerRef.current) {
                        event.preventDefault();
                        cardRef.current?.focus();
                    }
                }}
                onEscapeKeyDown={() => {
                    closeToStatusBarRef.current = usedByPointerRef.current;
                }}
                onCloseAutoFocus={(event) => {
                    const statusBar = triggerRef.current?.closest('footer');
                    if (closeToStatusBarRef.current && statusBar) {
                        event.preventDefault();
                        focusStatusBar(statusBar);
                    }
                }}
            >
                <AppUpdatePopoverBody
                    update={update}
                    onDismiss={() => {
                        dismissAppUpdateNotice();
                        setOpen(false);
                    }}
                />
            </PopoverContent>
        </Popover>
    );
};

export const AppUpdateBadge = (): ReactElement | null => {
    const { update, dismissedVersion } = useStore(appUpdateStore, defaultAppUpdateState);
    const transport = useStore(transportStore, defaultTransportState);
    const recordingStarting = useStore(recordingStartStore, false);

    if (
        update === null ||
        dismissedVersion === update.latestVersion ||
        transport.isPlaying ||
        transport.isRecording ||
        recordingStarting
    ) {
        return null;
    }

    return <AppUpdatePopover update={update} />;
};
