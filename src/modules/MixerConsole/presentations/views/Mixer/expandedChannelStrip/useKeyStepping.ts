import { type KeyboardEvent, useRef, useState } from 'react';

type KeyStepping = {
    isStepping: boolean;
    onKeyDown: (event: KeyboardEvent) => void;
    onKeyUp: (event: KeyboardEvent) => boolean;
    onBlur: () => void;
};

/**
 * Whether a key is stepping the control inside: from a key it takes until that key is let go or focus leaves.
 * Each repeat commits on its own, so the commit alone leaves a gap between two of them.
 */
export function useKeyStepping(): KeyStepping {
    const [isStepping, setIsStepping] = useState(false);
    const heldKeysRef = useRef<Set<string>>(new Set());

    return {
        isStepping,
        onKeyDown: (event) => {
            // The fader and the knob claim the keys that step them.
            if (event.defaultPrevented) {
                heldKeysRef.current.add(event.key);
                setIsStepping(true);
            }
        },
        onKeyUp: (event) => {
            // Letting go of the fine-step key leaves the arrow held.
            if (event.key === 'Shift') {
                return false;
            }
            if (!heldKeysRef.current.delete(event.key)) {
                return false;
            }
            if (heldKeysRef.current.size === 0) {
                setIsStepping(false);
                return true;
            }
            return false;
        },
        onBlur: () => {
            heldKeysRef.current.clear();
            setIsStepping(false);
        },
    };
}
