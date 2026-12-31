import { type ComponentProps, type MouseEvent, type ReactElement } from 'react';

import { SkipBack, SkipForward } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { type SetlistItem } from '../../stores/setlistStore';
import { formatSetlistDuration } from '../../useCases/setlist/formatSetlistDuration';
import { nextItem } from '../../useCases/setlist/nextItem';
import { previousItem } from '../../useCases/setlist/previousItem';
import { describeSetlistItemEnd } from '../helpers/describeSetlistItemEnd';
import { navigateSetlist } from '../helpers/navigateSetlist';

export const SETLIST_SESSION_ONLY_NOTICE =
    'Setlist setup is session-only. It is not saved with the project and is lost when the browser reloads.';

// This column gives way while the list keeps 400px beside it. In a panel too narrow for that it is one strip
// over the list.
const COLUMN_CLASS_NAME = cn(
    'flex min-h-0 min-w-0 flex-[0_1_430px] flex-col gap-2 overflow-y-auto pb-1 pl-1.5',
    '@max-[720px]/setlist:flex-none @max-[720px]/setlist:flex-row @max-[720px]/setlist:gap-1.5',
    '@max-[720px]/setlist:pr-1.5 @max-[720px]/setlist:pb-0'
);

// In a narrow panel the readout is a strip: the name on one line, then the end wording and the notice. In a short
// panel it gives up height before the keys under it do.
const CARD_CLASS_NAME = cn(
    '@container daw-recess flex min-h-[98px] min-w-0 flex-[1_1_149px] flex-col overflow-y-auto rounded-sm',
    'px-5 py-[15px]',
    '@max-[720px]/setlist:min-h-0 @max-[720px]/setlist:flex-1 @max-[720px]/setlist:flex-row',
    '@max-[720px]/setlist:flex-wrap @max-[720px]/setlist:items-baseline @max-[720px]/setlist:gap-x-2',
    '@max-[720px]/setlist:px-1.5 @max-[720px]/setlist:py-1'
);

// The one line nobody may miss, so it never shrinks: what stands beside it gives way.
const NOTICE_CLASS_NAME = cn(
    'shrink-0 text-xs leading-4 whitespace-nowrap text-text-tertiary',
    '@max-[720px]/setlist:order-4 @max-[720px]/setlist:ml-auto'
);

// The size follows the column's width up to the drawn 46px; the line stays 58px, so nothing under it moves.
const SONG_NAME_CLASS_NAME = cn(
    'mt-[7px] -ml-px shrink-0 truncate text-[length:clamp(24px,12cqi,46px)] leading-[58px] text-lit',
    '[font-weight:var(--weight-large)]',
    '@max-[720px]/setlist:order-1 @max-[720px]/setlist:m-0 @max-[720px]/setlist:basis-full',
    '@max-[720px]/setlist:text-[length:18px] @max-[720px]/setlist:leading-6'
);

const TIMING_CLASS_NAME = cn(
    'mt-auto flex justify-between gap-3 text-sm leading-5 text-text-secondary',
    '@max-[720px]/setlist:contents @max-[720px]/setlist:text-xs @max-[720px]/setlist:leading-4'
);

// In the strip this key names the next song while there is room for the name, and is a square key below that.
const NEXT_KEY_CLASS_NAME = cn(
    'daw-quiet-focusable h-full min-w-0 flex-1 gap-3 rounded-sm px-4 text-left text-text-primary',
    '@max-[720px]/setlist:w-[168px] @max-[720px]/setlist:flex-none @max-[720px]/setlist:gap-2',
    '@max-[720px]/setlist:px-2.5 @max-[520px]/setlist:w-10 @max-[520px]/setlist:px-0'
);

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

// The two wrapping rows step out of the strip's way, so one set of elements serves both shapes.
const NowReadout = ({ name, durationLabel, ending }: SongNow): ReactElement => (
    // Named, because a card that scrolls in a short dock becomes a Tab stop.
    <div className={CARD_CLASS_NAME} role="group" aria-label="Now" data-testid="setlist-now">
        <div className="flex flex-wrap items-start justify-between gap-x-3 @max-[720px]/setlist:contents">
            <p className="text-[13px] leading-[18px] text-text-tertiary @max-[720px]/setlist:hidden">Now</p>
            <p className={NOTICE_CLASS_NAME} title={SETLIST_SESSION_ONLY_NOTICE}>
                <span aria-hidden="true">
                    Not saved<span className="@max-[720px]/setlist:hidden">: lost on reload</span>
                </span>
                <span className="sr-only">{SETLIST_SESSION_ONLY_NOTICE}</span>
            </p>
        </div>
        <p className={SONG_NAME_CLASS_NAME} title={name}>
            {name}
        </p>
        <div className={TIMING_CLASS_NAME}>
            <span className="tabular-nums @max-[720px]/setlist:order-3">{durationLabel}</span>
            <span
                className="min-w-0 truncate @max-[720px]/setlist:order-2 @max-[720px]/setlist:max-w-max @max-[720px]/setlist:flex-1"
                title={ending}
            >
                {ending}
            </span>
        </div>
    </div>
);

