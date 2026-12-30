import { type ReactElement } from 'react';

import { ChevronDown } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type ClipSlotClip = {
    id: string;
    name: string;
    /** The clip's start as `bar.beat.sixteenth`. */
    startPosition: string;
    /** `null` for a clip that holds no notes, such as audio. */
    noteCount: number | null;
};

type ClipSlotProps = {
    trackName: string;
    clips: readonly ClipSlotClip[];
    selectedClipId: string | null;
    onSelectClip: (clipId: string) => void;
};

const SLOT_CLASS_NAME = cn(
    'daw-recess relative flex h-[26px] min-w-24 max-w-45 shrink grow basis-32 justify-start gap-1.5',
    'rounded-sm pr-1.5 pl-[9px] text-text-primary',
    FORCED_EDGE_CLASS_NAME,
    // The kit button sets no outline style on focus, which the focused edge's width would inherit.
    'forced-colors:focus-visible:outline-solid'
);

const DETAIL_CLASS_NAME = 'text-caption text-text-tertiary';

function noteCountLabel(noteCount: number): string {
    return `${noteCount} note${noteCount === 1 ? '' : 's'}`;
}

/** A clip on a downbeat reads as its bar alone; any other start keeps its beat and sixteenth. */
function barLabel(startPosition: string): string {
    const downbeat = '.1.1';
    if (startPosition.endsWith(downbeat)) {
        return `bar ${startPosition.slice(0, -downbeat.length)}`;
    }
    return `bar ${startPosition}`;
}

/**
 * Puts the focus on the open clip's row, which scrolls the menu to it. It waits for the menu's first laid-out frame:
 * until then the menu has no height to scroll in, and its own opening focus is still to come.
 */
function focusChosenRow(menu: HTMLDivElement | null): (() => void) | undefined {
    if (menu === null) {
        return undefined;
    }
    const observer = new ResizeObserver(() => {
        observer.disconnect();
        menu.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
    });
    observer.observe(menu);
    return () => observer.disconnect();
}

const ClipCount = ({ count, trackName }: { count: number; trackName: string }): ReactElement => (
    <span className="sr-only" data-testid="selected-track-clip-count" aria-label={`${count} clips on ${trackName}`}>
        {count} clip{count === 1 ? '' : 's'}
    </span>
);

const ClipRow = ({ clip }: { clip: ClipSlotClip }): ReactElement => (
    <DropdownMenuRadioItem value={clip.id} className="gap-3">
        <span className="min-w-0 flex-1 truncate leading-4" title={clip.name}>
            {clip.name}
        </span>{' '}
        <span className={DETAIL_CLASS_NAME}>{barLabel(clip.startPosition)}</span>{' '}
        {clip.noteCount === null ? null : <span className={DETAIL_CLASS_NAME}>{noteCountLabel(clip.noteCount)}</span>}
    </DropdownMenuRadioItem>
);

/**
 * The clip the editor is on, over the list of the track's clips. The button's name is read from its content: the
 * clip's name on screen first, then what is only said.
 */
export const ClipSlot = ({ trackName, clips, selectedClipId, onSelectClip }: ClipSlotProps): ReactElement => {
    const chosen = clips.find((clip) => clip.id === selectedClipId);

    // With no clip there is nothing to choose: the track's name stands where the slot would.
    if (chosen === undefined) {
        return (
            <>
                <span className="min-w-0 max-w-45 truncate text-[12.5px] leading-4 text-text-primary" title={trackName}>
                    {trackName}
                </span>
                <ClipCount count={clips.length} trackName={trackName} />
            </>
        );
    }

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button type="button" variant="bare" size="bare" className={SLOT_CLASS_NAME}>
                    <span className="min-w-0 flex-1 truncate text-left text-[12.5px] leading-4" title={chosen.name}>
                        {chosen.name}
                    </span>{' '}
                    <span
                        className="sr-only"
                        data-testid="selected-clip-start-beat"
                        aria-label={`Selected clip starts at bar ${chosen.startPosition}`}
                    >
                        @ {chosen.startPosition}
                    </span>{' '}
                    {chosen.noteCount === null ? null : (
                        <span
                            className="sr-only"
                            data-testid="selected-clip-note-count"
                            aria-label={`${noteCountLabel(chosen.noteCount)} in ${chosen.name}`}
                        >
                            {noteCountLabel(chosen.noteCount)}
                        </span>
                    )}{' '}
                    <ClipCount count={clips.length} trackName={trackName} />
                    <ChevronDown aria-hidden="true" className="size-3 text-text-tertiary" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
                ref={focusChosenRow}
                align="start"
                className="w-72 max-w-[var(--radix-dropdown-menu-content-available-width)]"
            >
                <DropdownMenuLabel className="truncate leading-4" title={trackName}>
                    {trackName}
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup value={chosen.id} onValueChange={onSelectClip} aria-label={trackName}>
                    {clips.map((clip) => (
                        <ClipRow key={clip.id} clip={clip} />
                    ))}
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
};
