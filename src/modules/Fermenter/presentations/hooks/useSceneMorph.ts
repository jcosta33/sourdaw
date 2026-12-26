/**
 * Where the scene morph pad's dot stands, and what a drag or a key does to the sound. The place is not stored
 * in the patch, so it is null until the dot is first moved. It counts as applied only while the device still
 * sounds as the pad last wrote it.
 */
import { useRef, useState } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { type FermenterPatch } from '../../models/FermenterPatch';
import { fermenterStore, getFermenterState } from '../../stores/fermenterStore';
import { beginFermenterMorphGesture } from '../../useCases/beginFermenterMorphGesture';
import { fermenterPatchesSoundAlike } from '../../useCases/fermenterPatchesSoundAlike';
import { bilinearPatch } from '../../useCases/presetMorph/bilinearPatch';

import { useReleaseSpeech } from './useReleaseSpeech';

/** A place on the pad, each axis 0 to 1, `y` counted upwards. */
export type MorphPosition = { x: number; y: number };

/** The corners are top left, top right, bottom left, bottom right. */
export type MorphCorners = readonly [FermenterPatch, FermenterPatch, FermenterPatch, FermenterPatch];

const MIDDLE: MorphPosition = { x: 0.5, y: 0.5 };

/** A place the pad has written, and the patch that writing it left. */
type Written = {
    position: MorphPosition;
    patch: FermenterPatch;
    /** A held pointer is still writing, so the panel's patch may lag the place. */
    dragging: boolean;
};

type Drag = {
    morph: ReturnType<typeof beginFermenterMorphGesture>;
    /** What the pad had written by the press. */
    held: Written | null;
    /** Where the drag has put the dot, once it has moved the sound. */
    moved: MorphPosition | null;
};

type SceneMorph = {
    /** Whether the dot's place is in the sound. */
    applied: boolean;
    /** Where the dot is drawn. */
    at: MorphPosition;
    /** Where the last drag was released, while that is still to be said: until a press, a key or a second later. */
    released: MorphPosition | null;
    start: () => boolean;
    move: (x: number, y: number) => boolean;
    end: () => void;
    cancel: () => void;
    /** One key's move: applied even where the dot already stands. */
    set: (to: MorphPosition) => void;
};

export function useSceneMorph(deviceId: string, corners: MorphCorners): SceneMorph {
    const [written, setWritten] = useState<Written | null>(null);
    const [released, setReleased] = useReleaseSpeech<MorphPosition>();
    const dragRef = useRef<Drag | null>(null);
    const at = written?.position ?? MIDDLE;

    const patch = useStoreSelector(fermenterStore, (state) => state?.[deviceId]?.patch ?? null);
    const current = patch ?? getFermenterState(deviceId).patch;
    const applied = written !== null && (written.dragging || fermenterPatchesSoundAlike(current, written.patch));
    // A release is not said again for a mix that is no longer the sound.
    if (released !== null && !applied) {
        setReleased(null);
    }

    function begin(): Drag {
        return { morph: beginFermenterMorphGesture(deviceId), held: written, moved: null };
    }

    function apply(drag: Drag, to: MorphPosition, dragging: boolean): boolean {
        const [topLeft, topRight, bottomLeft, bottomRight] = corners;
        const morphed = bilinearPatch(topLeft, topRight, bottomLeft, bottomRight, to.x, 1 - to.y);
        morphed.name = 'Transform';
        if (!drag.morph.apply(morphed)) {
            return false;
        }
        drag.moved = to;
        setWritten({ position: to, patch: getFermenterState(deviceId).patch, dragging });
        return true;
    }

    function start(): boolean {
        // Nothing is said while a drag is live, so that a drag is spoken once.
        setReleased(null);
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
        return apply(drag, { x, y }, true);
    }

    function end(): void {
        const to = dragRef.current?.moved;
        dragRef.current = null;
        if (to) {
            setReleased(to);
            setWritten((last) => last && { ...last, dragging: false });
        }
    }

    function cancel(): void {
        const drag = dragRef.current;
        dragRef.current = null;
        if (drag) {
            setWritten(drag.held);
            drag.morph.revert();
        }
    }

    function set(to: MorphPosition): void {
        // The slider says a key's move itself.
        setReleased(null);
        apply(begin(), to, false);
    }

    return { applied, at, released, start, move, end, cancel, set };
}
