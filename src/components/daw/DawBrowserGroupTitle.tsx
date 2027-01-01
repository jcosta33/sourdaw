import { type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

const TONE_CLASS_NAMES = {
    plain: 'text-[var(--color-browser-row-meta)]',
    'play-dough': 'text-[var(--color-browser-heading-play-dough)]',
} as const;

export type DawBrowserGroupTitleTone = keyof typeof TONE_CLASS_NAMES;

type DawBrowserGroupTitleProps = ClosedProps<{
    tone: DawBrowserGroupTitleTone;
    /** How many rows the group holds, at the right edge where the rows put their counts. */
    count?: number;
    children: string;
}>;

/** The title over a group of browser rows. */
export const DawBrowserGroupTitle = ({ tone, count, children }: DawBrowserGroupTitleProps): ReactElement => {
    const className = cn('px-1 pt-0.5 pb-[3px] text-[11px] leading-[1.3] tracking-[0.01em]', TONE_CLASS_NAMES[tone]);

    if (count === undefined) {
        return <div className={className}>{children}</div>;
    }

    return (
        <div className={cn(className, 'flex justify-between gap-3 pr-2.5')}>
            <span>{children}</span>
            <span className="tabular-nums">{count}</span>
        </div>
    );
};
