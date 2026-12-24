import { type ReactElement } from 'react';

import { PAD_LIGHT_REST } from './padLight';

type PadElementProps = {
    index: number;
    out: boolean;
};

/** The heating element of a pad: barely there at rest, out when muted, lit by a hit. */
export const PadElement = ({ index, out }: PadElementProps): ReactElement => (
    <span
        aria-hidden="true"
        data-pad-light={index}
        className="toaster-pad-light pointer-events-none absolute inset-0"
        style={{ opacity: out ? 0 : PAD_LIGHT_REST }}
    />
);
