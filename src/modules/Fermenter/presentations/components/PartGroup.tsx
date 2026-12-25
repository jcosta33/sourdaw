/**
 * A named group of controls in a tab's row, and the groove between two of them.
 */
import { type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';

import { PartName } from './PartName';

type PartGroupProps = {
    name: string;
    className: string;
    children: ReactNode;
};

export const PartGroup = ({ name, className, children }: PartGroupProps): ReactElement => (
    <div role="group" aria-label={name} className={cn('flex min-w-0 flex-col gap-[11px]', className)}>
        <PartName>{name}</PartName>
        {children}
    </div>
);

/** A line between two groups: level while one stands above the other, upright once they stand side by side. */
export const PartGroove = ({ className }: { className: string }): ReactElement => (
    <div aria-hidden="true" className={cn('daw-groove-x h-0.5', className)} />
);
