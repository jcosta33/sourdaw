import { type RefObject, useLayoutEffect } from 'react';

import { type ShowDevicePanelGenericPayload } from '../../events/WorkspaceEvents';

import { trackBlockedPress } from './trackBlockedPress';

type OpeningPointer = NonNullable<ShowDevicePanelGenericPayload['openingPointer']>;

function isOpeningPoint(event: PointerEvent, point: OpeningPointer): boolean {
    // Browsers can round the opening click to integer client coordinates.
    return Math.floor(event.clientX) === Math.floor(point.x) && Math.floor(event.clientY) === Math.floor(point.y);
}

function observeOpeningPointer(dialog: HTMLDivElement, openingPointer: OpeningPointer): () => void {
    const controller = new AbortController();
    const capture = { capture: true, signal: controller.signal };
    let armed = true;
    const isInDialog = (event: Event): boolean => event.target instanceof Node && dialog.contains(event.target);
    const blocked = trackBlockedPress(isInDialog, stopWhenIdle);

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
