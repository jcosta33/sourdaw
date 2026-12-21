export function suppress(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
}

export function trackBlockedPress(isInSurface: (event: Event) => boolean, onDrained: () => void) {
    let press: { pointerId: number; released: boolean } | null = null;
    let clickTarget: EventTarget | null = null;

    const isPending = (): boolean => press !== null || clickTarget !== null;

    function clearForPrimaryPress(event: PointerEvent): void {
        clickTarget = null;
        if (press?.released || press?.pointerId === event.pointerId) {
            press = null;
        }
    }

    function block(event: PointerEvent): void {
        if (isInSurface(event)) {
            press = { pointerId: event.pointerId, released: false };
            suppress(event);
        }
    }

    function pointerUp(event: PointerEvent): void {
        if (event.isTrusted && press?.pointerId === event.pointerId) {
            press.released = true;
            if (event.button === 0 && isInSurface(event)) {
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
        if (isInSurface(event)) {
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
        if (isInSurface(event)) {
            suppress(event);
        }
        onDrained();
    }

    return { clearForPrimaryPress, block, isPending, pointerUp, pointerCancel, click, doubleClick };
}
