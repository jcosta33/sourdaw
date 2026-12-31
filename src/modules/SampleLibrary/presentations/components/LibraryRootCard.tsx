/**
 * LibraryRootCard — a connected folder root as one browser row: its name, its file count and a chevron, with a
 * second line only while something is wrong or running. An options menu with Rescan, Restore access while access
 * lapsed, and Disconnect takes the chevron's place on hover, focus within, while open, and always on touch.
 */
import { type ReactElement } from 'react';

import { ChevronRight, Ellipsis, Folder } from 'lucide-react';

import { DawBrowserRow } from '#/components/daw/DawBrowserRow';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { type LibraryRoot } from '../../models/LibraryTypes';

type LibraryRootCardProps = {
    root: LibraryRoot;
    isActive: boolean;
    onSelect: () => void;
    onRescan: () => void;
    onRemove: () => void;
    onRequestPermission?: () => void;
};

type RootLine = { count: string; status?: never } | { count?: never; status: string };

/** `spokenState` is what the accessible name adds. */
type RootSummary = RootLine & { spokenState: string; isOffline: boolean };

function summarizeRoot(root: LibraryRoot): RootSummary {
    const count = root.fileCount.toLocaleString();
    if (root.status === 'ready') {
        return { spokenState: `${count} files`, count, isOffline: false };
    }
    if (root.status === 'scanning') {
        return { spokenState: 'Scanning...', status: 'Scanning...', isOffline: false };
    }
    if (root.status === 'permission_required') {
        return { spokenState: 'Access needed', status: 'Access needed', isOffline: false };
    }
    const offline = `Offline, ${count} files known`;
    return { spokenState: offline, status: offline, isOffline: true };
}

type RootOptionsMenuProps = {
    rootName: string;
    onRescan: () => void;
    onRestoreAccess: (() => void) | undefined;
    onDisconnect: () => void;
};

const RootOptionsMenu = ({ rootName, onRescan, onRestoreAccess, onDisconnect }: RootOptionsMenuProps): ReactElement => (
    <DropdownMenu>
        <DropdownMenuTrigger asChild>
            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label={`Options for ${rootName}`}
                className={`size-6 rounded flex items-center justify-center text-muted-foreground hover:bg-white/10 hover:text-foreground ${FOCUS_ROW_CLASS_NAME}`}
            >
                <Ellipsis className="size-3.5" aria-hidden="true" />
            </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => onRescan()}>Rescan</DropdownMenuItem>
            {onRestoreAccess ? <DropdownMenuItem onSelect={onRestoreAccess}>Restore access</DropdownMenuItem> : null}
            <DropdownMenuItem onSelect={onDisconnect}>Disconnect…</DropdownMenuItem>
        </DropdownMenuContent>
    </DropdownMenu>
);

export const LibraryRootCard = ({
    root,
    isActive,
    onSelect,
    onRescan,
    onRemove,
    onRequestPermission,
}: LibraryRootCardProps): ReactElement => {
    const summary = summarizeRoot(root);
    const restoreAccess = root.status === 'permission_required' ? onRequestPermission : undefined;

    // Disconnecting deletes the folder's favorites, tags and analysis; the files on disk stay.
    const handleDisconnect = (): void => {
        void (async () => {
            const confirmed = await confirmUser({
                title: `Disconnect "${root.name}"?`,
                message:
                    "Its favorites, tags and analysis are deleted, and reconnecting doesn't bring them back. The files stay on your disk.",
                confirmLabel: 'Disconnect',
                cancelLabel: 'Cancel',
                variant: 'danger',
            });
            if (confirmed) {
                onRemove();
            }
        })();
    };

    return (
        <DawBrowserRow
            icon={Folder}
            glyphTone="folder"
            label={root.name}
            accessibleName={`Library folder ${root.name}, ${summary.spokenState}`}
            count={summary.count}
            status={summary.status}
            isDimmed={summary.isOffline}
            isPressed={isActive}
            endMark={ChevronRight}
            endMarkControl={
                <RootOptionsMenu
                    rootName={root.name}
                    onRescan={onRescan}
                    onRestoreAccess={restoreAccess}
                    onDisconnect={handleDisconnect}
                />
            }
            onClick={onSelect}
        />
    );
};
