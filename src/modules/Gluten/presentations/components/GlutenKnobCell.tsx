import { type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';

/** One width for every small knob, so that a longer value moves nothing. */
export const GlutenKnobCell = ({ children }: { children: ReactNode }): ReactElement => (
    <div className="flex w-14 shrink-0 justify-center">{children}</div>
);

/** Puts a key's middle on the middle of the small knob beside it. */
export const GlutenKeyPlace = ({ className, children }: { className?: string; children: ReactNode }): ReactElement => (
    <div className={cn('mt-[5px]', className)}>{children}</div>
);
