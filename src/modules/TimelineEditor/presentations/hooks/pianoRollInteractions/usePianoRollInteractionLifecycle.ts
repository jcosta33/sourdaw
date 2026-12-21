import { type Dispatch, type SetStateAction, useLayoutEffect, useRef } from 'react';

import { beginAudioPreviewIntent, playAuditionNote } from '#/modules/AudioEngine/useCases';

import { INITIAL_DRAG_STATE, type DragState } from '../../helpers/pianoRollConstants';
import { type PianoRollNoteHit } from '../../renderers/pianoRoll/pianoRollGeometry';

import {
    type PianoRollInteractionArgs,
    type PianoRollInteractionRefs,
    resolveTrackIdForClip,
} from './interactionModel';

export function usePianoRollInteractionRefs(args: PianoRollInteractionArgs): PianoRollInteractionRefs {
    const { lassoPathRef, rubberBandRef, rowHeight } = args;
    const dragRef = useRef<DragState>({ ...INITIAL_DRAG_STATE, mode: 'none' });
    const paintNotesRef = useRef<Set<string>>(new Set());
    const previousRowHeightRef = useRef(rowHeight);
    useLayoutEffect(() => {
        const ratio = rowHeight / previousRowHeightRef.current;
        previousRowHeightRef.current = rowHeight;
        if (ratio === 1) {
            return;
        }
        dragRef.current.startY *= ratio;
        const lassoPath = lassoPathRef.current;
        if (lassoPath) {
            lassoPathRef.current = lassoPath.map((point) => ({ x: point.x, y: point.y * ratio }));
        }
        const band = rubberBandRef.current;
        if (band) {
            rubberBandRef.current = { ...band, y: band.y * ratio, h: band.h * ratio };
        }
    }, [rowHeight, rubberBandRef, lassoPathRef]);
    const auditionRef = useRef<(() => void) | null>(null);
    /** R-A13: debounce timer for note-hover audition. */
    const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const hoverIntentRef = useRef<PianoRollInteractionRefs['hoverIntentRef']['current']>(null);
    /** R-A13: ID of the note currently under the debounce timer. */
    const hoverNoteIdRef = useRef<string | null>(null);
    /** Auto-stop timer for the audition the hover preview started. */
    const previewStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    /** Stop function for that audition, so unmount can end a sounding preview. */
    const previewStopRef = useRef<(() => void) | null>(null);
    // Default drag in empty area starts a rubber-band selection (DAW
    // convention). A click without drag still stamps a note at the clicked
    // grid cell; we stash the intended pitch/beat here so the mouse-up handler
    // can commit a stamp when no meaningful drag occurred.
    const pendingStampRef = useRef<PianoRollInteractionRefs['pendingStampRef']['current']>(null);
    // The cell the current click sequence stamped. A double-click on empty grid
    // lands its second click on that fresh note; the dblclick must not delete
    // it. Matched by cell, not id, because a frozen-take stamp is inserted
    // asynchronously and has no id here. The cell was empty when the sequence
    // began, so no earlier note can share it.
    const stampedByClickRef = useRef<{ pitch: number; beat: number } | null>(null);

    const cancelLasso = (): boolean => {
        if (dragRef.current.mode !== 'lasso') {
            return false;
        }
        lassoPathRef.current = null;
        pendingStampRef.current = null;
        dragRef.current = INITIAL_DRAG_STATE;
        return true;
    };

    return {
        dragRef,
        paintNotesRef,
        auditionRef,
        hoverTimerRef,
        hoverIntentRef,
        hoverNoteIdRef,
        previewStopTimerRef,
        previewStopRef,
        pendingStampRef,
        stampedByClickRef,
        cancelLasso,
    };
}

