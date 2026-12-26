/**
 * LibraryRootCard — a connected folder root: its name and status on two lines, a restore-access key
 * when access lapsed, and an options menu with Rescan and Disconnect.
 */
import { type ReactElement } from 'react';

import { Ellipsis, Folder, RefreshCw } from 'lucide-react';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type LibraryRoot } from '../../models/LibraryTypes';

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
    iconClass: string;
    isOffline: boolean;
};

function describeRootStatus(root: LibraryRoot): RootStatus {
    if (root.status === 'ready') {
        return {
            statusText: `${root.fileCount.toLocaleString()} files`,
            iconClass: 'text-emerald-400',
            isOffline: false,
        };
    }
    if (root.status === 'scanning') {
        return { statusText: 'Scanning...', iconClass: 'text-amber-400 animate-pulse', isOffline: false };
    }
    if (root.status === 'permission_required') {
        return { statusText: 'Access needed', iconClass: 'text-amber-500', isOffline: false };
    }
    return {
        statusText: `Offline, ${root.fileCount.toLocaleString()} files known`,
        iconClass: 'text-muted-foreground/30',
        isOffline: true,
    };
}

export const LibraryRootCard = ({
    root,
    isActive,
    onSelect,
    onRescan,
    onRemove,
    onRequestPermission,
}: LibraryRootCardProps): ReactElement => {
    const { statusText, iconClass, isOffline } = describeRootStatus(root);
    const nameClass = isActive ? 'text-choice' : isOffline ? 'text-muted-foreground' : 'text-foreground';

    return (
        <div className="flex items-center gap-1">
            <button
                type="button"
                aria-pressed={isActive}
                aria-label={`Library folder ${root.name}, ${statusText}`}
                className={`flex flex-1 min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${FOCUS_ROW_CLASS_NAME} ${FORCED_EDGE_CLASS_NAME} ${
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
                <Folder className={`mt-0.5 size-3.5 shrink-0 ${iconClass}`} aria-hidden="true" />
                <span className="grid min-w-0 flex-1 gap-px">
                    <span className={`truncate text-xs font-medium ${nameClass}`}>{root.name}</span>
                    <span className="truncate text-[11px] text-muted-foreground/60">{statusText}</span>
                </span>
            </button>

            {root.status === 'permission_required' && onRequestPermission ? (
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label={`Restore access to ${root.name}`}
                    title="Restore access"
                    className={`h-6 shrink-0 rounded-md bg-white/[0.08] px-2 text-[11px] font-medium text-amber-500 transition-colors hover:bg-white/[0.12] ${FOCUS_ROW_CLASS_NAME}`}
                    onClick={() => onRequestPermission()}
                >
                    Restore access
                </Button>
            ) : null}

            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        aria-label={`Options for ${root.name}`}
                        className={`size-5 shrink-0 rounded flex items-center justify-center text-muted-foreground/60 transition-colors hover:bg-white/10 hover:text-foreground ${FOCUS_ROW_CLASS_NAME}`}
                    >
                        <Ellipsis className="size-3.5" aria-hidden="true" />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => onRescan()}>
                        <RefreshCw
                            className={`size-3 ${root.status === 'scanning' ? 'animate-spin' : ''}`}
                            aria-hidden="true"
                        />
                        Rescan
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onRemove()}>Disconnect</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
};
