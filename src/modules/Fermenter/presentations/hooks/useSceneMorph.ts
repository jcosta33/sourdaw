/**
 * Where the scene morph pad's dot stands, and what a drag or a key does to the sound. The place is not stored
 * in the patch, so it is null until the dot is first moved.
 */
import { useRef, useState } from 'react';

import { type FermenterPatch } from '../../models/FermenterPatch';
import { beginFermenterMorphGesture } from '../../useCases/beginFermenterMorphGesture';
import { bilinearPatch } from '../../useCases/presetMorph/bilinearPatch';

/** A place on the pad, each axis 0 to 1, `y` counted upwards. */
export type MorphPosition = { x: number; y: number };

/** The corners are top left, top right, bottom left, bottom right. */
export type MorphCorners = readonly [FermenterPatch, FermenterPatch, FermenterPatch, FermenterPatch];

const MIDDLE: MorphPosition = { x: 0.5, y: 0.5 };

type Drag = {
    morph: ReturnType<typeof beginFermenterMorphGesture>;
    /** Where the dot stood at the press. */
    held: MorphPosition | null;
    /** Where the drag has put the dot, once it has moved the sound. */
    moved: MorphPosition | null;
};

type SceneMorph = {
    position: MorphPosition | null;
    /** Where the dot is drawn. */
    at: MorphPosition;
    /** Where the last drag was released, until a key moves the dot again. */
    released: MorphPosition | null;
    start: () => boolean;
    move: (x: number, y: number) => boolean;
    end: () => void;
    cancel: () => void;
    /** One key's move: applied even where the dot already stands. */
    set: (to: MorphPosition) => void;
};

export function useSceneMorph(deviceId: string, corners: MorphCorners): SceneMorph {
    const [position, setPosition] = useState<MorphPosition | null>(null);
    const [released, setReleased] = useState<MorphPosition | null>(null);
    const dragRef = useRef<Drag | null>(null);
    const at = position ?? MIDDLE;

    function begin(): Drag {
        return { morph: beginFermenterMorphGesture(deviceId), held: position, moved: null };
    }

    function apply(drag: Drag, to: MorphPosition): boolean {
        const [topLeft, topRight, bottomLeft, bottomRight] = corners;
        const morphed = bilinearPatch(topLeft, topRight, bottomLeft, bottomRight, to.x, 1 - to.y);
        morphed.name = 'Transform';
        if (!drag.morph.apply(morphed)) {
            return false;
        }
        drag.moved = to;
        setPosition(to);
        return true;
    }

    function start(): boolean {
        dragRef.current = begin();
        return true;
    }

    function move(x: number, y: number): boolean {
        const drag = dragRef.current;
        if (!drag) {
            return false;
        }
        // A press that takes hold of the dot leaves the sound as it is until the pointer moves.
        if (drag.moved === null && x === at.x && y === at.y) {
            return true;
        }
        return apply(drag, { x, y });
    }

    function end(): void {
        const to = dragRef.current?.moved;
        dragRef.current = null;
        if (to) {
            setReleased(to);
        }
    }

    function cancel(): void {
        const drag = dragRef.current;
        dragRef.current = null;
        if (drag) {
            setPosition(drag.held);
            drag.morph.revert();
        }
    }

    function set(to: MorphPosition): void {
        // The slider says a key's move itself.
        setReleased(null);
        apply(begin(), to);
    }

    return { position, at, released, start, move, end, cancel, set };
}
