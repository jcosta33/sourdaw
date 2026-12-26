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
    dockAtGestureStart: DOMRect | null;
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
function coversPoint(area: DOMRect | null, event: PointerEvent): boolean {
    if (!area) {
        return false;
    }
    const { left, right, top, bottom } = area;
    return event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom;
}

function observeDockPresses(surfaceRef: RefObject<HTMLDivElement | null>): () => void {
    const controller = new AbortController();
    const capture = { capture: true, signal: controller.signal };
    let latest: DockPress | null = null;
    let previousGestureMissedLatestPress = false;

    const isInDock = (event: Event): boolean =>
        event.target instanceof Node && surfaceRef.current !== null && surfaceRef.current.contains(event.target);
    const blocked = trackBlockedPress(isInDock, () => undefined);

    function pointerDown(event: PointerEvent): void {
        if (!event.isTrusted || !event.isPrimary || event.button !== 0) {
            return;
        }
        blocked.clearForPrimaryPress(event);
        previousGestureMissedLatestPress = latest !== null && !coversPoint(latest.dockAtGestureStart, event);
        let dockAtGestureStart = surfaceRef.current?.getBoundingClientRect() ?? null;
        if (latest && continuesGesture(latest, event)) {
            dockAtGestureStart = latest.dockAtGestureStart;
            if (!coversPoint(dockAtGestureStart, event)) {
                blocked.block(event);
            }
        }
        latest = {
            pointerType: event.pointerType,
            timeStamp: event.timeStamp,
            x: event.clientX,
            y: event.clientY,
            dockAtGestureStart,
        };
    }

    // `detail` is the browser's click count, so this follows the user's double-click speed.
    function repeatedClick(event: MouseEvent): void {
        const isRepeat = event.isTrusted && event.button === 0 && event.detail >= 2;
        if (isRepeat && previousGestureMissedLatestPress && isInDock(event)) {
            suppress(event);
        }
    }

    window.addEventListener('pointerdown', pointerDown, capture);
    window.addEventListener('pointermove', blocked.pointerMove, capture);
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
