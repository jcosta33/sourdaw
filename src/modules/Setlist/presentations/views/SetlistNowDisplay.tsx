import { type ReactElement, useRef } from 'react';

import { SkipBack, SkipForward } from 'lucide-react';
import { flushSync } from 'react-dom';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { type SetlistItem } from '../../stores/setlistStore';
import { formatSetlistDuration } from '../../useCases/setlist/formatSetlistDuration';
import { nextItem } from '../../useCases/setlist/nextItem';
import { previousItem } from '../../useCases/setlist/previousItem';
import { describeSetlistItemEnd } from '../helpers/describeSetlistItemEnd';
import { navigateSetlist } from '../helpers/navigateSetlist';

export const SETLIST_SESSION_ONLY_NOTICE =
    'Setlist setup is session-only. It is not saved with the project and is lost when the browser reloads.';

type SongNow = { name: string; durationLabel: string; ending: string };

const readSongNow = (items: SetlistItem[], currentIndex: number, autoAdvance: boolean): SongNow => {
    const current = items[currentIndex];
    if (current === undefined) {
        return { name: '', durationLabel: '', ending: '' };
    }
    const ending = describeSetlistItemEnd({
        estimatedDuration: current.estimatedDuration,
        autoStop: current.autoStop,
        gapSeconds: current.gapSeconds,
        autoAdvance,
        isLast: currentIndex === items.length - 1,
    });
    return { name: current.name, durationLabel: formatSetlistDuration(current.estimatedDuration), ending };
};

const NowReadout = ({ name, durationLabel, ending }: SongNow): ReactElement => (
    <div className="daw-recess flex min-h-[149px] flex-1 flex-col rounded-sm px-5 py-[15px]" data-testid="setlist-now">
        <div className="flex items-start justify-between gap-3">
            <p className="text-[13px] leading-[18px] text-text-tertiary">Now</p>
            <p className="min-w-0 truncate text-xs leading-4 text-text-tertiary" title={SETLIST_SESSION_ONLY_NOTICE}>
                <span aria-hidden="true">Not saved: lost on reload</span>
                <span className="sr-only">{SETLIST_SESSION_ONLY_NOTICE}</span>
            </p>
        </div>
        <p className="mt-[7px] -ml-px shrink-0 truncate text-[46px] leading-[58px] font-light text-lit" title={name}>
            {name}
        </p>
        <div className="mt-auto flex justify-between gap-3 text-sm leading-5 text-text-secondary">
            <span className="tabular-nums">{durationLabel}</span>
            <span className="min-w-0 truncate">{ending}</span>
        </div>
    </div>
);

// A step that reaches an end of the set disables the key that made it, which then cannot hold the focus.
const stepSetlist = (button: HTMLButtonElement, step: () => Promise<void>, other: HTMLButtonElement | null): void => {
    const hadFocus = document.activeElement === button;
    flushSync(() => navigateSetlist(step));
    if (hadFocus && button.disabled) {
        other?.focus();
    }
};

type StepKeysProps = { previousName: string | undefined; nextName: string | undefined };

const StepKeys = ({ previousName, nextName }: StepKeysProps): ReactElement => {
    const previousRef = useRef<HTMLButtonElement>(null);
    const nextRef = useRef<HTMLButtonElement>(null);
    const previousLabel = previousName === undefined ? 'Previous song' : `Previous song, ${previousName}`;
    const nextLabel = nextName === undefined ? 'Next song, end of the set' : `Next song, ${nextName}`;
    const upcoming = nextName ?? 'End of the set';

    return (
        <div className="flex h-16 shrink-0 gap-1.5">
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        ref={previousRef}
                        size="bare"
                        className="h-full w-[72px] rounded-sm text-text-primary"
                        aria-label={previousLabel}
                        disabled={previousName === undefined}
                        onClick={(event) => stepSetlist(event.currentTarget, previousItem, nextRef.current)}
                    >
                        <SkipBack className="size-4 fill-current" aria-hidden="true" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>Previous song</TooltipContent>
            </Tooltip>
            <Button
                ref={nextRef}
                size="bare"
                className="h-full min-w-0 flex-1 gap-3 rounded-sm px-4 text-left text-text-primary"
                aria-label={nextLabel}
                disabled={nextName === undefined}
                onClick={(event) => stepSetlist(event.currentTarget, nextItem, previousRef.current)}
            >
                <span className="min-w-0 flex-1">
                    <span className="block text-xs leading-4 text-text-tertiary">Next</span>
                    <span className="block truncate text-[22px] leading-7 font-light" title={upcoming}>
                        {upcoming}
                    </span>
                </span>
                <SkipForward className="size-4 fill-current" aria-hidden="true" />
            </Button>
        </div>
    );
};

type SetlistNowDisplayProps = {
    items: SetlistItem[];
    currentIndex: number;
    autoAdvance: boolean;
};

/** The song now and the two keys under it. It gives its width up before the song list does. */
export const SetlistNowDisplay = ({ items, currentIndex, autoAdvance }: SetlistNowDisplayProps): ReactElement => {
    const song = readSongNow(items, currentIndex, autoAdvance);

    return (
        <div className="flex min-h-0 min-w-[306px] shrink-[1000] grow-0 basis-[430px] flex-col gap-2 overflow-y-auto pb-1 pl-1.5">
            <NowReadout {...song} />
            <StepKeys previousName={items[currentIndex - 1]?.name} nextName={items[currentIndex + 1]?.name} />
        </div>
    );
};
