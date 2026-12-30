import { type PointerEvent } from 'react';

export type ScreenPointer = {
    x: number;
    y: number;
    width: number;
    height: number;
};

/** The pointer and the size of the element it is over, in CSS pixels. Null while the element covers no area. */
export function readScreenPointer(event: PointerEvent<Element>): ScreenPointer | null {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
        return null;
    }
    return { x: event.clientX - rect.left, y: event.clientY - rect.top, width: rect.width, height: rect.height };
}
