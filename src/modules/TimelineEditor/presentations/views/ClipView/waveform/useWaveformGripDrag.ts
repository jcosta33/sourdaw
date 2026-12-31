import { type KeyboardEvent, type PointerEvent, type RefObject, useEffect, useRef, useState } from 'react';

import { type Clip } from '#/modules/Arrangement/stores';
import { getClipEndLimit } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { isMacPlatform } from '#/utils/platformCapabilities';
import { isDragGestureActive } from '#/utils/UI/activeDragGesture';
import { watchDragEscape } from '#/utils/UI/watchDragEscape';

import {
    fadeSquaresCoincide,
    GRIP_STEP_BEATS,
    gripAction,
    gripBeat,
    type GripKind,
    gripRange,
    type GripRange,
    gripValue,
    isFadeGrip,
    keyedGripValue,
    nearestGrip,
    previewFade,
    snapGripValue,
    type ViewSpan,
} from '../../../helpers/waveformGrips';
import { type WaveformLayout } from '../../../renderers/waveform/waveformLayout';

const DRAG_THRESHOLD = 4;

export type GripDrag = {
    kind: GripKind;
    clipId: string;
    /** The stored value the drag started from. */
    from: number;
    value: number;
    pointerId: number;
    startClientX: number;
    startPointerBeat: number;
    moved: boolean;
    /** Both fades' squares stood on one spot at the press. */
    onSharedSpot: boolean;
    /** Which side of the grip the tip stands on: the one with the more room in view. */
    tipSide: 'left' | 'right';
};

type UseWaveformGripDragOptions = {
    clip: Clip | null;
    beatWidth: number;
    /** The layer the grips stand in, whose left edge is beat 0. */
    trackRef: RefObject<HTMLDivElement | null>;
};

type GripDragContext = UseWaveformGripDragOptions & {
    dragRef: RefObject<GripDrag | null>;
    setDrag: (drag: GripDrag | null) => void;
};

const readPoint = (context: GripDragContext, event: PointerEvent<HTMLElement>): { x: number; y: number } => {
    const rect = context.trackRef.current?.getBoundingClientRect();
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
};

/** Null before the view has been measured. */
const viewSpan = (context: GripDragContext): ViewSpan | null => {
    const track = context.trackRef.current;
    const view = track?.parentElement?.getBoundingClientRect();
    if (!track || !view || !(view.width > 0)) {
        return null;
    }
    const from = view.left - track.getBoundingClientRect().left;
    return { from, to: from + view.width };
};

/** The side of a grip standing on `beat` that has the more room in view. */
const tipSideAt = (context: GripDragContext, beat: number): GripDrag['tipSide'] => {
    const track = context.trackRef.current;
    // The layer's parent is the box the view is clipped to.
    const view = track?.parentElement?.getBoundingClientRect();
    if (!track || !view) {
        return 'right';
    }
    const gripX = track.getBoundingClientRect().left + beat * context.beatWidth;
    if (gripX < view.left + view.width / 2) {
        return 'right';
    }
    return 'left';
};

const readGripRange = (kind: GripKind, clip: Clip): GripRange => gripRange(kind, clip, getClipEndLimit(clip.id));

const showDrag = (context: GripDragContext, drag: GripDrag | null): void => {
    context.dragRef.current = drag;
    context.setDrag(drag);
};

/** A drag stands only while its clip still holds the value it started from. */
const isLive = (drag: GripDrag, clip: Clip | null): clip is Clip =>
    clip !== null && drag.clipId === clip.id && gripValue(drag.kind, clip) === drag.from;

const commit = (kind: GripKind, clip: Clip, value: number): boolean => {
    if (value === gripValue(kind, clip)) {
        return false;
    }
    void executeUserAppAction(gripAction(kind, clip, value));
    return true;
};

