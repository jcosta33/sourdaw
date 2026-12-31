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
    children: string;
}>;

/** The title over a group of browser rows. */
export const DawBrowserGroupTitle = ({ tone, children }: DawBrowserGroupTitleProps): ReactElement => (
    <div className={cn('px-1 pt-0.5 pb-[3px] text-[11px] leading-[1.3] tracking-[0.01em]', TONE_CLASS_NAMES[tone])}>
        {children}
    </div>
);
