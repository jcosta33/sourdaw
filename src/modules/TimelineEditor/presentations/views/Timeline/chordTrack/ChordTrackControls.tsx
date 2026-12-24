import { type ReactElement, type RefObject } from 'react';

import { Ellipsis } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { cn } from '#/utils/Styles/cn';

import { ChordPickerPopover } from './ChordTrackMenu';
import { type ChordQuality } from './chordTrackModel';

export type ChordTrackControlsProps = {
    enabled: boolean;
    eventCount: number;
    pending: boolean;
    showAddMenu: boolean;
    addRef: RefObject<HTMLDivElement | null>;
    onToggleEnabled: () => void;
    onOpenAddMenu: () => void;
    onQuickAdd: (root: number, quality: ChordQuality) => void;
    onClear: () => void;
};

/** Laid over the lane's right end, so that it takes no width from the blocks. */
export const ChordTrackControls = ({
    enabled,
    eventCount,
    pending,
    showAddMenu,
    addRef,
    onToggleEnabled,
    onOpenAddMenu,
    onQuickAdd,
    onClear,
}: ChordTrackControlsProps): ReactElement => (
    <div className="absolute right-0 top-1 z-30" ref={addRef}>
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className={cn(
                        'flex h-[18px] w-6 items-center justify-center rounded-micro bg-surface-base text-text-tertiary hover:bg-surface-raised hover:text-text-primary',
                        'opacity-0 group-hover/chords:opacity-100 group-focus-within/chords:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100',
                        showAddMenu && 'opacity-100'
                    )}
                    aria-label="Chord track options"
                >
                    <Ellipsis className="size-3" aria-hidden="true" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={4} className="w-48">
                <DropdownMenuCheckboxItem checked={enabled} disabled={pending} onCheckedChange={onToggleEnabled}>
                    Harmonic following
                </DropdownMenuCheckboxItem>
                <DropdownMenuItem disabled={pending} onClick={onOpenAddMenu}>
                    Add chord
                </DropdownMenuItem>
                <DropdownMenuItem disabled={pending || eventCount === 0} onClick={onClear}>
                    Clear all chords
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
        {enabled ? (
            // After the key in the DOM so that it shows over it, until the key itself is shown.
            <span
                aria-hidden="true"
                className="pointer-events-none absolute right-[10px] top-[7px] size-1 rounded-full bg-lit group-hover/chords:hidden group-focus-within/chords:hidden group-has-[[data-state=open]]/chords:hidden [@media(hover:none)]:hidden"
            />
        ) : null}
        {showAddMenu ? <ChordPickerPopover className="left-auto right-0" onPick={onQuickAdd} /> : null}
    </div>
);

type ChordTrackStatusProps = {
    pending: boolean;
    actionStatus: string | null;
    actionError: string | null;
};

export const ChordTrackStatus = ({ pending, actionStatus, actionError }: ChordTrackStatusProps): ReactElement => {
    let statusText: string | null = null;
    if (pending) {
        statusText = 'Applying chord change…';
    } else if (actionStatus) {
        statusText = actionStatus;
    }
    return (
        <>
            <span
                className="absolute right-7 z-40 text-[11px] text-text-secondary"
                role="status"
                aria-atomic="true"
                aria-live="polite"
            >
                {statusText ?? ''}
            </span>
            <span
                className="absolute right-7 z-40 text-[11px] text-destructive"
                role="alert"
                aria-atomic="true"
                aria-live="assertive"
            >
                {actionError ?? ''}
            </span>
        </>
    );
};
