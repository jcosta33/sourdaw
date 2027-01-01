import {
    type Dispatch,
    type MouseEvent,
    type PointerEvent,
    type RefObject,
    type SetStateAction,
    useEffect,
    useRef,
    useState,
} from 'react';

import { addManualWarpMarker, removeWarpMarker } from '#/modules/Arrangement/useCases';
import { isMacPlatform } from '#/utils/platformCapabilities';
import { isDragGestureActive } from '#/utils/UI/activeDragGesture';
import { watchDragEscape } from '#/utils/UI/watchDragEscape';

import { MARKER_REACH } from '../../../helpers/waveformGrips';
import { type PassId, type PlacedMarker, type WaveformTimeline } from '../../../helpers/waveformTimeline';
import { type useWarpMarkerDragPreview } from '../../../hooks/useWarpMarkerDragPreview';
import { isInWaveBand, resolveWaveformLayout } from '../../../renderers/waveform/waveformLayout';
import { beatAtX, readDevicePixelRatio } from '../../../renderers/waveform/waveformScene';

import { type WaveformWarpState } from './waveformModel';

const DRAG_THRESHOLD = 4;

/** The origin of the pass a marker was picked up in, held for the whole drag. */
type HeldPass = PlacedMarker<WaveformWarpState['markers'][number]>['pass'];

type WaveformMarkerDragState = {
    id: string;
    pointerId: number;
    startX: number;
    held: HeldPass;
    warpedBeat: number | null;
};

type UseWaveformMarkerDragOptions = {
    clipId: string;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    leftBeatRef: RefObject<number>;
    markerDrag: ReturnType<typeof useWarpMarkerDragPreview>;
    warpState: WaveformWarpState;
    timeline: WaveformTimeline;
    /** Where the file starts in the song, as a pass reads it, under another warp state. */
    readOriginBeat: (warpState: WaveformWarpState, passId: PassId) => number;
    beatWidth: number;
};

type WaveformMarkerDragContext = UseWaveformMarkerDragOptions & {
    shiftBeats: number;
    draggingMarkerRef: RefObject<WaveformMarkerDragState | null>;
    /** Ends the live drag's watch for Escape and for the window losing focus. */
    stopWatchingRef: RefObject<(() => void) | null>;
    didDragRef: RefObject<boolean>;
    setHeld: Dispatch<SetStateAction<HeldPass | null>>;
};

type WaveformPointer = { x: number; inWave: boolean };

const readPointer = (
    canvas: HTMLCanvasElement | null,
    event: { clientX: number; clientY: number }
): WaveformPointer => {
    if (!canvas) {
        return { x: 0, inWave: false };
    }
    const rect = canvas.getBoundingClientRect();
    const layout = resolveWaveformLayout(canvas.clientHeight);
    return { x: event.clientX - rect.left, inWave: isInWaveBand(layout, event.clientY - rect.top) };
};

/** The song beat under a canvas x, read from the same left edge the canvas is painted from. */
const beatUnder = (context: WaveformMarkerDragContext, leftBeat: number, x: number): number =>
    beatAtX({ leftBeat, beatWidth: context.beatWidth, devicePixelRatio: readDevicePixelRatio() }, x);

const songBeatAt = (context: WaveformMarkerDragContext, x: number): number =>
    beatUnder(context, context.leftBeatRef.current - context.shiftBeats, x);

const hitTestWaveformMarker = (
    context: WaveformMarkerDragContext,
    x: number
): PlacedMarker<WaveformWarpState['markers'][number]> | null => {
    const beat = songBeatAt(context, x);
    const reach = MARKER_REACH / context.beatWidth;
    const near = context.timeline.placeMarkers(context.warpState.markers, beat - reach, beat + reach);
    return near.find((placed) => Math.abs(placed.beat - beat) < reach) ?? null;
};

const stopWatching = (stopWatchingRef: WaveformMarkerDragContext['stopWatchingRef']): void => {
    stopWatchingRef.current?.();
};

