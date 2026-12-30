import { type KeyboardEvent, type PointerEvent, type RefObject, useEffect, useRef, useState } from 'react';

import { type Clip } from '#/modules/Arrangement/stores';
import { getClipEndLimit } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { watchDragEscape } from '../../../helpers/watchDragEscape';
import {
    GRIP_STEP_BEATS,
    gripAction,
    type GripKind,
    gripRange,
    type GripRange,
    gripValue,
    isFadeGrip,
    keyedGripValue,
    nearestGrip,
    previewFade,
    snapGripValue,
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
};

type UseWaveformGripDragOptions = {
    clip: Clip | null;
    beatWidth: number;
    /** The layer the grips stand in, whose left edge is beat 0. */
    trackRef: RefObject<HTMLDivElement | null>;
};

type GripDragContext = UseWaveformGripDragOptions & {
    dragRef: RefObject<GripDrag | null>;
    stopEscapeRef: RefObject<(() => void) | null>;
    setDrag: (drag: GripDrag | null) => void;
};

const readPoint = (context: GripDragContext, event: PointerEvent<HTMLElement>): { x: number; y: number } => {
    const rect = context.trackRef.current?.getBoundingClientRect();
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
};

/** The range a grip has now, read at the time of asking. */
export const readGripRange = (kind: GripKind, clip: Clip): GripRange => gripRange(kind, clip, getClipEndLimit(clip.id));

const showDrag = (context: GripDragContext, drag: GripDrag | null): void => {
    if (drag === null) {
        context.stopEscapeRef.current?.();
    }
    context.dragRef.current = drag;
    context.setDrag(drag);
};

/** A drag stands only while its clip still holds the value it started from. */
const isLive = (drag: GripDrag, clip: Clip | null): clip is Clip =>
    clip !== null && drag.clipId === clip.id && gripValue(drag.kind, clip) === drag.from;

const commit = (kind: GripKind, clip: Clip, value: number): void => {
    if (value === gripValue(kind, clip)) {
        return;
    }
    void executeUserAppAction(gripAction(kind, clip, value));
};

const handlePointerDown = (
    context: GripDragContext,
    event: PointerEvent<HTMLElement>,
    layout: WaveformLayout
): void => {
    const { clip, beatWidth, trackRef } = context;
    const track = trackRef.current;
    if (!clip || !track || event.button !== 0) {
        return;
    }
    event.preventDefault();
    const point = readPoint(context, event);
    const kind = nearestGrip(point, { clip, beatWidth, layout });

    track.querySelector<HTMLElement>(`[data-grip="${kind}"]`)?.focus({ preventScroll: true });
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
    });
    context.stopEscapeRef.current?.();
    context.stopEscapeRef.current = watchDragEscape(() => cancelDrag(context));
};

const handlePointerMove = (context: GripDragContext, event: PointerEvent<HTMLElement>): void => {
    const drag = context.dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !isLive(drag, context.clip)) {
        return;
    }
    if (!drag.moved && Math.abs(event.clientX - drag.startClientX) < DRAG_THRESHOLD) {
        return;
    }
    const travelled = readPoint(context, event).x / context.beatWidth - drag.startPointerBeat;
    let value = drag.from;
    // Back at the press, a value off the grid stays itself.
    if (Math.abs(travelled) >= GRIP_STEP_BEATS / 2) {
        value = snapGripValue(drag.from + travelled, readGripRange(drag.kind, context.clip));
    }
    showDrag(context, { ...drag, value, moved: true });
};

const handlePointerUp = (context: GripDragContext, event: PointerEvent<HTMLElement>): void => {
    const drag = context.dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
        return;
    }
    showDrag(context, null);
    if (drag.moved && isLive(drag, context.clip)) {
        commit(drag.kind, context.clip, drag.value);
    }
};

const cancelDrag = (context: GripDragContext): void => {
    if (context.dragRef.current) {
        showDrag(context, null);
    }
};

const handleKeyDown = (context: GripDragContext, kind: GripKind, event: KeyboardEvent<HTMLElement>): void => {
    const { clip } = context;
    if (!clip || event.metaKey || event.ctrlKey || event.altKey) {
        return;
    }
    const value = keyedGripValue(event.key, event.shiftKey, readGripRange(kind, clip));
    if (value === null) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    cancelDrag(context);
    commit(kind, clip, value);
};

export type WaveformGripDrag = {
    /** The drag to show, or null once something else has changed what it started from. */
    drag: GripDrag | null;
    /** The clip to draw: with the dragged fade while a fade is dragged, otherwise as stored. */
    shownClip: Clip | null;
    handlePointerDown: (event: PointerEvent<HTMLElement>, layout: WaveformLayout) => void;
    handlePointerMove: (event: PointerEvent<HTMLElement>) => void;
    handlePointerUp: (event: PointerEvent<HTMLElement>) => void;
    cancel: () => void;
    handleKeyDown: (kind: GripKind, event: KeyboardEvent<HTMLElement>) => void;
};

export const useWaveformGripDrag = (options: UseWaveformGripDragOptions): WaveformGripDrag => {
    const { clip } = options;
    const dragRef = useRef<GripDrag | null>(null);
    const stopEscapeRef = useRef<(() => void) | null>(null);
    const [drag, setDrag] = useState<GripDrag | null>(null);

    // A clip change abandons the drag.
    const clipId = clip?.id;
    if (drag !== null && drag.clipId !== clipId) {
        setDrag(null);
    }
    useEffect(() => {
        dragRef.current = null;
        return () => stopEscapeRef.current?.();
    }, [clipId]);

    let shownDrag: GripDrag | null = null;
    let shownClip = clip;
    if (drag !== null && isLive(drag, clip)) {
        shownDrag = drag;
        if (isFadeGrip(drag.kind)) {
            shownClip = previewFade(drag.kind, clip, drag.value);
        }
    }

    const context: GripDragContext = { ...options, dragRef, stopEscapeRef, setDrag };
    return {
        drag: shownDrag,
        shownClip,
        handlePointerDown: (event, layout) => handlePointerDown(context, event, layout),
        handlePointerMove: (event) => handlePointerMove(context, event),
        handlePointerUp: (event) => handlePointerUp(context, event),
        cancel: () => cancelDrag(context),
        handleKeyDown: (kind, event) => handleKeyDown(context, kind, event),
    };
};
