import { type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useRef } from 'react';

export type VirtualKeyboardPointerInput = {
    triggerNoteOn: (midiNote: number) => void;
    triggerNoteOff: (midiNote: number) => void;
};

export type VirtualKeyboardPointerHandlers = {
    onWhitePointerDown: (midiNote: number, event: ReactPointerEvent<HTMLDivElement>) => void;
    onWhitePointerUp: (midiNote: number, event: ReactPointerEvent<HTMLDivElement>) => void;
    onWhitePointerEnter: (midiNote: number, event: ReactPointerEvent<HTMLDivElement>) => void;
    onBlackPointerDown: (midiNote: number, event: ReactPointerEvent<HTMLDivElement>) => void;
    onBlackPointerUp: (midiNote: number, event: ReactPointerEvent<HTMLDivElement>) => void;
    onBlackPointerEnter: (midiNote: number, event: ReactPointerEvent<HTMLDivElement>) => void;
    glideToPoint: (event: ReactPointerEvent<HTMLDivElement>) => void;
};

export type VirtualKeyboardPointer = {
    handlers: VirtualKeyboardPointerHandlers;
    clearMouseNote: () => void;
};

/**
 * Resolve the key under a viewport point via hit-testing.
 *
 * `onWhitePointerDown` calls `setPointerCapture`, and per W3C Pointer Events a
 * captured pointer retargets boundary events to the capture element — so no
 * neighbouring key ever receives `pointerenter`. `elementFromPoint` is a plain
 * hit-test, unaffected by capture, and respects z-order, so an overlapping black key
 * wins over the white key beneath it exactly as a real hover would.
 */
const midiNoteAtPoint = (clientX: number, clientY: number): number | null => {
    const hit = document.elementFromPoint(clientX, clientY);
    const key = hit?.closest<HTMLElement>('[data-midi-note]');
    if (!key) {
        return null;
    }
    const parsed = Number(key.dataset.midiNote);
    if (!Number.isInteger(parsed)) {
        return null;
    }
    return parsed;
};

export const useVirtualKeyboardPointer = ({
    triggerNoteOn,
    triggerNoteOff,
}: VirtualKeyboardPointerInput): VirtualKeyboardPointer => {
    const mouseNoteRef = useRef<number | null>(null);
    const latestHandlersRef = useRef({ triggerNoteOn, triggerNoteOff });
    useLayoutEffect(() => {
        latestHandlersRef.current = { triggerNoteOn, triggerNoteOff };
    });

    /**
     * Glide the held mouse note to `midiNote` while the primary button is down.
     * Re-entering the note that is already sounding (mouseNoteRef.current) is a no-op, so
     * dragging off a key and back onto it — including across an overlapping black key —
     * sustains the note instead of re-triggering a fresh noteOff/noteOn.
     */
    const glideTo = (midiNote: number, event: ReactPointerEvent<HTMLDivElement>): void => {
        if (event.buttons !== 1 || mouseNoteRef.current === null || mouseNoteRef.current === midiNote) {
            return;
        }
        triggerNoteOff(mouseNoteRef.current);
        mouseNoteRef.current = midiNote;
        triggerNoteOn(midiNote);
    };

    /** Glide the held note to whichever key the pointer is currently over. */
    const glideToPoint = (event: ReactPointerEvent<HTMLDivElement>): void => {
        if (event.buttons !== 1 || mouseNoteRef.current === null) {
            return;
        }
        const midiNote = midiNoteAtPoint(event.clientX, event.clientY);
        if (midiNote === null || midiNote === mouseNoteRef.current) {
            return;
        }
        triggerNoteOff(mouseNoteRef.current);
        mouseNoteRef.current = midiNote;
        triggerNoteOn(midiNote);
    };

    const onWhitePointerDown = (midiNote: number, event: ReactPointerEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        if (mouseNoteRef.current !== null && mouseNoteRef.current !== midiNote) {
            triggerNoteOff(mouseNoteRef.current);
        }
        mouseNoteRef.current = midiNote;
        triggerNoteOn(midiNote);
    };

    const onWhitePointerUp = (midiNote: number, event: ReactPointerEvent<HTMLDivElement>): void => {
        event.preventDefault();
        if (mouseNoteRef.current === midiNote) {
            triggerNoteOff(midiNote);
            mouseNoteRef.current = null;
        }
    };

    const onWhitePointerEnter = (midiNote: number, event: ReactPointerEvent<HTMLDivElement>): void => {
        glideTo(midiNote, event);
    };

    const onBlackPointerDown = (midiNote: number, event: ReactPointerEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        if (mouseNoteRef.current !== null && mouseNoteRef.current !== midiNote) {
            triggerNoteOff(mouseNoteRef.current);
        }
        mouseNoteRef.current = midiNote;
        triggerNoteOn(midiNote);
    };

    const onBlackPointerUp = (midiNote: number, event: ReactPointerEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        if (mouseNoteRef.current === midiNote) {
            triggerNoteOff(midiNote);
            mouseNoteRef.current = null;
        }
    };

    const onBlackPointerEnter = (midiNote: number, event: ReactPointerEvent<HTMLDivElement>): void => {
        glideTo(midiNote, event);
    };

    // Release the held mouse note on global pointer-up (handles releasing outside the panel)
    // and on pointer-cancel. A touch/pen pointer interrupted by the browser (OS gesture
    // takeover, palm rejection, pointer-capture loss) fires `pointercancel` — not `pointerup`
    // — so without this the started noteOn would leak an audible hung note.
    useEffect(() => {
        const releaseHeldMouseNote = (): void => {
            if (mouseNoteRef.current !== null) {
                latestHandlersRef.current.triggerNoteOff(mouseNoteRef.current);
                mouseNoteRef.current = null;
            }
        };
        window.addEventListener('pointerup', releaseHeldMouseNote);
        window.addEventListener('pointercancel', releaseHeldMouseNote);
        return () => {
            window.removeEventListener('pointerup', releaseHeldMouseNote);
            window.removeEventListener('pointercancel', releaseHeldMouseNote);
        };
    }, []);

    return {
        handlers: {
            onWhitePointerDown,
            onWhitePointerUp,
            onWhitePointerEnter,
            onBlackPointerDown,
            onBlackPointerUp,
            onBlackPointerEnter,
            glideToPoint,
        },
        clearMouseNote: () => {
            mouseNoteRef.current = null;
        },
    };
};
