import { type ReactElement, useLayoutEffect, useRef } from 'react';

import { PAD_LIGHT_REST, putOutPadLight } from './padLight';

type PadElementProps = {
    index: number;
    out: boolean;
};

/** The heating element of a pad: faintly lit at rest, out when muted, lit by a hit. */
export const PadElement = ({ index, out }: PadElementProps): ReactElement => {
    const lightRef = useRef<HTMLSpanElement>(null);

    useLayoutEffect(() => {
        if (out && lightRef.current) {
            putOutPadLight(lightRef.current);
        }
    }, [out]);

    return (
        <>
            {out ? null : (
                <span
                    aria-hidden="true"
                    data-pad-rest=""
                    className="toaster-pad-element toaster-pad-rest pointer-events-none absolute inset-0"
                />
            )}
            <span
                ref={lightRef}
                aria-hidden="true"
                data-pad-light={index}
                className="toaster-pad-element toaster-pad-light pointer-events-none absolute inset-0"
                style={{ opacity: out ? 0 : PAD_LIGHT_REST }}
            />
        </>
    );
};
