import { type PointerEvent } from 'react';

type ScreenPointer = {
    x: number;
    y: number;
    width: number;
    height: number;
};

/** The margin around a plot of points: the radius of the largest point and its edge. */
export const POINT_INSET_PX = 5;

/**
 * The pointer's place in, and the size of, the element it is over less `inset` on every side, in CSS pixels.
 * Null while that covers no area.
 */
export function readScreenPointer(event: PointerEvent<Element>, inset = 0): ScreenPointer | null {
    const rect = event.currentTarget.getBoundingClientRect();
    const width = rect.width - inset * 2;
    const height = rect.height - inset * 2;
    if (width <= 0 || height <= 0) {
        return null;
    }
    return { x: event.clientX - rect.left - inset, y: event.clientY - rect.top - inset, width, height };
}
