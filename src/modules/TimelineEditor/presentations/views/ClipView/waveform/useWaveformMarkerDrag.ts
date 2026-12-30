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

import { type WaveformTimeline } from '../../../helpers/waveformTimeline';
import { type useWarpMarkerDragPreview } from '../../../hooks/useWarpMarkerDragPreview';
import { isInWaveBand, resolveWaveformLayout } from '../../../renderers/waveform/waveformLayout';

import { type WaveformWarpState } from './waveformModel';

const HIT_REACH = 8;
const DRAG_THRESHOLD = 4;

type WaveformMarkerDragState = {
    id: string;
    startX: number;
    heldOrigin: number;
    warpedBeat: number | null;
};

type UseWaveformMarkerDragOptions = {
    clipId: string;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    leftBeatRef: RefObject<number>;
    markerDrag: ReturnType<typeof useWarpMarkerDragPreview>;
    warpState: WaveformWarpState;
    timeline: WaveformTimeline;
    /** Where the file starts in the song under another warp state. */
    readOriginBeat: (warpState: WaveformWarpState) => number;
    beatWidth: number;
};

type WaveformMarkerDragContext = UseWaveformMarkerDragOptions & {
    shiftBeats: number;
    draggingMarkerRef: RefObject<WaveformMarkerDragState | null>;
    didDragRef: RefObject<boolean>;
    setHeldOrigin: Dispatch<SetStateAction<number | null>>;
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

const songBeatAt = (context: WaveformMarkerDragContext, x: number): number =>
    context.leftBeatRef.current - context.shiftBeats + x / context.beatWidth;

const hitTestWaveformMarker = (
    context: WaveformMarkerDragContext,
    x: number
): WaveformWarpState['markers'][number] | null => {
    const beat = songBeatAt(context, x);
    const reach = HIT_REACH / context.beatWidth;
    return (
        context.warpState.markers.find(
            (marker) => Math.abs(context.timeline.songBeatOfFileBeat(marker.warpedBeat) - beat) < reach
        ) ?? null
    );
};

const handleMarkerPointerDown = (context: WaveformMarkerDragContext, event: PointerEvent<HTMLCanvasElement>): void => {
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
    const heldOrigin = context.timeline.fileOriginBeat;
    context.leftBeatRef.current -= context.shiftBeats;
    context.markerDrag.begin(hit.id);
    context.draggingMarkerRef.current = { id: hit.id, startX: pointer.x, heldOrigin, warpedBeat: null };
    context.setHeldOrigin(heldOrigin);
    (event.target as HTMLCanvasElement).setPointerCapture(event.pointerId);
    event.preventDefault();
};

const handleMarkerPointerMove = (context: WaveformMarkerDragContext, event: PointerEvent<HTMLCanvasElement>): void => {
    const drag = context.draggingMarkerRef.current;
    if (!drag) {
        return;
    }
    const { x } = readPointer(context.canvasRef.current, event);
    if (Math.abs(x - drag.startX) > DRAG_THRESHOLD) {
        context.didDragRef.current = true;
    }
    if (context.didDragRef.current) {
        const newBeat = Math.max(0, context.leftBeatRef.current + x / context.beatWidth - drag.heldOrigin);
        drag.warpedBeat = newBeat;
        context.markerDrag.move(drag.id, newBeat);
    }
};

const endMarkerDrag = (context: WaveformMarkerDragContext): void => {
    context.draggingMarkerRef.current = null;
    context.setHeldOrigin(null);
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
    context.leftBeatRef.current -= drag.heldOrigin - context.readOriginBeat(moved);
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

const handleMarkerDoubleClick = (context: WaveformMarkerDragContext, event: MouseEvent<HTMLCanvasElement>): void => {
    const pointer = readPointer(context.canvasRef.current, event);
    if (!context.warpState.enabled || context.didDragRef.current || !pointer.inWave) {
        return;
    }
    const hitMarker = hitTestWaveformMarker(context, pointer.x);
    if (hitMarker) {
        void removeWarpMarker(context.clipId, hitMarker.id);
        return;
    }
    const beat = context.timeline.fileBeatAt(songBeatAt(context, pointer.x));
    void addManualWarpMarker({ clipId: context.clipId, beat });
};

export const useWaveformMarkerDrag = (
    options: UseWaveformMarkerDragOptions
): {
    shiftBeats: number;
    isDraggingMarker: boolean;
    handlePointerDown: (event: PointerEvent<HTMLCanvasElement>) => void;
    handlePointerMove: (event: PointerEvent<HTMLCanvasElement>) => void;
    finishMarkerDrag: () => void;
    cancelMarkerDrag: () => void;
    handleDoubleClick: (event: MouseEvent<HTMLCanvasElement>) => void;
} => {
    const { clipId, timeline } = options;
    const draggingMarkerRef = useRef<WaveformMarkerDragState | null>(null);
    const [heldOrigin, setHeldOrigin] = useState<number | null>(null);
    const didDragRef = useRef(false);

    // A clip change abandons the hold along with the drag.
    const [heldClipId, setHeldClipId] = useState(clipId);
    if (heldClipId !== clipId) {
        setHeldClipId(clipId);
        setHeldOrigin(null);
    }

    useEffect(() => {
        didDragRef.current = false;
        draggingMarkerRef.current = null;
    }, [clipId]);

    let shiftBeats = 0;
    if (heldOrigin !== null) {
        shiftBeats = heldOrigin - timeline.fileOriginBeat;
    }

    const context: WaveformMarkerDragContext = {
        ...options,
        shiftBeats,
        draggingMarkerRef,
        didDragRef,
        setHeldOrigin,
    };
    return {
        shiftBeats,
        isDraggingMarker: heldOrigin !== null,
        handlePointerDown: (event) => handleMarkerPointerDown(context, event),
        handlePointerMove: (event) => handleMarkerPointerMove(context, event),
        finishMarkerDrag: () => finishMarkerDrag(context),
        cancelMarkerDrag: () => cancelMarkerDrag(context),
        handleDoubleClick: (event) => handleMarkerDoubleClick(context, event),
    };
};
