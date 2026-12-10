import { type RefObject, useLayoutEffect } from 'react';

import { type ShowDevicePanelGenericPayload } from '../../events/WorkspaceEvents';

type OpeningPointer = NonNullable<ShowDevicePanelGenericPayload['openingPointer']>;

function isOpeningPoint(event: PointerEvent, point: OpeningPointer): boolean {
    // Browsers can round the opening click to integer client coordinates.
    return Math.floor(event.clientX) === Math.floor(point.x) && Math.floor(event.clientY) === Math.floor(point.y);
}

function suppress(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
}

function trackBlockedPress(dialog: HTMLDivElement, onDrained: () => void) {
    let press: { pointerId: number; released: boolean } | null = null;
    let clickTarget: EventTarget | null = null;

    const isInDialog = (event: Event): boolean => event.target instanceof Node && dialog.contains(event.target);
    const isPending = (): boolean => press !== null || clickTarget !== null;

    function clearForPrimaryPress(event: PointerEvent): void {
        clickTarget = null;
        if (press?.released || press?.pointerId === event.pointerId) {
            press = null;
        }
    }

    function block(event: PointerEvent): void {
        if (isInDialog(event)) {
            press = { pointerId: event.pointerId, released: false };
            suppress(event);
        }
    }

    function pointerUp(event: PointerEvent): void {
        if (event.isTrusted && press?.pointerId === event.pointerId) {
            press.released = true;
            if (event.button === 0 && isInDialog(event)) {
                suppress(event);
            }
        }
    }

    function pointerCancel(event: PointerEvent): void {
        if (event.isTrusted && press?.pointerId === event.pointerId) {
            press = null;
            onDrained();
        }
    }

    // Canceling pointerdown stops compatibility mouse events, but a native click can still follow.
    function click(event: MouseEvent): void {
        if (!event.isTrusted || event.detail === 0 || event.button !== 0 || !press) {
            return;
        }
        if (event instanceof PointerEvent ? event.pointerId !== press.pointerId : !press.released) {
            return;
        }
        press = null;
        if (isInDialog(event)) {
            if (event.detail > 1) {
                clickTarget = event.target;
            }
            suppress(event);
        }
        if (!isPending()) {
            onDrained();
        }
    }

    function doubleClick(event: MouseEvent): void {
        if (!event.isTrusted || clickTarget === null || event.target !== clickTarget) {
            return;
        }
        clickTarget = null;
        if (isInDialog(event)) {
            suppress(event);
        }
        onDrained();
    }

    return { clearForPrimaryPress, block, isPending, pointerUp, pointerCancel, click, doubleClick };
}

function observeOpeningPointer(dialog: HTMLDivElement, openingPointer: OpeningPointer): () => void {
    const controller = new AbortController();
    const capture = { capture: true, signal: controller.signal };
    let armed = true;
    const blocked = trackBlockedPress(dialog, stopWhenIdle);

    function stopWhenIdle(): void {
        if (!armed && !blocked.isPending()) {
            controller.abort();
        }
    }

    function disarm(): void {
        armed = false;
        window.removeEventListener('pointermove', pointerMove, true);
        stopWhenIdle();
    }

    const matchesOpeningPointer = (event: PointerEvent): boolean =>
        !openingPointer.pointerType || event.pointerType === openingPointer.pointerType;

    function pointerMove(event: PointerEvent): void {
        if (
            armed &&
            event.isTrusted &&
            event.isPrimary &&
            matchesOpeningPointer(event) &&
            !isOpeningPoint(event, openingPointer)
        ) {
            disarm();
        }
    }

    function pointerDown(event: PointerEvent): void {
        if (!event.isTrusted || !event.isPrimary || event.button !== 0) {
            return;
        }
        blocked.clearForPrimaryPress(event);
        if (!armed || !matchesOpeningPointer(event) || !isOpeningPoint(event, openingPointer)) {
            disarm();
            return;
        }
        blocked.block(event);
    }

    window.addEventListener('pointermove', pointerMove, capture);
    window.addEventListener('pointerdown', pointerDown, capture);
    window.addEventListener('pointerup', blocked.pointerUp, capture);
    window.addEventListener('pointercancel', blocked.pointerCancel, capture);
    window.addEventListener('click', blocked.click, capture);
    window.addEventListener('dblclick', blocked.doubleClick, capture);
    window.addEventListener('blur', () => controller.abort(), { signal: controller.signal });
    return () => controller.abort();
}

/** A stationary repeat at the opener belongs to the opening gesture, even when the editor covers it. */
export function useOpeningPointerAdmission(
    dialogRef: RefObject<HTMLDivElement | null>,
    openingPointer: OpeningPointer | undefined
): void {
    useLayoutEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog || !openingPointer) {
            return undefined;
        }
        return observeOpeningPointer(dialog, openingPointer);
    }, [dialogRef, openingPointer]);
}