/** Cancels on Escape or on the window losing focus. Returns the end of both watches. */
const watchMarkerDrag = (cancel: () => void): (() => void) => {
    const stopEscapeWatch = watchDragEscape(cancel);
    window.addEventListener('blur', cancel);
    return () => {
        window.removeEventListener('blur', cancel);
        stopEscapeWatch();
    };
};

const handleMarkerPointerDown = (context: WaveformMarkerDragContext, event: PointerEvent<HTMLCanvasElement>): void => {
    // A grip's drag keeps the editor to itself; a press on another marker still takes over from a marker's.
    // No press that asks for the context menu starts anything; on macOS a Ctrl+left press is one.
    const isSecondary = event.button !== 0 || (event.ctrlKey && isMacPlatform());
    const isDragLive = isDragGestureActive();
    const isGripDragLive = isDragLive && context.draggingMarkerRef.current === null;
    if (isGripDragLive || (isDragLive && isSecondary)) {
        // Nor may the press move the focus, which would end a grip's drag.
        event.preventDefault();
        return;
    }
    if (isSecondary) {
        return;
    }
    // Only the double-click that closes a drag is ignored, so every new press starts afresh.
    context.didDragRef.current = false;
    const pointer = readPointer(context.canvasRef.current, event);
    if (!context.warpState.enabled || !pointer.inWave) {
        return;
    }
    const hit = hitTestWaveformMarker(context, pointer.x);
    if (!hit) {
        return;
    }
    const { id } = hit.marker;
    context.leftBeatRef.current -= context.shiftBeats;
    context.markerDrag.begin(id);
    const { pointerId } = event;
    context.draggingMarkerRef.current = { id, pointerId, startX: pointer.x, held: hit.pass, warpedBeat: null };
    context.setHeld(hit.pass);
    (event.target as HTMLCanvasElement).setPointerCapture(event.pointerId);
    event.preventDefault();
    stopWatching(context.stopWatchingRef);
    context.stopWatchingRef.current = watchMarkerDrag(() => cancelMarkerDrag(context));
};

const handleMarkerPointerMove = (context: WaveformMarkerDragContext, event: PointerEvent<HTMLCanvasElement>): void => {
    const drag = context.draggingMarkerRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
        return;
    }
    const { x } = readPointer(context.canvasRef.current, event);
    if (Math.abs(x - drag.startX) > DRAG_THRESHOLD) {
        context.didDragRef.current = true;
    }
    // A drag that has moved keeps following, even when a second press has started the double-click test afresh.
    if (context.didDragRef.current || drag.warpedBeat !== null) {
        const pointedBeat = beatUnder(context, context.leftBeatRef.current, x) - drag.held.originBeat;
        const newBeat = Math.max(drag.held.firstFileBeat, Math.min(drag.held.lastFileBeat, pointedBeat));
        drag.warpedBeat = newBeat;
        context.markerDrag.move(drag.id, newBeat);
    }
};

const endMarkerDrag = (context: WaveformMarkerDragContext): void => {
    stopWatching(context.stopWatchingRef);
    context.draggingMarkerRef.current = null;
    context.setHeld(null);
};

const cancelMarkerDrag = (context: WaveformMarkerDragContext): void => {
    context.markerDrag.cancel();
    endMarkerDrag(context);
};

// The held view shift moves into the left beat, so nothing on screen jumps on release.
const keepViewInPlace = (context: WaveformMarkerDragContext, drag: WaveformMarkerDragState): void => {
    const { warpedBeat } = drag;
    if (warpedBeat === null) {
        return;
    }
    const moved: WaveformWarpState = {
        ...context.warpState,
        markers: context.warpState.markers.map((marker) => {
            if (marker.id !== drag.id) {
                return marker;
            }
            return { ...marker, warpedBeat };
        }),
    };
    context.leftBeatRef.current -= drag.held.originBeat - context.readOriginBeat(moved, drag.held.id);
};

