import { type KeyboardEvent, type PointerEvent, type RefObject, useRef, useState } from 'react';

import { isPlainEscapePress } from '#/utils/UI/activeDragGesture';
import { DRAG_THRESHOLD_PX } from '#/utils/UI/dragThreshold';

import { POINT_INSET_PX, readScreenPointer } from '../helpers/readScreenPointer';

type Point = { x: number; y: number };

/** The two control points; the end points are fixed. */
export type DriveCurve = { x1: number; y1: number; x2: number; y2: number };

export type DriveCurveHandle = 'first' | 'second';

type CurveOwner = {
    curve: DriveCurve;
    /** False until a curve has been drawn; the handles then stand where a first drawing starts. */
    drawn: boolean;
    onCurveChange: (curve: DriveCurve) => void;
    onReset: () => void;
};

/** A handle held somewhere it has not been released from. */
type Draft = { source: 'pointer' | 'keys'; handle: DriveCurveHandle; point: Point };

type PointerGesture = {
    source: 'pointer';
    handle: DriveCurveHandle;
    point: Point | null;
    pointerId: number;
    startX: number;
    startY: number;
};

type KeyGesture = { source: 'keys'; handle: DriveCurveHandle; point: Point };

/**
 * The one change being made. It is kept outside render state, because the event that releases it can arrive
 * before the last movement has been rendered.
 */
type Gesture = PointerGesture | KeyGesture;

/** Which of the last two presses on the screen dragged a handle and saved it. */
type SavedPresses = { earlier: boolean; latest: boolean };

type Editing = CurveOwner & {
    gestureRef: RefObject<Gesture | null>;
    pressesRef: RefObject<SavedPresses>;
    setDraft: (draft: Draft | null) => void;
};

export const DRIVE_CURVE_HANDLES = ['first', 'second'] as const;

const GRAB_DISTANCE_PX = 10;
const KEY_STEP = 0.02;
const SHIFT_KEY_STEP = 0.1;
/** Steps are rounded to this, so that repeating them can't drift. */
const KEY_PRECISION = 10_000;

const ARROW_DIRECTIONS = new Map<string, Point>([
    ['ArrowLeft', { x: -1, y: 0 }],
    ['ArrowRight', { x: 1, y: 0 }],
    ['ArrowUp', { x: 0, y: 1 }],
    ['ArrowDown', { x: 0, y: -1 }],
]);

/** A point's place on the screen, in percent from its top left. */
export function toScreen(point: Point): Point {
    return { x: (point.x + 1) * 50, y: (1 - point.y) * 50 };
}

export function handlePoints(curve: DriveCurve): Record<DriveCurveHandle, Point> {
    return { first: { x: curve.x1, y: curve.y1 }, second: { x: curve.x2, y: curve.y2 } };
}

function moveHandle(curve: DriveCurve, handle: DriveCurveHandle, point: Point): DriveCurve {
    if (handle === 'first') {
        return { ...curve, x1: point.x, y1: point.y };
    }
    return { ...curve, x2: point.x, y2: point.y };
}

function clampLevel(value: number): number {
    return Math.max(-1, Math.min(1, value));
}

function roundLevel(value: number): number {
    return Math.round(value * KEY_PRECISION) / KEY_PRECISION;
}

function stepLevel(value: number, step: number): number {
    if (step === 0) {
        return value;
    }
    return clampLevel(roundLevel(value + step));
}

/** The given level where keys have come back to it, however many more decimals it has than their rounding. */
function releasedLevel(moved: number, given: number): number {
    if (roundLevel(moved) === roundLevel(given)) {
        return given;
    }
    return moved;
}

/** The nearer handle within reach of the pointer, the first of two on top of each other. */
function nearestHandle(curve: DriveCurve, pointer: { x: number; y: number; width: number; height: number }) {
    const points = handlePoints(curve);
    let nearest: DriveCurveHandle | null = null;
    let nearestDistance = GRAB_DISTANCE_PX;

    for (const handle of DRIVE_CURVE_HANDLES) {
        const { x, y } = toScreen(points[handle]);
        const distance = Math.hypot(pointer.x - (x / 100) * pointer.width, pointer.y - (y / 100) * pointer.height);
        if (distance < nearestDistance) {
            nearest = handle;
            nearestDistance = distance;
        }
    }

    return nearest;
}

function endGesture({ gestureRef, setDraft }: Editing): void {
    gestureRef.current = null;
    setDraft(null);
}

/** The drag this pointer started, or null for another pointer and while no pointer drags. */
function ownDrag({ gestureRef }: Editing, event: PointerEvent<HTMLDivElement>): PointerGesture | null {
    const gesture = gestureRef.current;
    if (gesture?.source !== 'pointer' || gesture.pointerId !== event.pointerId) {
        return null;
    }
    return gesture;
}

