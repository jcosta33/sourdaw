import { type ReactElement, type RefObject, useEffect, useRef, useState } from 'react';

import { Ellipsis } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { ChordPickerCard } from './ChordPickerCard';
import { type ChordQuality } from './chordTrackModel';

export type ChordTrackControlsProps = {
    enabled: boolean;
    eventCount: number;
    pending: boolean;
    showAddMenu: boolean;
    useFlats: boolean;
    addRef: RefObject<HTMLDivElement | null>;
    /** The control the picker gives the focus back to. */
    pickerOpenerRef: RefObject<HTMLElement | null>;
    onToggleEnabled: (byKey: boolean) => void;
    onOpenAddMenu: () => void;
    onCloseAddMenu: () => void;
    onQuickAdd: (root: number, quality: ChordQuality) => void;
    onClear: (byKey: boolean) => void;
};

type ChordOptionsContentProps = Pick<
    ChordTrackControlsProps,
    'enabled' | 'eventCount' | 'pending' | 'onToggleEnabled' | 'onOpenAddMenu' | 'onClear'
> & { pickerRef: RefObject<HTMLDivElement | null> };

const ChordOptionsContent = ({
    enabled,
    eventCount,
    pending,
    pickerRef,
    onToggleEnabled,
    onOpenAddMenu,
    onClear,
}: ChordOptionsContentProps): ReactElement => {
    /** Set by "Add chord": the one way out of this menu that goes into the picker. */
    const opensPickerRef = useRef(false);
    const handleAddChord = (): void => {
        opensPickerRef.current = true;
        onOpenAddMenu();
    };
    // The menu holds the focus until it has closed, then would give it to its key, not to the picker.
    const handleCloseAutoFocus = (event: Event): void => {
        if (opensPickerRef.current) {
            opensPickerRef.current = false;
            event.preventDefault();
            pickerRef.current?.querySelector('button')?.focus();
        }
    };

    return (
        <DropdownMenuContent align="end" sideOffset={4} className="w-48" onCloseAutoFocus={handleCloseAutoFocus}>
            <DropdownMenuCheckboxItem
                checked={enabled}
                disabled={pending}
                // A key press reaches the item as a click that counts no presses.
                onClick={(event) => onToggleEnabled(event.detail === 0)}
            >
                Harmonic following
            </DropdownMenuCheckboxItem>
            <DropdownMenuItem inset disabled={pending} onClick={handleAddChord}>
                Add chord
            </DropdownMenuItem>
            <DropdownMenuItem
                inset
                disabled={pending || eventCount === 0}
                // A key press reaches the item as a click that counts no presses.
                onClick={(event) => onClear(event.detail === 0)}
            >
                Clear all chords
            </DropdownMenuItem>
        </DropdownMenuContent>
    );
};

/** Laid over the lane's right end, so that it takes no width from the blocks. */
export const ChordTrackControls = ({
    enabled,
    eventCount,
    pending,
    showAddMenu,
    useFlats,
    addRef,
    pickerOpenerRef,
    onToggleEnabled,
    onOpenAddMenu,
    onCloseAddMenu,
    onQuickAdd,
    onClear,
}: ChordTrackControlsProps): ReactElement => {
    const pickerRef = useRef<HTMLDivElement>(null);
    // The dot gives way to the key on hover and focus, so the key is what can say what the dot means.
    const optionsName = enabled ? 'Chord track options: harmonic following is on' : 'Chord track options';

    return (
        <div className="absolute right-0 top-px z-30" ref={addRef}>
            <Tooltip>
                <DropdownMenu>
                    {/* The tooltip takes over `data-state`, so the open menu is read from `aria-expanded`. */}
                    <TooltipTrigger asChild>
                        <DropdownMenuTrigger asChild>
                            <Button
                                variant="bare"
                                size="bare"
                                type="button"
                                className={cn(
                                    'flex h-[18px] w-6 items-center justify-center rounded-[2px] text-text-secondary hover:text-text-primary',
                                    'opacity-0 group-hover/chords:opacity-100 group-focus-within/chords:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100',
                                    // Without hover there is no dot, so the key's lamp is what says following is on.
                                    enabled ? 'daw-key-on daw-lamp-line' : 'bg-timeline-chord-chip',
                                    showAddMenu && 'opacity-100'
                                )}
                                aria-label={optionsName}
                            >
                                <Ellipsis className="size-3" aria-hidden="true" />
                            </Button>
                        </DropdownMenuTrigger>
                    </TooltipTrigger>
                    <ChordOptionsContent
                        enabled={enabled}
                        eventCount={eventCount}
                        pending={pending}
                        pickerRef={pickerRef}
                        onToggleEnabled={onToggleEnabled}
                        onOpenAddMenu={onOpenAddMenu}
                        onClear={onClear}
                    />
                </DropdownMenu>
                <TooltipContent side="top">{optionsName}</TooltipContent>
            </Tooltip>
            {enabled && !showAddMenu ? (
                // After the key in the DOM so that it shows over it, until the key itself is shown.
                <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-[10px] top-[7px] size-1 rounded-full bg-lit forced-colors:bg-[CanvasText] group-hover/chords:hidden group-focus-within/chords:hidden group-has-[[aria-expanded=true]]/chords:hidden [@media(hover:none)]:hidden"
                />
            ) : null}
            {showAddMenu ? (
                <ChordPickerCard
                    cardRef={pickerRef}
                    openerRef={pickerOpenerRef}
                    pending={pending}
                    useFlats={useFlats}
                    onPick={onQuickAdd}
                    onClose={onCloseAddMenu}
                />
            ) : null}
        </div>
    );
};

type ChordTrackStatusProps = {
    pending: boolean;
    actionStatus: string | null;
    actionError: string | null;
};

/** How long a finished action's text stays over the chords. */
const STATUS_LINGER_MS = 4000;

/** The text of a finished action until its time is up. Each action clears the text before it says one. */
function useLingeringStatus(actionStatus: string | null): string | null {
    const [lapsed, setLapsed] = useState<string | null>(null);
    // Forgotten as the text changes, so that the same words said again are shown again.
    if (lapsed !== null && lapsed !== actionStatus) {
        setLapsed(null);
    }

    useEffect(() => {
        if (actionStatus === null) {
            return undefined;
        }
        const timer = setTimeout(() => setLapsed(actionStatus), STATUS_LINGER_MS);
        return () => clearTimeout(timer);
    }, [actionStatus]);

    return lapsed === actionStatus ? null : actionStatus;
}

export const ChordTrackStatus = ({ pending, actionStatus, actionError }: ChordTrackStatusProps): ReactElement => {
    const lingeringStatus = useLingeringStatus(actionStatus);
    let statusText: string | null = null;
    if (pending) {
        statusText = 'Applying chord change…';
    } else if (lingeringStatus) {
        statusText = lingeringStatus;
    }
    // Text stands over the chips, so it gets a ground of its own and takes none of their presses; an
    // empty region paints nothing.
    const ground = 'bg-surface-base px-1';
    const overChips = 'pointer-events-none absolute right-7 z-40 text-[11px]';
    return (
        <>
            <span
                className={cn(overChips, 'text-text-secondary', statusText && ground)}
                role="status"
                aria-atomic="true"
                aria-live="polite"
            >
                {statusText ?? ''}
            </span>
            <span
                className={cn(overChips, 'text-destructive', actionError && ground)}
                role="alert"
                aria-atomic="true"
                aria-live="assertive"
            >
                {actionError ?? ''}
            </span>
        </>
    );
};
