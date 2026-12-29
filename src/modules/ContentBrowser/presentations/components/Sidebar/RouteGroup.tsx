import { type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';

/** A heading over its rows. Headings draw no rule; the gap alone sets the group apart. */
export function RouteGroup({
    heading,
    headingClassName,
    cardGapClassName,
    children,
}: {
    heading: string;
    headingClassName: string;
    cardGapClassName: string;
    children: ReactNode;
}): ReactElement {
    return (
        <div role="group" aria-label={heading} className="flex flex-col gap-[7px]">
            <div className={cn('px-1 pt-0.5 pb-[3px] text-[11px] leading-[1.3] tracking-[0.01em]', headingClassName)}>
                {heading}
            </div>
            <div className={cn('flex flex-col', cardGapClassName)}>{children}</div>
        </div>
    );
}
