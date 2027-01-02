import {
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactElement,
    type ReactNode,
    type RefObject,
    useEffect,
    useRef,
} from 'react';

import { DawFailureScreen } from '#/components/daw/DawFailureScreen';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useModalSurface } from '#/components/ui/useModalSurface';
import { formatBackupSize, formatBackupStorageLocation, formatBackupTimestamp } from '#/utils/formatBackupDetails';

type RecoveryBackupSummary = {
    createdAt: number;
    byteLength: number;
    storageLocation: 'browser' | 'folder';
};

type ProjectLoadFailureOverlayProps = {
    message: string;
    projectName: string;
    onReload: () => void;
    titleStrip?: ReactNode;
    recoveryBackup?: RecoveryBackupSummary | null;
    recoveringBackup?: boolean;
    recoveryError?: string | null;
    onRecoverFromBackup?: () => void;
    canReconnectFolder?: boolean;
    canOpenBrowserCopy?: boolean;
    reconnectingFolder?: boolean;
    openingBrowserCopy?: boolean;
    onReconnectFolder?: () => void;
    onOpenBrowserCopy?: () => void;
};

type RecoveryActionDescriptor = {
    label: string;
    active: boolean;
    onAction: () => void;
};

function formatRecoveryNote(backup: RecoveryBackupSummary): string {
    const timestamp = formatBackupTimestamp(backup.createdAt);
    const size = formatBackupSize(backup.byteLength);
    const location = formatBackupStorageLocation(backup.storageLocation);
    return `Your saved projects were not modified. A verified backup from ${timestamp} (${size}, ${location}) is available.`;
}

function resolveFailureNote({
    showReconnectFolder,
    showOpenBrowserCopy,
    canRecover,
    recoveryBackup,
}: {
    showReconnectFolder: boolean;
    showOpenBrowserCopy: boolean;
    canRecover: boolean;
    recoveryBackup: RecoveryBackupSummary | null;
}): string {
    if (showReconnectFolder && showOpenBrowserCopy) {
        return 'Your saved projects were not modified. Reconnect the folder to reopen it, or open the copy kept in this browser.';
    }
    if (showReconnectFolder) {
        return 'Your saved projects were not modified. Reconnect the folder to reopen this project.';
    }
    if (showOpenBrowserCopy) {
        return 'Your saved projects were not modified. You can open the copy kept in this browser while the folder is unavailable.';
    }
    if (canRecover && recoveryBackup !== null) {
        return formatRecoveryNote(recoveryBackup);
    }
    return 'Your saved projects were not modified. Reload to get back to them.';
}

// Tab goes round the keys on this surface, which are Reload, any recovery action, and window buttons.
// Escape is deliberately not wired: the surface has nothing to return to.
function keepFocusInside(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key !== 'Tab') {
        return;
    }
    event.preventDefault();
    const keys = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    if (keys.length === 0) {
        return;
    }
    const current = keys.findIndex((key) => key === document.activeElement);
    const step = event.shiftKey ? -1 : 1;
    keys.at(current === -1 ? 0 : (current + step) % keys.length)?.focus();
}

function buildRecoveryActions(input: {
    showReconnectFolder: boolean;
    showOpenBrowserCopy: boolean;
    canRecover: boolean;
    reconnectingFolder: boolean;
    openingBrowserCopy: boolean;
    recoveringBackup: boolean;
    onReconnectFolder?: () => void;
    onOpenBrowserCopy?: () => void;
    onRecoverFromBackup?: () => void;
}): RecoveryActionDescriptor[] {
    const actions: RecoveryActionDescriptor[] = [];
    if (input.showReconnectFolder && input.onReconnectFolder) {
        actions.push({
            label: 'Reconnect folder',
            active: input.reconnectingFolder,
            onAction: input.onReconnectFolder,
        });
    }
    if (input.showOpenBrowserCopy && input.onOpenBrowserCopy) {
        actions.push({
            label: 'Open browser copy',
            active: input.openingBrowserCopy,
            onAction: input.onOpenBrowserCopy,
        });
    }
    if (input.canRecover && input.onRecoverFromBackup) {
        actions.push({
            label: 'Open Newest Backup as Copy',
            active: input.recoveringBackup,
            onAction: input.onRecoverFromBackup,
        });
    }
    return actions;
}

type RecoveryActionButtonProps = {
    label: string;
    variant: 'primary' | 'default';
    busy: boolean;
    active: boolean;
    onAction: () => void;
};

const RecoveryActionButton = ({ label, variant, busy, active, onAction }: RecoveryActionButtonProps): ReactElement => (
    <Button
        variant={variant}
        size="lg"
        type="button"
        aria-disabled={busy}
        aria-busy={active}
        onClick={() => {
            if (!busy) {
                onAction();
            }
        }}
    >
        {label}
    </Button>
);

type ProjectLoadFailureActionsProps = {
    actions: readonly RecoveryActionDescriptor[];
    busy: boolean;
    recoveryError: string | null;
    onReload: () => void;
    reloadRef: RefObject<HTMLButtonElement | null>;
};