type SongStep = {
    songName: string | undefined;
    /** Whether taking the step leaves its key with no song to go to. */
    reachesEnd: boolean;
    step: () => Promise<void>;
};

// A key with no song to go to stays focusable, so it has to ignore its own press. A switch of window forgets
// that the pointer gave a focus, and such a key would then keep Space from the transport, so a pointer press
// that reaches an end of the set lets the focus go.
const stepToSong = (event: MouseEvent<HTMLButtonElement>, { songName, reachesEnd, step }: SongStep): void => {
    if (songName === undefined) {
        return;
    }
    navigateSetlist(step);
    if (event.detail > 0 && reachesEnd) {
        event.currentTarget.blur();
    }
};

type StepKeysProps = {
    items: SetlistItem[];
    currentIndex: number;
    focusHandlers: Pick<ComponentProps<'button'>, 'onFocus' | 'onBlur' | 'onPointerDown'>;
};

const StepKeys = ({ items, currentIndex, focusHandlers }: StepKeysProps): ReactElement => {
    const previousName = items[currentIndex - 1]?.name;
    const nextName = items[currentIndex + 1]?.name;
    const previous = { songName: previousName, reachesEnd: items[currentIndex - 2] === undefined, step: previousItem };
    const next = { songName: nextName, reachesEnd: items[currentIndex + 2] === undefined, step: nextItem };

    const previousLabel = previousName === undefined ? 'Previous song' : `Previous song, ${previousName}`;
    const nextLabel = nextName === undefined ? 'Next, end of the set' : `Next, ${nextName}`;
    const upcoming = nextName ?? 'End of the set';

    return (
        <div className="flex min-h-11 flex-[0_1_64px] gap-1.5 @max-[720px]/setlist:min-h-0 @max-[720px]/setlist:flex-none">
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        size="bare"
                        className="daw-quiet-focusable h-full w-[72px] rounded-sm text-text-primary @max-[720px]/setlist:w-10"
                        aria-label={previousLabel}
                        aria-disabled={previousName === undefined}
                        data-setlist-control="previous"
                        onClick={(event) => stepToSong(event, previous)}
                        {...focusHandlers}
                    >
                        <SkipBack className="size-4 fill-current" aria-hidden="true" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>Previous song</TooltipContent>
            </Tooltip>
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        size="bare"
                        className={NEXT_KEY_CLASS_NAME}
                        aria-label={nextLabel}
                        aria-disabled={nextName === undefined}
                        data-setlist-control="next"
                        onClick={(event) => stepToSong(event, next)}
                        {...focusHandlers}
                    >
                        <span className="min-w-0 flex-1 @max-[520px]/setlist:hidden">
                            <span className="block text-xs leading-4 text-text-tertiary">Next</span>
                            <span
                                className={cn(
                                    'block truncate text-[22px] leading-7 [font-weight:var(--weight-large)]',
                                    '@max-[720px]/setlist:text-sm @max-[720px]/setlist:leading-5',
                                    // Said by a key that can't be used, the end of the set is a status, not its name.
                                    nextName === undefined && READABLE_WHEN_UNAVAILABLE_CLASS_NAME
                                )}
                            >
                                {upcoming}
                            </span>
                        </span>
                        <SkipForward className="size-4 fill-current" aria-hidden="true" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>{upcoming}</TooltipContent>
            </Tooltip>
        </div>
    );
};

type SetlistNowDisplayProps = {
    items: SetlistItem[];
    currentIndex: number;
    autoAdvance: boolean;
    keyFocusHandlers: StepKeysProps['focusHandlers'];
};

/** The song now and the two keys under it. It gives its width up before the song list does. */
export const SetlistNowDisplay = ({
    items,
    currentIndex,
    autoAdvance,
    keyFocusHandlers,
}: SetlistNowDisplayProps): ReactElement => {
    const song = readSongNow(items, currentIndex, autoAdvance);

    return (
        <div className={COLUMN_CLASS_NAME}>
            <NowReadout {...song} />
            <StepKeys items={items} currentIndex={currentIndex} focusHandlers={keyFocusHandlers} />
        </div>
    );
};
