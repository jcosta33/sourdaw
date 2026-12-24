import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

/** A name beside its value. A value that runs with the meters takes a fixed width, so it moves nothing. */
export const GlutenReadout = ({
    name,
    value,
    valueClassName,
}: {
    name: string;
    value: string;
    valueClassName?: string;
}): ReactElement => (
    <div className="flex min-w-0 items-center gap-2 whitespace-nowrap">
        <span className="text-[11px] text-text-tertiary">{name}</span>
        <span className={cn('font-mono text-xs tabular-nums text-text-primary', valueClassName)}>{value}</span>
    </div>
);