function pressScreen({ curve, gestureRef, pressesRef }: Editing, event: PointerEvent<HTMLDivElement>): void {
    pressesRef.current = { earlier: pressesRef.current.latest, latest: false };
    if (gestureRef.current) {
        return;
    }
    const pointer = readScreenPointer(event, POINT_INSET_PX);
    if (!pointer) {
        return;
    }
    const handle = nearestHandle(curve, pointer);
    if (!handle) {
        return;
    }
    gestureRef.current = {
        source: 'pointer',
        handle,
        point: null,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
}

function movePointer(editing: Editing, event: PointerEvent<HTMLDivElement>): void {
    const drag = ownDrag(editing, event);
    if (!drag) {
        return;
    }
    // Until then it is still a press, which may be one of a double-click's two.
    const fromPress = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
    if (!drag.point && fromPress < DRAG_THRESHOLD_PX) {
        return;
    }
    const pointer = readScreenPointer(event, POINT_INSET_PX);
    if (!pointer) {
        return;
    }
    const point = {
        x: clampLevel((pointer.x / pointer.width) * 2 - 1),
        y: clampLevel(1 - (pointer.y / pointer.height) * 2),
    };
    editing.gestureRef.current = { ...drag, point };
    editing.setDraft({ source: 'pointer', handle: drag.handle, point });
}

function releasePointer(editing: Editing, event: PointerEvent<HTMLDivElement>): void {
    const drag = ownDrag(editing, event);
    if (!drag) {
        return;
    }
    if (drag.point) {
        editing.onCurveChange(moveHandle(editing.curve, drag.handle, drag.point));
        editing.pressesRef.current = { ...editing.pressesRef.current, latest: true };
    }
    endGesture(editing);
}

function resetCurve({ drawn, onReset }: Editing): void {
    if (drawn) {
        onReset();
    }
}

/** A double-click whose presses dragged a handle was a drag, and leaves the curve as dragged. */
function doubleClickScreen(editing: Editing): void {
    const { earlier, latest } = editing.pressesRef.current;
    if (earlier || latest || editing.gestureRef.current) {
        return;
    }
    resetCurve(editing);
}

/**
 * Delete and Backspace are taken whatever they do here, so that none reaches the arrangement behind the panel.
 * Alone they reset the curve, dropping any change a held arrow had not sent.
 */
function pressRemoveKey(editing: Editing, event: KeyboardEvent): void {
    event.preventDefault();
    const source = editing.gestureRef.current?.source;
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || source === 'pointer') {
        return;
    }
    if (source === 'keys') {
        endGesture(editing);
    }
    resetCurve(editing);
}

/** A release ends the drag before its capture is lost, so this only ends a drag that was not released. */
function abandonPointer(editing: Editing, event: PointerEvent<HTMLDivElement>): void {
    if (ownDrag(editing, event)) {
        endGesture(editing);
    }
}

function nudgeHandle(editing: Editing, handle: DriveCurveHandle, direction: Point, step: number): void {
    const gesture = editing.gestureRef.current;
    if (gesture?.source === 'pointer') {
        return;
    }
    const from = gesture?.point ?? handlePoints(editing.curve)[handle];
    const point = { x: stepLevel(from.x, direction.x * step), y: stepLevel(from.y, direction.y * step) };
    if (point.x === from.x && point.y === from.y) {
        return;
    }
    editing.gestureRef.current = { source: 'keys', handle, point };
    editing.setDraft({ source: 'keys', handle, point });
}

function releaseKeys(editing: Editing): void {
    const gesture = editing.gestureRef.current;
    if (gesture?.source !== 'keys') {
        return;
    }
    const given = handlePoints(editing.curve)[gesture.handle];
    const point = { x: releasedLevel(gesture.point.x, given.x), y: releasedLevel(gesture.point.y, given.y) };
    if (point.x !== given.x || point.y !== given.y) {
        editing.onCurveChange(moveHandle(editing.curve, gesture.handle, point));
    }
    endGesture(editing);
}

/** A handled key is marked as taken, which keeps the app's own shortcuts off it. */
function pressKey(editing: Editing, handle: DriveCurveHandle, event: KeyboardEvent): void {
    if (isPlainEscapePress(event) && editing.gestureRef.current?.source === 'keys') {
        event.preventDefault();
        endGesture(editing);
        return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
        pressRemoveKey(editing, event);
        return;
    }
    // macOS reports no release of an arrow let go while Cmd is down, so Cmd ends the change.
    if (event.key === 'Meta') {
        releaseKeys(editing);
        return;
    }
    const direction = ARROW_DIRECTIONS.get(event.key);
    if (!direction || event.ctrlKey || event.metaKey || event.altKey) {
        return;
    }
    event.preventDefault();
    let step = KEY_STEP;
    if (event.shiftKey) {
        step = SHIFT_KEY_STEP;
    }
    nudgeHandle(editing, handle, direction, step);
}

/** One change at a time to a drive curve, by pointer or by keys, sent when it is released. */
export function useDriveCurveEditing(owner: CurveOwner) {
    const { curve } = owner;
    const [draft, setDraft] = useState<Draft | null>(null);
    const gestureRef = useRef<Gesture | null>(null);
    const pressesRef = useRef<SavedPresses>({ earlier: false, latest: false });
    const editing: Editing = { ...owner, gestureRef, pressesRef, setDraft };

    let shown = curve;
    if (draft) {
        shown = moveHandle(curve, draft.handle, draft.point);
    }

    let keyHandle: DriveCurveHandle | null = null;
    if (draft?.source === 'keys') {
        keyHandle = draft.handle;
    }

    const pointer = {
        onPointerDown: (event: PointerEvent<HTMLDivElement>) => pressScreen(editing, event),
        onPointerMove: (event: PointerEvent<HTMLDivElement>) => movePointer(editing, event),
        onPointerUp: (event: PointerEvent<HTMLDivElement>) => releasePointer(editing, event),
        onPointerCancel: (event: PointerEvent<HTMLDivElement>) => abandonPointer(editing, event),
        onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => abandonPointer(editing, event),
        onDoubleClick: () => doubleClickScreen(editing),
    };
    const keys = {
        onKeyDown: (handle: DriveCurveHandle, event: KeyboardEvent) => pressKey(editing, handle, event),
        onKeyUp: (event: KeyboardEvent) => {
            if (ARROW_DIRECTIONS.has(event.key)) {
                releaseKeys(editing);
            }
        },
        onBlur: () => releaseKeys(editing),
    };

    return { shown, held: draft !== null, keyHandle, pointer, keys };
}
