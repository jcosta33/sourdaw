import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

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
        '-mt-0.5 flex h-[42px] w-[calc(100%-2px)] shrink-0 items-start justify-center rounded-micro px-px pt-0.5 text-center text-[11px] leading-[13px]',
        selected ? 'bg-choice-fill font-[450] text-choice' : 'text-text-tertiary'
    );
    // Three lines, breaking between words. A word wider than the strip is hyphenated, or broken where it
    // falls if the system has no dictionary. Short words stay whole.
    const text = (
        <span className="line-clamp-3 min-w-0 wrap-break-word hyphens-auto [hyphenate-limit-chars:6_3_3]">{name}</span>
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
