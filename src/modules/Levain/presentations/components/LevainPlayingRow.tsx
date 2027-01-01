import { type ReactElement, type ReactNode, useId } from 'react';

import { cn } from '#/utils/Styles/cn';

/** One row of the Playing tab: its controls on the left and, beside them, the screen that pictures them. */
export function LevainPlayingRow({
    name,
    partClassName,
    screen,
    children,
}: {
    name: string;
    partClassName: string;
    screen: ReactNode;
    children: ReactNode;
}): ReactElement {
    const headingId = useId();
    return (
        <section
            aria-labelledby={headingId}
            className={cn(
                'grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-3 @min-[56rem]/levain:grid-cols-[412px_minmax(0,732px)]',
                partClassName
            )}
        >
            <div className="flex max-w-[412px] min-w-0 flex-col gap-3 @min-[56rem]/levain:h-[174px]">
                <h3 id={headingId} className="h-[18px] text-[13px] leading-[18px] font-medium text-text-primary">
                    {name}
                </h3>
                <div className="mt-auto flex min-h-[113px] flex-wrap items-end justify-between gap-y-3">{children}</div>
            </div>
            {screen}
        </section>
    );
}