const focusGrip = (trackRef: GripDragContext['trackRef'], kind: GripKind): void => {
    trackRef.current?.querySelector<HTMLElement>(`[data-grip="${kind}"]`)?.focus({ preventScroll: true });
};

const handlePointerDown = (
    context: GripDragContext,
    event: PointerEvent<HTMLElement>,
    layout: WaveformLayout
): void => {
    const { clip, beatWidth, trackRef } = context;
    // One drag at a time: a marker's drag is as live as a grip's. A press of any button during one is
    // turned away, and takes no focus from the dragged grip.
    if (context.dragRef.current || isDragGestureActive()) {
        event.preventDefault();
        return;
    }
    // On macOS a Ctrl+left press asks for the context menu, as a right press does.
    const isSecondary = event.button !== 0 || (event.ctrlKey && isMacPlatform());
    if (!clip || !trackRef.current || isSecondary) {
        return;
    }
    event.preventDefault();
    const point = readPoint(context, event);
    const kind = nearestGrip(point, { clip, beatWidth, layout }, viewSpan(context));

    focusGrip(trackRef, kind);
    event.currentTarget.setPointerCapture(event.pointerId);
    const from = gripValue(kind, clip);
    showDrag(context, {
        kind,
        clipId: clip.id,
        from,
        value: from,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startPointerBeat: point.x / beatWidth,
        moved: false,
        onSharedSpot: fadeSquaresCoincide({ clip, beatWidth, layout }),
        tipSide: tipSideAt(context, gripBeat(kind, clip, from)),
    });
};

/** Where both fades' squares stand on one spot, the first movement says which was meant. */
const meantDrag = (context: GripDragContext, drag: GripDrag, clip: Clip, travel: number): GripDrag => {
    if (drag.moved || !isFadeGrip(drag.kind) || !drag.onSharedSpot) {
        return drag;
    }
    let kind: GripKind = 'fadeOut';
    if (travel < 0) {
        kind = 'fadeIn';
    }
    const from = gripValue(kind, clip);
    focusGrip(context.trackRef, kind);
    return { ...drag, kind, from, value: from };
};

const drawsTheSame = (shown: GripDrag, next: GripDrag): boolean =>
    shown.moved && shown.kind === next.kind && shown.value === next.value && shown.tipSide === next.tipSide;

const handlePointerMove = (context: GripDragContext, event: PointerEvent<HTMLElement>): void => {
    const pressed = context.dragRef.current;
    const { clip } = context;
    if (!pressed || pressed.pointerId !== event.pointerId || !isLive(pressed, clip)) {
        return;
    }
    const travel = event.clientX - pressed.startClientX;
    if (!pressed.moved && Math.abs(travel) < DRAG_THRESHOLD) {
        return;
    }
    const drag = meantDrag(context, pressed, clip, travel);
    let travelled = readPoint(context, event).x / context.beatWidth - drag.startPointerBeat;
    // The fade out grows as its square is drawn back from the end.
    if (drag.kind === 'fadeOut') {
        travelled = -travelled;
    }
    let value = drag.from;
    // Back at the press, a value off the grid stays itself.
    if (Math.abs(travelled) >= GRIP_STEP_BEATS / 2) {
        value = snapGripValue(drag.from + travelled, readGripRange(drag.kind, clip));
    }
    const tipSide = tipSideAt(context, gripBeat(drag.kind, clip, value));
    const next: GripDrag = { ...drag, value, moved: true, tipSide };
    if (!drawsTheSame(pressed, next)) {
        showDrag(context, next);
    }
};

const handlePointerUp = (context: GripDragContext, event: PointerEvent<HTMLElement>): void => {
    const drag = context.dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
        return;
    }
    showDrag(context, null);
    if (drag.moved && isLive(drag, context.clip)) {
        // The range may have closed in since the last movement.
        const { min, max } = readGripRange(drag.kind, context.clip);
        commit(drag.kind, context.clip, Math.max(min, Math.min(max, drag.value)));
    }
};

