/**
 * Where the scene morph pad's dot stands, and what a drag does to the sound. The place is not stored in the
 * patch, so it is null until the dot is first moved.
 */
import { useRef, useState } from 'react';

import { type FermenterPatch } from '../../models/FermenterPatch';
import { beginFermenterMorphGesture } from '../../useCases/beginFermenterMorphGesture';
import { bilinearPatch } from '../../useCases/presetMorph/bilinearPatch';

/** A place on the pad, each axis 0 to 1, `y` counted upwards. */
export type MorphPosition = { x: number; y: number };

const MIDDLE: MorphPosition = { x: 0.5, y: 0.5 };

type Drag = {
    morph: ReturnType<typeof beginFermenterMorphGesture>;
    /** Where the dot stood at the press. */
    held: MorphPosition | null;
    moved: boolean;
};

type SceneMorph = {
    position: MorphPosition | null;
    /** Where the dot is drawn. */
    at: MorphPosition;
    start: () => boolean;
    move: (x: number, y: number) => boolean;
    end: () => void;
    cancel: () => void;
};

/** The corners are top left, top right, bottom left, bottom right. */
export type MorphCorners = readonly [FermenterPatch, FermenterPatch, FermenterPatch, FermenterPatch];

export function useSceneMorph(deviceId: string, corners: MorphCorners): SceneMorph {
    const [position, setPosition] = useState<MorphPosition | null>(null);
    const dragRef = useRef<Drag | null>(null);
    const at = position ?? MIDDLE;

    function start(): boolean {
        dragRef.current = { morph: beginFermenterMorphGesture(deviceId), held: position, moved: false };
        return true;
    }

    function move(x: number, y: number): boolean {
        const drag = dragRef.current;
        if (!drag) {
            return false;
        }
        // A press that takes hold of the dot leaves the sound as it is until the pointer moves.
        if (!drag.moved && x === at.x && y === at.y) {
            return true;
        }
        const [topLeft, topRight, bottomLeft, bottomRight] = corners;
        const morphed = bilinearPatch(topLeft, topRight, bottomLeft, bottomRight, x, 1 - y);
        morphed.name = 'Transform';
        if (!drag.morph.apply(morphed)) {
            return false;
        }
        drag.moved = true;
        setPosition({ x, y });
        return true;
    }

    function end(): void {
        dragRef.current = null;
    }

    function cancel(): void {
        const drag = dragRef.current;
        dragRef.current = null;
        if (drag) {
            setPosition(drag.held);
            drag.morph.revert();
        }
    }

    return { position, at, start, move, end, cancel };
}
