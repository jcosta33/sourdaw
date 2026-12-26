import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { PadName } from './PadName';

type PadMixerStripNameProps = {
    name: string;
    selected: boolean;
    /** The id of the line that says the pad's pan. */
    describedBy: string;
    /** With it the name is a button that chooses the strip's pad. */
    onSelect?: () => void;
};

export const PadMixerStripName = ({ name, selected, describedBy, onSelect }: PadMixerStripNameProps): ReactElement => {
    // The mark of the chosen row in the Pattern view. Its fill stands 1px inside the strip and reaches 2px
    // up into the gap under M and S, which the negative margin gives back, so no name moves.
    const className = cn(
        '-mt-0.5 flex h-[42px] w-[calc(100%-2px)] shrink-0 items-start justify-center rounded-micro pt-0.5 text-center text-[11px] leading-[13px]',
        selected ? 'bg-choice-fill font-[450] text-choice' : 'text-text-tertiary'
    );
    // Three lines, breaking between words. Names wrap short of the strip's edge; a longer single word may use
    // that room, and only a word wider than the whole button is broken inside. The letters stand a little
    // closer than elsewhere, which keeps the longest single words whole.
    const text = (
        <span className="line-clamp-3 w-min max-w-full min-w-[calc(100%-6px)] tracking-[-0.32px] wrap-break-word">
            <PadName name={name} />
        </span>
    );

    if (!onSelect) {
        return (
            <span data-strip-name="" title={name} className={className}>
                {text}
            </span>
        );
    }
    return (
        <button
            type="button"
            data-strip-name=""
            title={name}
            // A browser would read the `<wbr>` of `PadName` as a space.
            aria-label={name}
            aria-pressed={selected}
            aria-describedby={describedBy}
            onClick={onSelect}
            className={cn(
                'toaster-strip-name cursor-pointer focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid',
                !selected && 'hover:text-text-primary',
                className
            )}
        >
            {text}
        </button>
    );
};
