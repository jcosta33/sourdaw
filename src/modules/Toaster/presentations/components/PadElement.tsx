import { type ReactElement, useLayoutEffect, useRef } from 'react';

import { PAD_LIGHT_REST, putOutPadLight } from './padLight';

type PadElementProps = {
    index: number;
    out: boolean;
    /** The pad stands for a level of the chosen drum, as in 16 Levels. */
    isLevel: boolean;
};

/** The heating element of a pad: faintly lit at rest, out when muted, lit by a hit. */
export const PadElement = ({ index, out, isLevel }: PadElementProps): ReactElement => {
    const lightRef = useRef<HTMLSpanElement>(null);

    // A fade belongs to the drum that was struck: it ends when that drum goes out or the pad stands for another.
    useLayoutEffect(() => {
        const light = lightRef.current;
        return () => {
            if (light) {
                putOutPadLight(light);
            }
        };
    }, [out, isLevel]);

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
