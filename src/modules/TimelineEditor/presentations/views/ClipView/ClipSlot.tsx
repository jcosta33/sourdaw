import { type ReactElement, type Ref, useRef } from 'react';

import { ChevronDown } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { cn } from '#/utils/Styles/cn';

import { TOOL_SLOT_CLASS_NAME } from './toolSlotClassName';

/** The clips open in the piano roll together, and which of them takes new notes. */
export type ClipReceiving = {
    clips: readonly { id: string; name: string }[];
    receivingClipId: string;
    onReceivingClipChange: (clipId: string) => void;
};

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
    onSelectClip: (clipId: string, byKeyboard: boolean) => void;
    receiving?: ClipReceiving;
    triggerRef?: Ref<HTMLButtonElement>;
};

/** The tool row around the slot lowers the ceiling where it has no width to spare. */
const SLOT_CLASS_NAME = cn(TOOL_SLOT_CLASS_NAME, 'min-w-24 max-w-[var(--clip-slot-max,180px)] shrink grow basis-32');
/** Tighter while other open clips are counted, so the count is whole at the slot's smallest. */
const COUNTING_SLOT_CLASS_NAME = cn(SLOT_CLASS_NAME, 'gap-0.5 px-1');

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

/**
 * The list's handlers, which say whether the keys chose the row. Only a released pointer counts against them:
 * assistive technology can click a row with neither.
 */
function useChoiceByKeyboard(onSelectClip: ClipSlotProps['onSelectClip']) {
    const byPointerRef = useRef(false);
    return {
        onPointerUpCapture: (): void => {
            byPointerRef.current = true;
        },
        onKeyDownCapture: (): void => {
            byPointerRef.current = false;
        },
        onValueChange: (clipId: string): void => {
            const byKeyboard = !byPointerRef.current;
            byPointerRef.current = false;
            onSelectClip(clipId, byKeyboard);
        },
    };
}

const ClipCount = ({ count, trackName }: { count: number; trackName: string }): ReactElement => {
    const counted = `${count} clip${count === 1 ? '' : 's'}`;
    return (
        <span className="sr-only" data-testid="selected-track-clip-count" aria-label={`${counted} on ${trackName}`}>
            {counted}
        </span>
    );
};

/** Name, start and note count; every row takes its columns from the list, so they read down like a table. */
const CLIP_COLUMNS_CLASS_NAME = 'grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3';
const CLIP_FIGURE_CLASS_NAME = cn(DETAIL_CLASS_NAME, 'text-right tabular-nums');

const ClipRow = ({ clip }: { clip: ClipSlotClip }): ReactElement => (
    <DropdownMenuRadioItem value={clip.id} className="col-span-full grid grid-cols-subgrid">
        <span className="min-w-0 truncate leading-4" title={clip.name}>
            {clip.name}
        </span>{' '}
        <span className={CLIP_FIGURE_CLASS_NAME}>{barLabel(clip.startPosition)}</span>{' '}
        {clip.noteCount === null ? null : (
            <span className={CLIP_FIGURE_CLASS_NAME}>{noteCountLabel(clip.noteCount)}</span>
        )}
    </DropdownMenuRadioItem>
);

/** What the slot shows: the clip that takes new notes, which may be another track's, or else the chosen one. */
function shownClip(
    chosen: ClipSlotClip,
    clips: readonly ClipSlotClip[],
    receiving: ClipReceiving | undefined
): { name: string; details: ClipSlotClip | undefined; otherOpenCount: number } {
    if (receiving === undefined) {
        return { name: chosen.name, details: chosen, otherOpenCount: 0 };
    }
    const receiver = receiving.clips.find((clip) => clip.id === receiving.receivingClipId);
    return {
        name: receiver?.name ?? chosen.name,
        details: clips.find((clip) => clip.id === receiving.receivingClipId),
        otherOpenCount: receiving.clips.length - 1,
    };
}

/** What is only said of the shown clip: where it starts and how many notes it holds. */
const ShownClipDetails = ({ clip }: { clip: ClipSlotClip }): ReactElement => (
    <>
        <span
            className="sr-only"
            data-testid="selected-clip-start-beat"
            aria-label={`Selected clip starts at bar ${clip.startPosition}`}
        >
            @ {clip.startPosition}
        </span>{' '}
        {clip.noteCount === null ? null : (
            <span
                className="sr-only"
                data-testid="selected-clip-note-count"
                aria-label={`${noteCountLabel(clip.noteCount)} in ${clip.name}`}
            >
                {noteCountLabel(clip.noteCount)}
            </span>
        )}
    </>
);

const ReceivingClipRows = ({ receiving }: { receiving: ClipReceiving }): ReactElement => (
    <>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="leading-4">New notes go to</DropdownMenuLabel>
        <DropdownMenuRadioGroup
            value={receiving.receivingClipId}
            onValueChange={receiving.onReceivingClipChange}
            aria-label="New notes go to"
        >
            {receiving.clips.map((clip) => (
                <DropdownMenuRadioItem key={clip.id} value={clip.id}>
                    <span className="min-w-0 truncate leading-4" title={clip.name}>
                        {clip.name}
                    </span>
                </DropdownMenuRadioItem>
            ))}
        </DropdownMenuRadioGroup>
    </>
);

/**
 * The clip the editor is on, over the list of the track's clips. The button's name is read from its content: the
 * clip's name on screen first, then what is only said.
 */
export const ClipSlot = ({
    trackName,
    clips,
    selectedClipId,
    onSelectClip,
    receiving,
    triggerRef,
}: ClipSlotProps): ReactElement => {
    const chosen = clips.find((clip) => clip.id === selectedClipId);
    const choiceHandlers = useChoiceByKeyboard(onSelectClip);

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

    const shown = shownClip(chosen, clips, receiving);

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    ref={triggerRef}
                    type="button"
                    variant="bare"
                    size="bare"
                    className={shown.otherOpenCount > 0 ? COUNTING_SLOT_CLASS_NAME : SLOT_CLASS_NAME}
                >
                    <span className="min-w-0 flex-1 truncate text-left text-[12.5px] leading-4" title={shown.name}>
                        {shown.name}
                    </span>{' '}
                    {shown.otherOpenCount > 0 ? (
                        <span className={cn(DETAIL_CLASS_NAME, 'shrink-0')}>+{shown.otherOpenCount}</span>
                    ) : null}{' '}
                    {shown.details === undefined ? null : <ShownClipDetails clip={shown.details} />}{' '}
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
                <DropdownMenuRadioGroup
                    value={chosen.id}
                    aria-label={trackName}
                    className={CLIP_COLUMNS_CLASS_NAME}
                    {...choiceHandlers}
                >
                    {clips.map((clip) => (
                        <ClipRow key={clip.id} clip={clip} />
                    ))}
                </DropdownMenuRadioGroup>
                {receiving === undefined ? null : <ReceivingClipRows receiving={receiving} />}
            </DropdownMenuContent>
        </DropdownMenu>
    );
};
