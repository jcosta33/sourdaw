import { type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';

/**
 * A row of groups with a divider and 18px on each side of it between two neighbours, wrapping group by group.
 * Every group carries the divider on its left, and the row is pulled left by that room and clips it, so a
 * group that starts a line shows none. The 2px of padding keeps a focus ring at the edge from being clipped.
 */
export const GlutenDividedRow = ({ children }: { children: ReactNode }): ReactElement => (
    <div className="-m-0.5 min-w-0 overflow-hidden p-0.5">
        <div className="-ml-[38px] flex flex-wrap items-end gap-y-3.5">{children}</div>
    </div>
);

export const GlutenDividedGroup = ({
    name,
    className,
    children,
}: {
    /** Names the group, where what stands in it doesn't name itself. */
    name?: string;
    className?: string;
    children: ReactNode;
}): ReactElement => (
    <div
        role={name === undefined ? undefined : 'group'}
        aria-label={name}
        className={cn('relative ml-[38px] min-w-0', className)}
    >
        <div aria-hidden="true" className="daw-groove-y absolute inset-y-0 -left-5 w-0.5" />
        {children}
    </div>
);