const finishMarkerDrag = (context: WaveformMarkerDragContext): void => {
    const drag = context.draggingMarkerRef.current;
    if (!drag) {
        return;
    }
    keepViewInPlace(context, drag);
    endMarkerDrag(context);
    context.markerDrag.release(drag.id);
};

const isDragPointer = (context: WaveformMarkerDragContext, event: PointerEvent<HTMLCanvasElement>): boolean =>
    context.draggingMarkerRef.current?.pointerId === event.pointerId;

const handleMarkerDoubleClick = (context: WaveformMarkerDragContext, event: MouseEvent<HTMLCanvasElement>): void => {
    // A second pointer can double-click while a drag holds; the drag's own closing one comes after its release.
    if (isDragGestureActive()) {
        return;
    }
    const pointer = readPointer(context.canvasRef.current, event);
    if (!context.warpState.enabled || context.didDragRef.current || !pointer.inWave) {
        return;
    }
    const hitMarker = hitTestWaveformMarker(context, pointer.x);
    if (hitMarker) {
        void removeWarpMarker(context.clipId, hitMarker.marker.id);
        return;
    }
    const beat = context.timeline.fileBeatAt(songBeatAt(context, pointer.x));
    if (beat === null) {
        return;
    }
    void addManualWarpMarker({ clipId: context.clipId, beat });
};

export const useWaveformMarkerDrag = (
    options: UseWaveformMarkerDragOptions
): {
    shiftBeats: number;
    isDraggingMarker: boolean;
    handlePointerDown: (event: PointerEvent<HTMLCanvasElement>) => void;
    handlePointerMove: (event: PointerEvent<HTMLCanvasElement>) => void;
    finishMarkerDrag: (event: PointerEvent<HTMLCanvasElement>) => void;
    cancelMarkerDrag: (event: PointerEvent<HTMLCanvasElement>) => void;
    handleDoubleClick: (event: MouseEvent<HTMLCanvasElement>) => void;
    hasMoved: () => boolean;
    /** Gives up whatever drag there is, without an edit. */
    end: () => void;
} => {
    const { clipId, timeline } = options;
    const draggingMarkerRef = useRef<WaveformMarkerDragState | null>(null);
    const [held, setHeld] = useState<HeldPass | null>(null);
    const didDragRef = useRef(false);
    const stopWatchingRef = useRef<(() => void) | null>(null);

    // A clip change abandons the hold along with the drag.
    const [heldClipId, setHeldClipId] = useState(clipId);
    if (heldClipId !== clipId) {
        setHeldClipId(clipId);
        setHeld(null);
    }

    useEffect(() => {
        didDragRef.current = false;
        draggingMarkerRef.current = null;
        return () => stopWatching(stopWatchingRef);
    }, [clipId]);

    let shiftBeats = 0;
    if (held !== null) {
        shiftBeats = held.originBeat - timeline.originBeatOfPass(held.id);
    }

    const context: WaveformMarkerDragContext = {
        ...options,
        shiftBeats,
        draggingMarkerRef,
        stopWatchingRef,
        didDragRef,
        setHeld,
    };
    return {
        shiftBeats,
        isDraggingMarker: held !== null,
        handlePointerDown: (event) => handleMarkerPointerDown(context, event),
        handlePointerMove: (event) => handleMarkerPointerMove(context, event),
        finishMarkerDrag: (event) => {
            if (isDragPointer(context, event)) {
                finishMarkerDrag(context);
            }
        },
        cancelMarkerDrag: (event) => {
            if (isDragPointer(context, event)) {
                cancelMarkerDrag(context);
            }
        },
        handleDoubleClick: (event) => handleMarkerDoubleClick(context, event),
        // The dragged beat is set only once the pointer has passed the drag threshold.
        hasMoved: () => draggingMarkerRef.current !== null && draggingMarkerRef.current.warpedBeat !== null,
        end: () => {
            if (draggingMarkerRef.current !== null) {
                cancelMarkerDrag(context);
            }
        },
    };
};
