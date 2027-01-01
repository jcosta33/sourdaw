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
};

function formatRecoveryNote(backup: RecoveryBackupSummary): string {
    const timestamp = formatBackupTimestamp(backup.createdAt);
    const size = formatBackupSize(backup.byteLength);
    const location = formatBackupStorageLocation(backup.storageLocation);
    return `Your saved projects were not modified. A verified backup from ${timestamp} (${size}, ${location}) is available.`;
}

function resolveFailureNote(canRecover: boolean, recoveryBackup: RecoveryBackupSummary | null): string {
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
    canRecover: boolean;
    recoveringBackup: boolean;
    recoveryError: string | null;
    onRecoverFromBackup?: () => void;
    onReload: () => void;
    reloadRef: RefObject<HTMLButtonElement | null>;
};

const ProjectLoadFailureActions = ({
    canRecover,
    recoveringBackup,
    recoveryError,
    onRecoverFromBackup,
    onReload,
    reloadRef,
}: ProjectLoadFailureActionsProps): ReactElement => (
    <>
        {canRecover && onRecoverFromBackup ? (
            <Button
                variant="primary"
                size="lg"
                type="button"
                aria-disabled={recoveringBackup}
                aria-busy={recoveringBackup}
                onClick={() => {
                    if (!recoveringBackup) {
                        onRecoverFromBackup();
                    }
                }}
            >
                Open Newest Backup as Copy
            </Button>
        ) : null}
        <Button
            variant={canRecover ? 'default' : 'primary'}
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

    const canRecover = recoveryBackup !== null && onRecoverFromBackup !== undefined;
    const note = resolveFailureNote(canRecover, recoveryBackup);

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
                        canRecover={canRecover}
                        recoveringBackup={recoveringBackup}
                        recoveryError={recoveryError}
                        onRecoverFromBackup={onRecoverFromBackup}
                        onReload={onReload}
                        reloadRef={reloadRef}
                    />
                }
            />
        </Stack>
    );
};
