import { act, fireEvent } from '@testing-library/react';

/**
 * A mouse press and release as a browser performs them: the mouse down focuses what it lands on
 * unless it is prevented, which `fireEvent` alone never does.
 */
export function pressWithMouse(target: HTMLElement, init: MouseEventInit = {}): void {
    const press = { button: 0, ...init };
    fireEvent.pointerDown(target, { pointerType: 'mouse', pointerId: 1, ...press });
    if (fireEvent.mouseDown(target, press)) {
        act(() => target.focus());
    }
    fireEvent.pointerUp(target, { pointerType: 'mouse', pointerId: 1, ...press });
    fireEvent.mouseUp(target, press);
}

/** A press on the page beside everything, which takes the focus off whatever holds it. */
export function pressOutside(): void {
    fireEvent.pointerDown(document.body, { pointerType: 'mouse', pointerId: 1, button: 0 });
    const isAllowed = fireEvent.mouseDown(document.body, { button: 0 });
    const focused = document.activeElement;
    if (isAllowed && focused instanceof HTMLElement) {
        act(() => focused.blur());
    }
    fireEvent.mouseUp(document.body, { button: 0 });
}