const ProjectLoadFailureActions = ({
    actions,
    busy,
    recoveryError,
    onReload,
    reloadRef,
}: ProjectLoadFailureActionsProps): ReactElement => (
    <>
        {actions.map((action, index) => (
            <RecoveryActionButton
                key={action.label}
                label={action.label}
                variant={index === 0 ? 'primary' : 'default'}
                busy={busy}
                active={action.active}
                onAction={action.onAction}
            />
        ))}
        <Button
            variant={actions.length > 0 ? 'default' : 'primary'}
            size="lg"
            ref={reloadRef}
            type="button"
            onClick={onReload}
        >
            Reload
        </Button>
        {recoveryError ? (
            <p role="alert" className="basis-full text-center text-caption text-state-danger">
                {recoveryError}
            </p>
        ) : null}
    </>
);

function useOverlayFocus(
    overlayRef: RefObject<HTMLDivElement | null>,
    reloadRef: RefObject<HTMLButtonElement | null>,
    actionShapeKey: string
): void {
    // `aria-modal="true"` tells assistive tech to ignore everything outside this
    // node. Move focus inside on mount, and recover it to Reload if the currently
    // focused recovery button unmounts when the failure reason changes.
    useEffect(() => {
        reloadRef.current?.focus();
    }, [reloadRef]);

    useEffect(() => {
        if (overlayRef.current && !overlayRef.current.contains(document.activeElement)) {
            reloadRef.current?.focus();
        }
    }, [overlayRef, reloadRef, actionShapeKey]);
}

function resolveOverlayActionVisibility({
    canReconnectFolder,
    canOpenBrowserCopy,
    recoveryBackup,
    onReconnectFolder,
    onOpenBrowserCopy,
    onRecoverFromBackup,
}: {
    canReconnectFolder: boolean;
    canOpenBrowserCopy: boolean;
    recoveryBackup: RecoveryBackupSummary | null;
    onReconnectFolder?: () => void;
    onOpenBrowserCopy?: () => void;
    onRecoverFromBackup?: () => void;
}) {
    const showReconnectFolder = canReconnectFolder && onReconnectFolder !== undefined;
    const showOpenBrowserCopy = canOpenBrowserCopy && onOpenBrowserCopy !== undefined;
    const canRecover = recoveryBackup !== null && onRecoverFromBackup !== undefined;
    const actionShapeKey = `${String(showReconnectFolder)}:${String(showOpenBrowserCopy)}:${String(canRecover)}`;
    return { showReconnectFolder, showOpenBrowserCopy, canRecover, actionShapeKey };
}

/**
 * Shown when a project open destroyed the previous session and could not put a
 * project in its place.
 */
export const ProjectLoadFailureOverlay = ({
    message,
    projectName,
    onReload,
    titleStrip,
    recoveryBackup = null,
    recoveringBackup = false,
    recoveryError = null,
    onRecoverFromBackup,
    canReconnectFolder = false,
    canOpenBrowserCopy = false,
    reconnectingFolder = false,
    openingBrowserCopy = false,
    onReconnectFolder,
    onOpenBrowserCopy,
}: ProjectLoadFailureOverlayProps): ReactElement => {
    const overlayRef = useRef<HTMLDivElement>(null);
    const reloadRef = useRef<HTMLButtonElement>(null);
    useModalSurface(true);

    const { showReconnectFolder, showOpenBrowserCopy, canRecover, actionShapeKey } = resolveOverlayActionVisibility({
        canReconnectFolder,
        canOpenBrowserCopy,
        recoveryBackup,
        onReconnectFolder,
        onOpenBrowserCopy,
        onRecoverFromBackup,
    });
    useOverlayFocus(overlayRef, reloadRef, actionShapeKey);

    const actions = buildRecoveryActions({
        showReconnectFolder,
        showOpenBrowserCopy,
        canRecover,
        reconnectingFolder,
        openingBrowserCopy,
        recoveringBackup,
        onReconnectFolder,
        onOpenBrowserCopy,
        onRecoverFromBackup,
    });
    const busy = recoveringBackup || reconnectingFolder || openingBrowserCopy;
    const note = resolveFailureNote({ showReconnectFolder, showOpenBrowserCopy, canRecover, recoveryBackup });

    return (
        <Stack
            ref={overlayRef}
            className="fixed inset-0 z-[10000]"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="project-load-failure-title"
            aria-describedby="project-load-failure-message"
            onKeyDown={keepFocusInside}
        >
            <DawFailureScreen
                title={`Could not open “${projectName}”`}
                titleId="project-load-failure-title"
                detail={message}
                detailId="project-load-failure-message"
                note={note}
                titleStrip={titleStrip}
                actions={
                    <ProjectLoadFailureActions
                        actions={actions}
                        busy={busy}
                        recoveryError={recoveryError}
                        onReload={onReload}
                        reloadRef={reloadRef}
                    />
                }
            />
        </Stack>
    );
};