export function attachPianoRollWheelZoom(
    canvas: HTMLCanvasElement | null,
    setZoom: Dispatch<SetStateAction<number>>
): (() => void) | undefined {
    if (!canvas) {
        return undefined;
    }
    const onWheel = (event: WheelEvent): void => {
        if (event.ctrlKey || event.metaKey) {
            event.preventDefault();
            const isPinch = Math.abs(event.deltaY) < 10;
            const sensitivity = isPinch ? 0.008 : 0.002;
            setZoom((prev) => Math.max(0.25, Math.min(4, prev - event.deltaY * sensitivity)));
        }
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => {
        canvas.removeEventListener('wheel', onWheel);
    };
}

export function attachPianoRollWindowBlurCancel(cancelLasso: () => void): () => void {
    const onBlur = (): void => {
        cancelLasso();
    };
    window.addEventListener('blur', onBlur);
    return () => {
        window.removeEventListener('blur', onBlur);
        cancelLasso();
    };
}

// Closing the clip view while a hover preview is pending (or sounding) must
// not fire `playAuditionNote` into an editor that no longer exists: the
// stray note has no visible source and nothing left to stop it. Cancel the
// pending debounce, and stop every audition this hook started — the hover
// preview above, and a note still held from a mousedown whose mouseup will
// never arrive on an unmounted canvas.
export function stopPianoRollAuditionsOnUnmount(refs: PianoRollInteractionRefs): () => void {
    return () => {
        if (refs.hoverTimerRef.current !== null) {
            clearTimeout(refs.hoverTimerRef.current);
            refs.hoverTimerRef.current = null;
        }
        refs.hoverIntentRef.current?.release();
        refs.hoverIntentRef.current = null;
        refs.hoverNoteIdRef.current = null;
        if (refs.previewStopTimerRef.current !== null) {
            clearTimeout(refs.previewStopTimerRef.current);
            refs.previewStopTimerRef.current = null;
        }
        refs.previewStopRef.current?.();
        refs.previewStopRef.current = null;
        refs.auditionRef.current?.();
        refs.auditionRef.current = null;
    };
}

export function clearHoverAudition(refs: PianoRollInteractionRefs): void {
    if (refs.hoverTimerRef.current !== null) {
        clearTimeout(refs.hoverTimerRef.current);
        refs.hoverTimerRef.current = null;
    }
    refs.hoverIntentRef.current?.release();
    refs.hoverIntentRef.current = null;
    refs.hoverNoteIdRef.current = null;
}

function scheduleHoverAudition(refs: PianoRollInteractionRefs, hit: PianoRollNoteHit, trackId: string): void {
    const intent = beginAudioPreviewIntent();
    refs.hoverIntentRef.current = intent;
    refs.hoverNoteIdRef.current = hit.note.id;
    const abort = (): void => {
        clearTimeout(timer);
        if (refs.hoverIntentRef.current === intent) {
            refs.hoverIntentRef.current = null;
            refs.hoverTimerRef.current = null;
        }
    };
    const timer = setTimeout(() => {
        intent.signal.removeEventListener('abort', abort);
        if (refs.hoverIntentRef.current === intent) {
            refs.hoverIntentRef.current = null;
            refs.hoverTimerRef.current = null;
        }
        if (!intent.isCurrent()) {
            return;
        }
        const auditionTrackId = resolveTrackIdForClip(hit.ownerClipId, trackId);
        const stopNote = playAuditionNote(auditionTrackId, hit.note.pitch, hit.note.velocity, intent);
        const stop = (): void => {
            try {
                stopNote();
            } finally {
                intent.release();
            }
        };
        refs.previewStopRef.current = stop;
        const stopTimer = setTimeout(() => {
            if (refs.previewStopTimerRef.current === stopTimer) {
                refs.previewStopTimerRef.current = null;
            }
            if (refs.previewStopRef.current === stop) {
                refs.previewStopRef.current = null;
            }
            stop();
        }, 500);
        refs.previewStopTimerRef.current = stopTimer;
    }, 200);
    refs.hoverTimerRef.current = timer;
    intent.signal.addEventListener('abort', abort, { once: true });
    if (!intent.isCurrent()) {
        abort();
    }
}

export type HoverAuditionInput = {
    notePreviewEnabled: boolean;
    hit: PianoRollNoteHit | null;
    trackId: string;
    refs: PianoRollInteractionRefs;
};

export function updateHoverNotePreview(input: HoverAuditionInput): void {
    const { notePreviewEnabled, hit, trackId, refs } = input;
    if (notePreviewEnabled && hit?.edge === 'body') {
        if (refs.hoverNoteIdRef.current !== hit.note.id) {
            // Moved to a different note — clear existing timer and start fresh
            if (refs.hoverTimerRef.current !== null) {
                clearTimeout(refs.hoverTimerRef.current);
            }
            refs.hoverIntentRef.current?.release();
            scheduleHoverAudition(refs, hit, trackId);
        }
        return;
    }
    // No note under cursor — clear timer
    clearHoverAudition(refs);
}