const cancelPointer = (context: GripDragContext, event: PointerEvent<HTMLElement>): void => {
    if (context.dragRef.current?.pointerId === event.pointerId) {
        showDrag(context, null);
    }
};

// A press not yet moved outlives a focus change: a closing menu takes the focus back just after it.
const handleBlur = (context: GripDragContext, kind: GripKind): void => {
    const drag = context.dragRef.current;
    if (drag?.kind === kind && drag.moved) {
        showDrag(context, null);
    }
};

/** True when the key sent an edit. */
const handleKeyDown = (context: GripDragContext, kind: GripKind, event: KeyboardEvent<HTMLElement>): boolean => {
    const { clip } = context;
    if (!clip || event.metaKey || event.ctrlKey || event.altKey) {
        return false;
    }
    const value = keyedGripValue(event.key, event.shiftKey, readGripRange(kind, clip));
    if (value === null) {
        return false;
    }
    event.preventDefault();
    event.stopPropagation();
    showDrag(context, null);
    return commit(kind, clip, value);
};

export type WaveformGripDrag = {
    /** The drag to show, or null once something else has changed what it started from. */
    drag: GripDrag | null;
    /** The clip to draw: with the dragged fade while a fade is dragged, otherwise as stored. */
    shownClip: Clip | null;
    handlePointerDown: (event: PointerEvent<HTMLElement>, layout: WaveformLayout) => void;
    handlePointerMove: (event: PointerEvent<HTMLElement>) => void;
    handlePointerUp: (event: PointerEvent<HTMLElement>) => void;
    cancelPointer: (event: PointerEvent<HTMLElement>) => void;
    handleBlur: (kind: GripKind) => void;
    handleKeyDown: (kind: GripKind, event: KeyboardEvent<HTMLElement>) => boolean;
    hasMoved: () => boolean;
    /** Gives up whatever drag there is, without an edit. */
    end: () => void;
};

export const useWaveformGripDrag = (options: UseWaveformGripDragOptions): WaveformGripDrag => {
    const { clip, trackRef } = options;
    const dragRef = useRef<GripDrag | null>(null);
    const [drag, setDrag] = useState<GripDrag | null>(null);

    let shownDrag: GripDrag | null = null;
    let shownClip = clip;
    if (drag !== null && isLive(drag, clip)) {
        shownDrag = drag;
        if (isFadeGrip(drag.kind)) {
            shownClip = previewFade(drag.kind, clip, drag.value);
        }
    }

    // Escape is held exactly while a drag is live, and a drag that stops being live is over for good.
    const isDragging = shownDrag !== null;
    useEffect(() => {
        if (!isDragging) {
            return undefined;
        }
        const end = (): void => {
            dragRef.current = null;
            setDrag(null);
        };
        const stopWatching = watchDragEscape(end);
        // A menu closing with this press has just handed the focus back to its own grip; take it again.
        if (dragRef.current) {
            focusGrip(trackRef, dragRef.current.kind);
        }
        // An unmoved drag ignores its grip's blur, so only the window can tell that it lost the focus.
        window.addEventListener('blur', end);
        return () => {
            window.removeEventListener('blur', end);
            stopWatching();
            end();
        };
    }, [isDragging, trackRef]);

    const context: GripDragContext = { ...options, dragRef, setDrag };
    return {
        drag: shownDrag,
        shownClip,
        handlePointerDown: (event, layout) => handlePointerDown(context, event, layout),
        handlePointerMove: (event) => handlePointerMove(context, event),
        handlePointerUp: (event) => handlePointerUp(context, event),
        cancelPointer: (event) => cancelPointer(context, event),
        handleBlur: (kind) => handleBlur(context, kind),
        handleKeyDown: (kind, event) => handleKeyDown(context, kind, event),
        hasMoved: () => dragRef.current?.moved === true,
        end: () => showDrag(context, null),
    };
};
