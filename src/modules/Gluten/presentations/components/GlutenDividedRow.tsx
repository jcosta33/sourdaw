import { type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';

/**
 * A row of groups with a divider and 18px on each side of it between two neighbours, wrapping group by group.
 * Every group carries the divider on its left, and the row is pulled left by that room and clips it, so a
 * group that starts a line shows none. The padding keeps a focus ring at the edge from being clipped: 2px,
 * and 1px on the right, where the workspace may have no more than that before its own edge.
 */
export const GlutenDividedRow = ({ children }: { children: ReactNode }): ReactElement => (
    <div className="-my-0.5 -mr-px -ml-0.5 min-w-0 overflow-hidden py-0.5 pr-px pl-0.5">
        <div className="-ml-[38px] flex flex-wrap items-end gap-y-3.5">{children}</div>
    </div>
);

/** How a group is named, where what stands in it doesn't name itself: by words of its own, or by a printed one. */
type GroupName =
    | { name?: string; labelledBy?: never }
    | {
          name?: never;
          /** The id of the heading the group prints. */
          labelledBy: string;
      };

export const GlutenDividedGroup = ({
    name,
    labelledBy,
    className,
    children,
}: GroupName & {
    className?: string;
    children: ReactNode;
}): ReactElement => (
    <div
        role={name === undefined && labelledBy === undefined ? undefined : 'group'}
        aria-label={name}
        aria-labelledby={labelledBy}
        className={cn('relative ml-[38px] min-w-0', className)}
    >
        <div aria-hidden="true" className="daw-groove-y absolute inset-y-0 -left-5 w-0.5" />
        {children}
    </div>
);
