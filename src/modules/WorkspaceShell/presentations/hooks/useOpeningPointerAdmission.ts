import { type RefObject, useLayoutEffect } from 'react';

import { type ShowDevicePanelGenericPayload } from '../../events/WorkspaceEvents';

type OpeningPointer = NonNullable<ShowDevicePanelGenericPayload['openingPointer']>;

function isOpeningPoint(event: PointerEvent, point: OpeningPointer): boolean {
    // Browsers can round the opening click to integer client coordinates.
    return Math.floor(event.clientX) === Math.floor(point.x) && Math.floor(event.clientY) === Math.floor(point.y);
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
        const controller = new AbortController();
        const capture = { capture: true, signal: controller.signal };
        let armed = true;
        let blockedPress: { pointerId: number; released: boolean } | null = null;
        let blockedClickTarget: EventTarget | null = null;

        const isInDialog = (event: Event): boolean => event.target instanceof Node && dialog.contains(event.target);
        const suppress = (event: Event): void => {
            event.preventDefault();
            event.stopPropagation();
        };
        const matchesOpeningPointer = (event: PointerEvent): boolean =>
            !openingPointer.pointerType || event.pointerType === openingPointer.pointerType;

        function stopWhenIdle(): void {
            if (!armed && !blockedPress && blockedClickTarget === null) {
                controller.abort();
            }
        }

        function disarm(): void {
            armed = false;
            window.removeEventListener('pointermove', pointerMove, true);
            stopWhenIdle();
        }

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
            blockedClickTarget = null;
            if (blockedPress?.released || blockedPress?.pointerId === event.pointerId) {
                blockedPress = null;
            }
            if (!armed || !matchesOpeningPointer(event) || !isOpeningPoint(event, openingPointer)) {
                disarm();
                return;
            }
            if (isInDialog(event)) {
                blockedPress = { pointerId: event.pointerId, released: false };
                suppress(event);
            }
        }

        function pointerUp(event: PointerEvent): void {
            if (event.isTrusted && blockedPress?.pointerId === event.pointerId) {
                blockedPress.released = true;
                if (event.button === 0 && isInDialog(event)) {
                    suppress(event);
                }
            }
        }

        function pointerCancel(event: PointerEvent): void {
            if (event.isTrusted && blockedPress?.pointerId === event.pointerId) {
                blockedPress = null;
                stopWhenIdle();
            }
        }

        // Canceling pointerdown stops compatibility mouse events, but a native click can still follow.
        function click(event: MouseEvent): void {
            if (!event.isTrusted || event.detail === 0 || event.button !== 0 || !blockedPress) {
                return;
            }
            if (event instanceof PointerEvent ? event.pointerId !== blockedPress.pointerId : !blockedPress.released) {
                return;
            }
            blockedPress = null;
            if (isInDialog(event)) {
                if (event.detail > 1) {
                    blockedClickTarget = event.target;
                }
                suppress(event);
            }
            stopWhenIdle();
        }

        function doubleClick(event: MouseEvent): void {
            if (!event.isTrusted || blockedClickTarget === null || event.target !== blockedClickTarget) {
                return;
            }
            blockedClickTarget = null;
            if (isInDialog(event)) {
                suppress(event);
            }
            stopWhenIdle();
        }

        window.addEventListener('pointermove', pointerMove, capture);
        window.addEventListener('pointerdown', pointerDown, capture);
        window.addEventListener('pointerup', pointerUp, capture);
        window.addEventListener('pointercancel', pointerCancel, capture);
        window.addEventListener('click', click, capture);
        window.addEventListener('dblclick', doubleClick, capture);
        window.addEventListener('blur', () => controller.abort(), { signal: controller.signal });
        return () => controller.abort();
    }, [dialogRef, openingPointer]);
}
