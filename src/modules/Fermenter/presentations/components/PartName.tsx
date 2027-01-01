import { type ReactElement } from 'react';

/** The name over a group of controls on the Oscillator tab. */
export const PartName = ({ children }: { children: string }): ReactElement => (
    <h3 className="text-xs font-medium leading-4 text-text-primary">{children}</h3>
);
