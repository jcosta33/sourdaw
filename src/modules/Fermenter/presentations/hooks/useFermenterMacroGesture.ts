import { useEffect, useRef, useState } from 'react';

import { type FermenterPatch } from '../../models/FermenterPatch';
import { beginFermenterMacroGesture } from '../../useCases/beginFermenterMacroGesture';

type UseFermenterMacroGestureInput = {
    deviceId: string;
    patchOwner: string | null;
    patch: FermenterPatch;
};

/** The macros the pad's two axes move. */
const PAD_MACROS: readonly number[] = [0, 1];
const NO_MACROS: readonly number[] = [];

/** One macro pad drag: its samples write the project until release, without making undo steps. */
export function useFermenterMacroGesture({ deviceId, patchOwner, patch }: UseFermenterMacroGestureInput) {
    const gestureRef = useRef<ReturnType<typeof beginFermenterMacroGesture>>(null);
    const [dragging, setDragging] = useState(false);

    function cancel(): void {
        gestureRef.current?.cancel();
        gestureRef.current = null;
        setDragging(false);
    }

    // A replaced device or project ends the drag before it can write over them. Its samples
    // change the patch continuously, so a patch value must not end it.
    useEffect(
        () => () => {
            gestureRef.current?.cancel();
            gestureRef.current = null;
            setDragging(false);
        },
        [deviceId, patchOwner]
    );

    function start(): boolean {
        if (gestureRef.current) {
            return false;
        }
        gestureRef.current = beginFermenterMacroGesture(deviceId);
        if (!gestureRef.current) {
            return false;
        }
        setDragging(true);
        return true;
    }

    function move(x: number, y: number): boolean {
        return gestureRef.current?.preview(x, y) ?? false;
    }

    function commit(): void {
        gestureRef.current?.commit();
        gestureRef.current = null;
        setDragging(false);
    }

    return {
        macros: patch.macros,
        draggedMacros: dragging ? PAD_MACROS : NO_MACROS,
        start,
        move,
        commit,
        cancel,
    };
}
