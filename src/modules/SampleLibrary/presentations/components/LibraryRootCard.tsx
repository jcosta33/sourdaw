/**
 * LibraryRootCard — a connected folder root: its name and status on two lines, a chevron at rest and an
 * options menu with Rescan and Disconnect that shows on hover, focus within, while open, and always on
 * touch. A restore-access key sits on its own line when access lapsed.
 */
import { type ReactElement } from 'react';

import { ChevronRight, Ellipsis, Folder } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type LibraryRoot } from '../../models/LibraryTypes';

/** The folder icons' one neutral warm colour, as drawn: sand in the dark theme, umber in the light. */
export const LIBRARY_FOLDER_ICON_CLASS = 'text-[#cbb594] [:root.light_&]:text-[#5a4a36]';

type LibraryRootCardProps = {
    root: LibraryRoot;
    isActive: boolean;
    onSelect: () => void;
    onRescan: () => void;
    onRemove: () => void;
    onRequestPermission?: () => void;
};

type RootStatus = {
    statusText: string;
    isOffline: boolean;
};

function describeNameClass({ isActive, isOffline }: { isActive: boolean; isOffline: boolean }): string {
    if (isActive) {
        return 'text-choice';
    }
    if (isOffline) {
        return 'text-muted-foreground';
    }
    return 'text-foreground';
}

function describeRootStatus(root: LibraryRoot): RootStatus {
    if (root.status === 'ready') {
        return { statusText: `${root.fileCount.toLocaleString()} files`, isOffline: false };
    }
    if (root.status === 'scanning') {
        return { statusText: 'Scanning...', isOffline: false };
    }
    if (root.status === 'permission_required') {
        return { statusText: 'Access needed', isOffline: false };
    }
    return { statusText: `Offline, ${root.fileCount.toLocaleString()} files known`, isOffline: true };
}

export const LibraryRootCard = ({
    root,
    isActive,
    onSelect,
    onRescan,
    onRemove,
    onRequestPermission,
}: LibraryRootCardProps): ReactElement => {
    const { statusText, isOffline } = describeRootStatus(root);
    const nameClass = describeNameClass({ isActive, isOffline });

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
        <div className="group/root relative flex flex-col gap-0.5">
            <button
                type="button"
                aria-pressed={isActive}
                aria-label={`Library folder ${root.name}, ${statusText}`}
                className={`flex w-full min-w-0 items-start gap-2 rounded-md py-1.5 pl-1 pr-7 text-left transition-colors ${FOCUS_ROW_CLASS_NAME} ${FORCED_EDGE_CLASS_NAME} ${
                    isActive ? 'bg-choice-fill daw-forced-on' : 'hover:bg-choice-fill-hover'
                }`}
                onClick={onSelect}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelect();
                    }
                }}
            >
                <Folder className={`mt-0.5 size-3.5 shrink-0 ${LIBRARY_FOLDER_ICON_CLASS}`} aria-hidden="true" />
                <span className="grid min-w-0 flex-1 gap-px">
                    <span className={`truncate text-xs font-medium ${nameClass}`}>{root.name}</span>
                    <span className="truncate text-[11px] text-text-tertiary">{statusText}</span>
                </span>
            </button>

            <span
                aria-hidden="true"
                className="pointer-events-none absolute right-1.5 top-1 flex size-6 items-center justify-center text-muted-foreground/40 transition-opacity group-hover/root:opacity-0 group-focus-within/root:opacity-0 group-has-[[aria-expanded=true]]/root:opacity-0"
            >
                <ChevronRight className="size-3" aria-hidden="true" />
            </span>

            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        aria-label={`Options for ${root.name}`}
                        className={`absolute right-1.5 top-1 size-6 rounded flex items-center justify-center text-muted-foreground/60 pointer-events-none opacity-0 transition-opacity hover:bg-white/10 hover:text-foreground group-hover/root:pointer-events-auto group-hover/root:opacity-100 group-focus-within/root:pointer-events-auto group-focus-within/root:opacity-100 aria-expanded:pointer-events-auto aria-expanded:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 ${FOCUS_ROW_CLASS_NAME}`}
                    >
                        <Ellipsis className="size-3.5" aria-hidden="true" />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => onRescan()}>Rescan</DropdownMenuItem>
                    <DropdownMenuItem onSelect={handleDisconnect}>Disconnect…</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>

            {root.status === 'permission_required' && onRequestPermission ? (
                <LatchButton
                    size="sm"
                    aria-label={`Restore access to ${root.name}`}
                    title="Restore access"
                    className="ml-[26px] h-6 w-fit px-3.5 text-[11px]"
                    onClick={() => onRequestPermission()}
                >
                    Restore access
                </LatchButton>
            ) : null}
        </div>
    );
};
