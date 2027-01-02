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

type ProjectLoadFailureActionsProps = {
    showReconnectFolder: boolean;
    showOpenBrowserCopy: boolean;
    canRecover: boolean;
    reconnectingFolder: boolean;
    openingBrowserCopy: boolean;
    recoveringBackup: boolean;
    recoveryError: string | null;
    onReconnectFolder?: () => void;
    onOpenBrowserCopy?: () => void;
    onRecoverFromBackup?: () => void;
    onReload: () => void;
    reloadRef: RefObject<HTMLButtonElement | null>;
};

const ProjectLoadFailureActions = ({
    showReconnectFolder,
    showOpenBrowserCopy,
    canRecover,
    reconnectingFolder,
    openingBrowserCopy,
    recoveringBackup,
    recoveryError,
    onReconnectFolder,
    onOpenBrowserCopy,
    onRecoverFromBackup,
    onReload,
    reloadRef,
}: ProjectLoadFailureActionsProps): ReactElement => {
    const busy = recoveringBackup || reconnectingFolder || openingBrowserCopy;
    const hasPrimaryRecoveryAction = showReconnectFolder || showOpenBrowserCopy || canRecover;

    return (
        <>
            {showReconnectFolder && onReconnectFolder ? (
                <Button
                    variant="primary"
                    size="lg"
                    type="button"
                    aria-disabled={busy}
                    aria-busy={reconnectingFolder}
                    onClick={() => {
                        if (!busy) {
                            onReconnectFolder();
                        }
                    }}
                >
                    Reconnect folder
                </Button>
            ) : null}
            {showOpenBrowserCopy && onOpenBrowserCopy ? (
                <Button
                    variant={showReconnectFolder ? 'default' : 'primary'}
                    size="lg"
                    type="button"
                    aria-disabled={busy}
                    aria-busy={openingBrowserCopy}
                    onClick={() => {
                        if (!busy) {
                            onOpenBrowserCopy();
                        }
                    }}
                >
                    Open browser copy
                </Button>
            ) : null}
            {canRecover && onRecoverFromBackup ? (
                <Button
                    variant={showReconnectFolder || showOpenBrowserCopy ? 'default' : 'primary'}
                    size="lg"
                    type="button"
                    aria-disabled={busy}
                    aria-busy={recoveringBackup}
                    onClick={() => {
                        if (!busy) {
                            onRecoverFromBackup();
                        }
                    }}
                >
                    Open Newest Backup as Copy
                </Button>
            ) : null}
            <Button
                variant={hasPrimaryRecoveryAction ? 'default' : 'primary'}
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
};

/**
 * Shown when a project open destroyed the previous session and could not put a
 * project in its place.
 *
 * Blocking and non-dismissing on purpose. The alternative — flags plus a toast —
 * puts the user in the full editor over an empty `Untitled Project` with an
 * 8-second notification, after which nothing on screen says anything went wrong
 * and every edit they make lands in a document that is not theirs. Reloading is
 * the real recovery: nothing was compacted, so the project is still in
 * IndexedDB and the boot restore reopens it.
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
    const reloadRef = useRef<HTMLButtonElement>(null);
    useModalSurface(true);

    // `aria-modal="true"` tells assistive tech to ignore everything outside this
    // node. Without moving focus in, a screen-reader user is left parked in the
    // content that instruction just suppressed, with no route to the only
    // action on screen. `ConfirmDialog` sets the same precedent with `autoFocus`.
    useEffect(() => {
        reloadRef.current?.focus();
    }, []);

    const showReconnectFolder = canReconnectFolder && onReconnectFolder !== undefined;
    const showOpenBrowserCopy = canOpenBrowserCopy && onOpenBrowserCopy !== undefined;
    const canRecover = recoveryBackup !== null && onRecoverFromBackup !== undefined;
    const note = resolveFailureNote({
        showReconnectFolder,
        showOpenBrowserCopy,
        canRecover,
        recoveryBackup,
    });

    return (
        <Stack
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
                        showReconnectFolder={showReconnectFolder}
                        showOpenBrowserCopy={showOpenBrowserCopy}
                        canRecover={canRecover}
                        reconnectingFolder={reconnectingFolder}
                        openingBrowserCopy={openingBrowserCopy}
                        recoveringBackup={recoveringBackup}
                        recoveryError={recoveryError}
                        onReconnectFolder={onReconnectFolder}
                        onOpenBrowserCopy={onOpenBrowserCopy}
                        onRecoverFromBackup={onRecoverFromBackup}
                        onReload={onReload}
                        reloadRef={reloadRef}
                    />
                }
            />
        </Stack>
    );
};
