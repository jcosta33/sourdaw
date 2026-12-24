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
    const className = cn(
        'flex h-10 w-full shrink-0 items-start justify-center px-[3px] text-center text-[11px] leading-[13px]',
        selected ? 'text-(--pad-text)' : 'text-text-tertiary'
    );
    // Three lines, breaking between words; only a word wider than the strip is broken inside.
    const text = <span className="line-clamp-3 min-w-0 wrap-break-word">{name}</span>;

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
                'toaster-strip-name cursor-pointer rounded-micro focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid',
                !selected && 'hover:text-text-primary',
                className
            )}
        >
            {text}
        </button>
    );
};
