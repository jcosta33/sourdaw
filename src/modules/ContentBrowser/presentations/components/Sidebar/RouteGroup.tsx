import { type ReactElement, type ReactNode } from 'react';

import { DawBrowserGroupTitle, type DawBrowserGroupTitleTone } from '#/components/daw/DawBrowserGroupTitle';
import { cn } from '#/utils/Styles/cn';

/** A heading over its rows. Headings draw no rule; the gap alone sets the group apart. */
export function RouteGroup({
    heading,
    tone,
    className,
    cardGapClassName,
    children,
}: {
    heading: string;
    tone: DawBrowserGroupTitleTone;
    className?: string;
    cardGapClassName?: string;
    children: ReactNode;
}): ReactElement {
    return (
        <div role="group" aria-label={heading} className={cn('flex flex-col gap-[7px]', className)}>
            <DawBrowserGroupTitle tone={tone}>{heading}</DawBrowserGroupTitle>
            <div className={cn('flex flex-col', cardGapClassName)}>{children}</div>
        </div>
    );
}
