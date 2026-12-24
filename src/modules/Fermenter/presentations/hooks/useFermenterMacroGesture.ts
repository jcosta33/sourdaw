import { useEffect, useRef, useState } from 'react';

import { notifyUser } from '#/utils/Notification/notifyUser';

import { type FermenterPatch } from '../../models/FermenterPatch';
import { beginFermenterMacroGesture } from '../../useCases/beginFermenterMacroGesture';

type UseFermenterMacroGestureInput = {
    deviceId: string;
    patchOwner: string | null;
    patch: FermenterPatch;
};

/** Marks the patch the panel is about to write as its own; the returned function reports how that write ended. */
type ClaimLocalWrite = (next: FermenterPatch) => (committed: boolean) => void;

/** The macros the pad's two axes move. */
const PAD_MACROS: readonly number[] = [0, 1];
const NO_MACROS: readonly number[] = [];

/** One macro pad drag: both values preview until release, which writes them as one edit. */
export function useFermenterMacroGesture({ deviceId, patchOwner, patch }: UseFermenterMacroGestureInput) {
    const gestureRef = useRef<ReturnType<typeof beginFermenterMacroGesture>>(null);
    const pendingRef = useRef(false);
    const [preview, setPreview] = useState<{ x: number; y: number } | null>(null);

    function cancel(): void {
        setPreview(null);
        gestureRef.current?.cancel();
        gestureRef.current = null;
    }

    // A replaced device or a competing edit ends the drag before it can write over them.
    useEffect(() => cancel, [deviceId, patchOwner, patch]);

    function start(): boolean {
        if (pendingRef.current || gestureRef.current) {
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

    async function commit(claimLocalWrite: ClaimLocalWrite): Promise<void> {
        const gesture = gestureRef.current;
        if (!gesture) {
            return;
        }
        gestureRef.current = null;
        pendingRef.current = true;

        let settleLocalWrite: (committed: boolean) => void = () => undefined;
        let committed = false;
        try {
            committed = await gesture.commit((next) => {
                settleLocalWrite = claimLocalWrite(next);
            });
        } catch (error) {
            notifyUser(error instanceof Error ? error.message : 'Fermenter macro pad change failed', 'error');
        } finally {
            settleLocalWrite(committed);
            pendingRef.current = false;
            setPreview(null);
        }
    }

    let macros = patch.macros;
    if (preview) {
        const [, , ...rest] = patch.macros;
        macros = [preview.x, preview.y, ...rest];
    }

    const draggedMacros = preview ? PAD_MACROS : NO_MACROS;

    return { macros, draggedMacros, start, move, commit, cancel };
}
