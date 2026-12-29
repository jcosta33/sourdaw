import { type ReactElement, type ReactNode } from 'react';

/** The one recessed well of the transport's readouts. */
export const TransportReadoutWell = ({ children }: { children: ReactNode }): ReactElement => (
    <div className="daw-recess flex h-9 shrink-0 items-center gap-[18px] rounded-sm px-3.5 text-lit">{children}</div>
);
