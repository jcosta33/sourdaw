import { type ReactElement, type ReactNode } from 'react';

/** One width for every small knob, so that a longer value moves nothing. */
export const GlutenKnobCell = ({ children }: { children: ReactNode }): ReactElement => (
    <div className="grid w-14 shrink-0">{children}</div>
);

/** Puts a key's middle on the middle of the small knob beside it. */
export const GlutenKeyPlace = ({ children }: { children: ReactNode }): ReactElement => (
    <div className="mt-[5px]">{children}</div>
);
