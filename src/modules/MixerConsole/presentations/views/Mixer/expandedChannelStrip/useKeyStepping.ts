import { type KeyboardEvent, useEffect, useRef, useState } from 'react';

import { registerActiveKeyboardGesture } from '#/utils/UI/activeKeyboardGesture';

type KeyStepping = {
    isStepping: boolean;
    onKeyDown: (event: KeyboardEvent) => void;
    onKeyUp: (event: KeyboardEvent) => boolean;
    onBlur: () => void;
    onPointerDown: () => void;
};

/**
 * Whether a key is stepping the control inside: from a key it takes until that key is let go or focus leaves.
 * Each repeat commits on its own, so the commit alone leaves a gap between two of them.
 */
export function useKeyStepping(): KeyStepping {
    const [isStepping, setIsStepping] = useState(false);
    const heldKeysRef = useRef<Set<string>>(new Set());

    useEffect(() => {
        const unregister = registerActiveKeyboardGesture(() => {
            heldKeysRef.current.clear();
            setIsStepping(false);
        });
        const handleWindowBlur = (): void => {
            heldKeysRef.current.clear();
            setIsStepping(false);
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                heldKeysRef.current.clear();
                setIsStepping(false);
            }
        };

        window.addEventListener('blur', handleWindowBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            unregister();
            window.removeEventListener('blur', handleWindowBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    return {
        isStepping,
        onKeyDown: (event) => {
            // The fader and the knob claim the keys that step them.
            if (event.defaultPrevented) {
                if (event.repeat && !heldKeysRef.current.has(event.key)) {
                    return;
                }
                heldKeysRef.current.add(event.key);
                setIsStepping(true);
                return;
            }
            if (event.key !== 'Shift' && heldKeysRef.current.size > 0) {
                heldKeysRef.current.clear();
                setIsStepping(false);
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
        onPointerDown: () => {
            heldKeysRef.current.clear();
            setIsStepping(false);
        },
    };
}
