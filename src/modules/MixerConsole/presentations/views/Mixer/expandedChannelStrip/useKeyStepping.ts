import { type KeyboardEvent, useState } from 'react';

type KeyStepping = {
    isStepping: boolean;
    onKeyDown: (event: KeyboardEvent) => void;
    onKeyUp: (event: KeyboardEvent) => void;
    onBlur: () => void;
};

/**
 * Whether a key is stepping the control inside: from a key it takes until that key is let go or focus leaves.
 * Each repeat commits on its own, so the commit alone leaves a gap between two of them.
 */
export function useKeyStepping(): KeyStepping {
    const [isStepping, setIsStepping] = useState(false);
    return {
        isStepping,
        onKeyDown: (event) => {
            // The fader and the knob claim the keys that step them.
            if (event.defaultPrevented) {
                setIsStepping(true);
            }
        },
        onKeyUp: (event) => {
            // Letting go of the fine-step key leaves the arrow held.
            if (event.key !== 'Shift') {
                setIsStepping(false);
            }
        },
        onBlur: () => setIsStepping(false),
    };
}
