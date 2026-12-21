import { type RefObject, useEffect } from 'react';

import { suppress, trackBlockedPress } from './trackBlockedPress';

const SAME_GESTURE_MS = 500;
const MOUSE_AND_PEN_DRIFT_PX = 5;
const TOUCH_DRIFT_PX = 20;

type DockPress = {
    pointerType: string;
    timeStamp: number;
    x: number;
    y: number;
    beganOutsideDock: boolean;
};

function continuesGesture(previous: DockPress, event: PointerEvent): boolean {
    const drift = event.pointerType === 'touch' ? TOUCH_DRIFT_PX : MOUSE_AND_PEN_DRIFT_PX;
    return (
        event.pointerType === previous.pointerType &&
        event.timeStamp - previous.timeStamp <= SAME_GESTURE_MS &&
        Math.abs(event.clientX - previous.x) <= drift &&
        Math.abs(event.clientY - previous.y) <= drift
    );
}

// A rectangle, not DOM containment: the pointer is already over the dock on a menu portalled above it.
function isOverSurface(surface: HTMLDivElement | null, event: PointerEvent): boolean {
    if (!surface) {
        return false;
    }
    const { left, right, top, bottom } = surface.getBoundingClientRect();
    return event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom;
}

function observeDockPresses(surfaceRef: RefObject<HTMLDivElement | null>): () => void {
    const controller = new AbortController();
    const capture = { capture: true, signal: controller.signal };
    let latest: DockPress | null = null;
    let earlierBeganOutsideDock = false;

    const isInDock = (event: Event): boolean =>
        event.target instanceof Node && surfaceRef.current !== null && surfaceRef.current.contains(event.target);
    const blocked = trackBlockedPress(isInDock, () => undefined);

    function pointerDown(event: PointerEvent): void {
        if (!event.isTrusted || !event.isPrimary || event.button !== 0) {
            return;
        }
        blocked.clearForPrimaryPress(event);
        let beganOutsideDock = !isOverSurface(surfaceRef.current, event);
        if (latest && continuesGesture(latest, event)) {
            beganOutsideDock = latest.beganOutsideDock;
            if (beganOutsideDock) {
                blocked.block(event);
            }
        }
        earlierBeganOutsideDock = latest?.beganOutsideDock ?? false;
        latest = {
            pointerType: event.pointerType,
            timeStamp: event.timeStamp,
            x: event.clientX,
            y: event.clientY,
            beganOutsideDock,
        };
    }

    // `detail` is the browser's click count, so this follows the user's double-click speed.
    function repeatedClick(event: MouseEvent): void {
        if (event.isTrusted && event.button === 0 && event.detail >= 2 && earlierBeganOutsideDock && isInDock(event)) {
            suppress(event);
        }
    }

    window.addEventListener('pointerdown', pointerDown, capture);
    window.addEventListener('pointerup', blocked.pointerUp, capture);
    window.addEventListener('pointercancel', blocked.pointerCancel, capture);
    window.addEventListener('click', blocked.click, capture);
    window.addEventListener('dblclick', blocked.doubleClick, capture);
    window.addEventListener('mousedown', repeatedClick, capture);
    window.addEventListener('click', repeatedClick, capture);
    window.addEventListener('dblclick', repeatedClick, capture);
    return () => controller.abort();
}

/** A dock that opens or grows under the pointer must not receive the rest of the gesture that did it. */
export function useDockPressOrigin(surfaceRef: RefObject<HTMLDivElement | null>): void {
    useEffect(() => observeDockPresses(surfaceRef), [surfaceRef]);
}
