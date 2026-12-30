import { type MouseEvent, type ReactElement } from 'react';

import { ChevronDown, ChevronUp, Trash2 } from 'lucide-react';
import { flushSync } from 'react-dom';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { removeSetlistItem } from '../../useCases/setlist/removeSetlistItem';
import { reorderSetlistItems } from '../../useCases/setlist/reorderSetlistItems';

// Away, the keys take no width but stay in the Tab order. A text field's focus does not bring them out, and
// where nothing can hover they stay out.
const REVEAL_CLASS_NAME = cn(
    'flex w-0 shrink-0 gap-0.5 overflow-clip opacity-0',
    'group-hover:mr-1.5 group-hover:w-auto group-hover:overflow-visible group-hover:opacity-100',
    'group-focus-visible:mr-1.5 group-focus-visible:w-auto group-focus-visible:overflow-visible group-focus-visible:opacity-100',
    'group-has-[:focus-visible:not(input)]:mr-1.5 group-has-[:focus-visible:not(input)]:w-auto group-has-[:focus-visible:not(input)]:overflow-visible group-has-[:focus-visible:not(input)]:opacity-100',
    '[@media(hover:none)]:mr-1.5 [@media(hover:none)]:w-auto [@media(hover:none)]:overflow-visible [@media(hover:none)]:opacity-100'
);

// Space reaches the transport only past a button the pointer focused, so a pointer press never ends with the
// focus put somewhere by script. After a key press the focus stays on a move key of the moved row.
const moveSong = (event: MouseEvent<HTMLButtonElement>, fromIndex: number, toIndex: number): void => {
    const button = event.currentTarget;
    const byPointer = event.detail > 0;
    const hadFocus = document.activeElement === button;
    flushSync(() => reorderSetlistItems(fromIndex, toIndex));
    if (byPointer) {
        button.blur();
        return;
    }
    if (!hadFocus) {
        return;
    }
    if (button.disabled) {
        button.parentElement?.querySelector<HTMLButtonElement>('[data-setlist-move]:enabled')?.focus();
        return;
    }
    button.focus();
};

type SetlistSongActionsProps = {
    itemId: string;
    name: string;
    index: number;
    isLast: boolean;
    setUnrecovered: (itemId: string | null) => void;
};

// A pointer delete hands the focus to no neighbour; the commit is flushed while the song is still named.
const removeSong = (
    itemId: string,
    byPointer: boolean,
    setUnrecovered: SetlistSongActionsProps['setUnrecovered']
): void => {
    if (byPointer) {
        setUnrecovered(itemId);
    }
    flushSync(() => removeSetlistItem(itemId));
    setUnrecovered(null);
};

export const SetlistSongActions = ({
    itemId,
    name,
    index,
    isLast,
    setUnrecovered,
}: SetlistSongActionsProps): ReactElement => (
    <div className={REVEAL_CLASS_NAME}>
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Move up"
                    data-setlist-move="up"
                    disabled={index === 0}
                    onClick={(event) => {
                        event.stopPropagation();
                        moveSong(event, index, index - 1);
                    }}
                >
                    <ChevronUp className="size-3.5" aria-hidden="true" />
                </Button>
            </TooltipTrigger>
            <TooltipContent>Move up</TooltipContent>
        </Tooltip>
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Move down"
                    data-setlist-move="down"
                    disabled={isLast}
                    onClick={(event) => {
                        event.stopPropagation();
                        moveSong(event, index, index + 1);
                    }}
                >
                    <ChevronDown className="size-3.5" aria-hidden="true" />
                </Button>
            </TooltipTrigger>
            <TooltipContent>Move down</TooltipContent>
        </Tooltip>
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove ${name}`}
                    onClick={(event) => {
                        event.stopPropagation();
                        removeSong(itemId, event.detail > 0, setUnrecovered);
                    }}
                >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                </Button>
            </TooltipTrigger>
            <TooltipContent>Remove item</TooltipContent>
        </Tooltip>
    </div>
);
