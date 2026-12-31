import { useLayoutEffect, useRef } from 'react';

/**
 * Moves the focus once the next commit has drawn what it moves to. Ask only along with a change that renders
 * the caller again, or the move waits for a later render.
 */
export const useFocusAfterCommit = (): ((moveFocus: () => void) => void) => {
    const pendingRef = useRef<(() => void) | null>(null);

    useLayoutEffect(() => {
        const moveFocus = pendingRef.current;
        pendingRef.current = null;
        moveFocus?.();
    });

    return (moveFocus) => {
        pendingRef.current = moveFocus;
    };
};
