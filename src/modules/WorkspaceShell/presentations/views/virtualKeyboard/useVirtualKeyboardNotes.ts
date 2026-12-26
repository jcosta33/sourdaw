import {
    type Dispatch,
    type RefObject,
    type SetStateAction,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { logger } from '#/infra/logger/appLogger';
import { triggerLiveNoteOn, triggerLiveNoteOff } from '#/modules/MIDI/useCases';

/**
 * MIDI channel passed to the live-note use cases. 0 = omni: the AudioEngine routes the
 * note to the currently selected track (see MIDI/useCases/triggerLiveNoteOn.ts).
 */
export const OMNI_CHANNEL = 0;
export const LIVE_NOTE_FAILURE_MESSAGE = 'Note could not be played.';

type LiveNoteOperation = 'on' | 'off';

export const handleLiveNotePromise = (operation: LiveNoteOperation, promise: Promise<void>): void => {
    void promise.catch((error: unknown) => {
        logger.warn(`[MIDI] Virtual keyboard note-${operation} failed:`, error);
    });
};

type NotesContext = {
    velocity: number;
    pressedNotesRef: RefObject<Set<number>>;
    pendingNoteOnAttemptsRef: RefObject<Map<number, symbol>>;
    setPressed: (updater: (prev: Set<number>) => Set<number>) => void;
    setLiveNoteStatus: Dispatch<SetStateAction<string | null>>;
};

const startKeyboardNote = (midiNote: number, context: NotesContext): void => {
    if (midiNote < 0 || midiNote > 127) {
        return;
    }
    const attempt = Symbol();
    context.pendingNoteOnAttemptsRef.current.set(midiNote, attempt);
    void (async () => {
        try {
            await triggerLiveNoteOn(OMNI_CHANNEL, midiNote, context.velocity);
            if (context.pendingNoteOnAttemptsRef.current.get(midiNote) === attempt) {
                context.pendingNoteOnAttemptsRef.current.delete(midiNote);
            }
            // A note played: the engine has recovered, so clear any lingering failure
            // banner and restore the keyboard-shortcut hint.
            context.setLiveNoteStatus(null);
        } catch (error: unknown) {
            logger.warn('[MIDI] Virtual keyboard note-on failed:', error);
            if (context.pendingNoteOnAttemptsRef.current.get(midiNote) !== attempt) {
                return;
            }
            context.pendingNoteOnAttemptsRef.current.delete(midiNote);
            context.setPressed((prev) => {
                if (!prev.has(midiNote)) {
                    return prev;
                }
                const next = new Set(prev);
                next.delete(midiNote);
                return next;
            });
            // Defense in depth: the engine un-registers a note whose awaited processing
            // rejected, but a synchronous failure after registration would still leak it.
            handleLiveNotePromise('off', triggerLiveNoteOff(OMNI_CHANNEL, midiNote));
            context.setLiveNoteStatus((current) => current ?? LIVE_NOTE_FAILURE_MESSAGE);
        }
    })();
    context.setPressed((prev) => {
        if (prev.has(midiNote)) {
            return prev;
        }
        const next = new Set(prev);
        next.add(midiNote);
        return next;
    });
};

const stopKeyboardNote = (midiNote: number, context: NotesContext): void => {
    context.pendingNoteOnAttemptsRef.current.delete(midiNote);
    handleLiveNotePromise('off', triggerLiveNoteOff(OMNI_CHANNEL, midiNote));
    context.setPressed((prev) => {
        if (!prev.has(midiNote)) {
            return prev;
        }
        const next = new Set(prev);
        next.delete(midiNote);
        return next;
    });
};

export type VirtualKeyboardNotes = {
    pressedNotes: Set<number>;
    liveNoteStatus: string | null;
    triggerNoteOn: (midiNote: number) => void;
    triggerNoteOff: (midiNote: number) => void;
    releaseAllHeldNotes: () => void;
    releaseSoundingNotes: () => void;
    clearPendingNoteOnAttempts: () => void;
};

export const useVirtualKeyboardNotes = (velocity: number): VirtualKeyboardNotes => {
    const [pressedNotes, setPressedNotes] = useState<Set<number>>(() => new Set());
    const [liveNoteStatus, setLiveNoteStatus] = useState<string | null>(null);
    /**
     * Latest pressedNotes, mirrored into a ref so teardown handlers (unmount cleanup,
     * visibilitychange→hidden, window.blur) release the notes that are actually held now
     * instead of an empty set.
     *
     * The ref is written SYNCHRONOUSLY by setPressed — the single write path for the
     * held-note set — in the same step as setPressedNotes, so it is never stale relative
     * to the state even before React commits or flushes effects. A teardown event that
     * fires between a note-on and the next commit therefore still sees the held note.
     */
    const pressedNotesRef = useRef<Set<number>>(pressedNotes);
    // Prevent a late rejection from rolling back a newer press of the same MIDI note.
    const pendingNoteOnAttemptsRef = useRef<Map<number, symbol>>(new Map());

    /**
     * Update the held-note set and its ref atomically. Writing the ref in the same
     * synchronous tick as setPressedNotes keeps pressedNotesRef.current current the instant
     * a note is added or removed, which is what makes teardown release deterministic. Every
     * mutation of pressedNotes goes through here so the ref and the state cannot diverge.
     */
    const setPressed = (updater: (prev: Set<number>) => Set<number>): void => {
        const next = updater(pressedNotesRef.current);
        pressedNotesRef.current = next;
        setPressedNotes(next);
    };

    const context: NotesContext = {
        velocity,
        pressedNotesRef,
        pendingNoteOnAttemptsRef,
        setPressed,
        setLiveNoteStatus,
    };
    const triggerNoteOn = (midiNote: number): void => startKeyboardNote(midiNote, context);
    const triggerNoteOff = (midiNote: number): void => stopKeyboardNote(midiNote, context);

    /**
     * Release every sounding note and clear all held-key bookkeeping. Reads the live
     * pressedNotes via the ref so it works from teardown handlers whose closures predate
     * the current pressed set. Calling triggerLiveNoteOff directly (not triggerNoteOff)
     * avoids one setState per note; the single setPressedNotes(new Set()) settles UI state.
     */
    const releaseAllHeldNotes = (): void => {
        pendingNoteOnAttemptsRef.current.clear();
        for (const midiNote of pressedNotesRef.current) {
            handleLiveNotePromise('off', triggerLiveNoteOff(OMNI_CHANNEL, midiNote));
        }
        if (pressedNotesRef.current.size > 0) {
            setPressed(() => new Set());
        }
    };

    const releaseSoundingNotes = (): void => {
        for (const midiNote of pressedNotesRef.current) {
            handleLiveNotePromise('off', triggerLiveNoteOff(OMNI_CHANNEL, midiNote));
        }
    };

    const clearPendingNoteOnAttempts = (): void => {
        pendingNoteOnAttemptsRef.current.clear();
    };

    return {
        pressedNotes,
        liveNoteStatus,
        triggerNoteOn,
        triggerNoteOff,
        releaseAllHeldNotes,
        releaseSoundingNotes,
        clearPendingNoteOnAttempts,
    };
};

type VirtualKeyboardTeardownControls = {
    releaseHeldNotes: () => void;
    clearPendingNoteOnAttempts: () => void;
    releaseSoundingNotes: () => void;
};

/**
 * Release all held notes when the component unmounts, the tab is hidden, or the window
 * loses focus — otherwise a note held at that moment leaks a noteOn the matching keyup
 * never fires for (an audible hung note). visibilitychange + window blur cover tab
 * switches and app focus loss; the cleanup covers unmount.
 */
export const useVirtualKeyboardTeardown = (controls: VirtualKeyboardTeardownControls): void => {
    const controlsRef = useRef(controls);
    useLayoutEffect(() => {
        controlsRef.current = controls;
    });

    useEffect(() => {
        const releaseOnHidden = (): void => {
            if (document.visibilityState === 'hidden') {
                controlsRef.current.releaseHeldNotes();
            }
        };
        const releaseOnBlur = (): void => {
            controlsRef.current.releaseHeldNotes();
        };
        document.addEventListener('visibilitychange', releaseOnHidden);
        window.addEventListener('blur', releaseOnBlur);
        return () => {
            document.removeEventListener('visibilitychange', releaseOnHidden);
            window.removeEventListener('blur', releaseOnBlur);
            controlsRef.current.clearPendingNoteOnAttempts();
            // Final teardown: silence anything still sounding so unmount cannot leave a hung note.
            controlsRef.current.releaseSoundingNotes();
        };
    }, []);
};
