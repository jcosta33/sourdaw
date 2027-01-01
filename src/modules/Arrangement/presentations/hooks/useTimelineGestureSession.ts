import { type RefObject, useEffect, useRef } from 'react';

import { clipDragPreviewRef, previewDirtyFlag } from '../../stores/clipDragPreviewRef';
import { inlineMidiNotePreviewRef } from '../../stores/inlineMidiNotePreviewRef';
import { registerTimelineGestureCanceler } from '../../useCases/timelineInteractions/registerTimelineGestureCanceler';

export type TimelineGestureHandle = {
    hasActive: () => boolean;
    cancel: () => boolean;
};

type TimelineGestureSessionInput = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    surfaceVersion: number;
    gestures: readonly TimelineGestureHandle[];
};

/**
 * Owns the shared ephemeral preview refs and the cancellation lifecycle of every
 * timeline gesture: Escape/window blur/visibility, pointer leaving the canvas and
 * a changed surface version. Gesture owners clear their own drag state; this owner
 * decides whether any gesture is active and tears down the shared previews.
 */
export function useTimelineGestureSession(input: TimelineGestureSessionInput) {
    const { canvasRef, surfaceVersion, gestures } = input;
    const gesturesRef = useRef(gestures);

    const hasActiveGesture = (): boolean => gestures.some((gesture) => gesture.hasActive());

    const cancelActiveGesture = (): boolean => {
        if (!gesturesRef.current.some((gesture) => gesture.hasActive())) {
            return false;
        }
        // Every gesture previews through refs; project truth is only written at
        // commit (mouse-up). Cancelling therefore just discards the preview — no
        // history entry, original state already intact.
        for (const gesture of gesturesRef.current) {
            gesture.cancel();
        }
        inlineMidiNotePreviewRef.current = null;
        clipDragPreviewRef.current = null;
        previewDirtyFlag.value = true;
        if (canvasRef.current) {
            canvasRef.current.style.cursor = '';
        }
        return true;
    };

    const cancelGestureRef = useRef<() => boolean>(() => false);
    useEffect(() => {
        gesturesRef.current = gestures;
    });
    useEffect(() => {
        cancelGestureRef.current = cancelActiveGesture;
    });

    useEffect(() => {
        if (surfaceVersion > 0) {
            cancelGestureRef.current();
        }
    }, [surfaceVersion]);

    useEffect(() => {
        const cancel = (): boolean => cancelGestureRef.current();
        const unregister = registerTimelineGestureCanceler(cancel);
        const handleBlur = (): void => {
            cancel();
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                cancel();
            }
        };
        window.addEventListener('blur', handleBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            unregister();
            window.removeEventListener('blur', handleBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    return { hasActiveGesture, cancelActiveGesture };
}
