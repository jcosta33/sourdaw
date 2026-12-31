import { type ReactElement, type ReactNode, useId } from 'react';

import { cn } from '#/utils/Styles/cn';

import { LEVAIN_PART_CLASS_NAMES } from '../helpers/levainPartColours';

/** Each group of the strip and the part whose colour its knobs take. */
const GROUP_PARTS = {
    Play: 'main',
    Shape: 'shape',
    Mics: 'main',
    Output: 'main',
} as const;

/**
 * The strip under the hall: its groups stand side by side with a divider between two neighbours, and wrap group
 * by group. Every group carries the divider on its left, and the row is pulled left by that room and clips it,
 * so a group that starts a line shows none.
 */
export const LevainStrip = ({ children }: { children: ReactNode }): ReactElement => (
    <div className="-mx-0.5 overflow-hidden px-0.5 pt-3.5 pb-[9px]">
        <div className="-ml-11 flex flex-wrap items-start">{children}</div>
    </div>
);

export const LevainStripGroup = ({
    name,
    aside,
    children,
}: {
    name: keyof typeof GROUP_PARTS;
    /** Stands beside the heading. */
    aside?: ReactNode;
    children: ReactNode;
}): ReactElement => {
    const headingId = useId();
    return (
        <section
            aria-labelledby={headingId}
            className={cn('relative ml-11 min-h-[158px] min-w-0', LEVAIN_PART_CLASS_NAMES[GROUP_PARTS[name]])}
        >
            <div aria-hidden="true" className="daw-groove-y absolute inset-y-0 -left-[23px] w-0.5" />
            <div className="mb-3 flex h-[18px] items-center gap-2">
                <h3 id={headingId} className="text-[13px] font-medium text-text-primary">
                    {name}
                </h3>
                {aside}
            </div>
            <div className="flex min-h-[113px] flex-wrap items-end">{children}</div>
        </section>
    );
};
