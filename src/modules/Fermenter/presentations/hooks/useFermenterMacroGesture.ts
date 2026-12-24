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

/** One macro pad drag: both values preview until release, which writes them as one edit. */
export function useFermenterMacroGesture({ deviceId, patchOwner, patch }: UseFermenterMacroGestureInput) {
    const gestureRef = useRef<ReturnType<typeof beginFermenterMacroGesture>>(null);
    const [preview, setPreview] = useState<{ x: number; y: number } | null>(null);

    function cancel(): void {
        setPreview(null);
        gestureRef.current?.cancel();
        gestureRef.current = null;
    }

    // A replaced device or a competing edit ends the drag before it can write over them.
    useEffect(() => cancel, [deviceId, patchOwner, patch]);

    function start(): boolean {
        if (gestureRef.current) {
            return false;
        }
        gestureRef.current = beginFermenterMacroGesture(deviceId);
        return gestureRef.current !== null;
    }

    function move(x: number, y: number): boolean {
        if (!gestureRef.current?.preview(x, y)) {
            return false;
        }
        setPreview({ x, y });
        return true;
    }

    function commit(): void {
        gestureRef.current?.commit();
        gestureRef.current = null;
        setPreview(null);
    }

    let macros = patch.macros;
    if (preview) {
        const [, , ...rest] = patch.macros;
        macros = [preview.x, preview.y, ...rest];
    }

    const draggedMacros = preview ? PAD_MACROS : NO_MACROS;

    return { macros, draggedMacros, start, move, commit, cancel };
}
