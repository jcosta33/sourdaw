import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { cancelActiveTimelineGesture } from '#/modules/Arrangement/useCases';
import { resumeEngine } from '#/modules/AudioEngine/useCases';
import { projectStore } from '#/modules/Project/stores';

import { setVirtualKeyboardOctave } from '../../../useCases/togglePanel/panelToggles/setVirtualKeyboardOctave';

import {
    classifyKeydown,
    consumeKeyEvent,
    KEYBOARD_BLACK_MAP,
    KEYBOARD_WHITE_MAP,
    OCTAVE_UP_CODE,
} from './keyboardKeys';

type KeyboardInputSnapshot = {
    octave: number;
    onClose: (() => void) | undefined;
    triggerNoteOn: (midiNote: number) => void;
    triggerNoteOff: (midiNote: number) => void;
};

type KeyboardInputContext = {
    panelRef: RefObject<HTMLDivElement | null>;
    keyboardInputRef: RefObject<KeyboardInputSnapshot>;
    heldKeysRef: RefObject<Set<string>>;
    heldKeyNotesRef: RefObject<Map<string, number>>;
    heldKeybedNotesRef: RefObject<Map<string, number>>;
};

/**
 * macOS never delivers keyup for a key released while Cmd is held, so a note started
 * from the computer keyboard would sound until blur. Releasing Cmd is the last chance to
 * silence them. Scoped to keyboard-held notes: a note held by the mouse is unaffected.
 */
const releaseKeyboardHeldNotes = (context: KeyboardInputContext): void => {
    const heldNotes = new Set([
        ...context.heldKeyNotesRef.current.values(),
        ...context.heldKeybedNotesRef.current.values(),
    ]);
    context.heldKeysRef.current.clear();
    context.heldKeyNotesRef.current.clear();
    context.heldKeybedNotesRef.current.clear();
    for (const midiNote of heldNotes) {
        context.keyboardInputRef.current.triggerNoteOff(midiNote);
    }
};

const resumeVirtualKeyboardEngine = (): void => {
    // Consuming the key starves the window gesture listener that resumes a
    // suspended AudioContext, so the keyboard resumes the engine itself.
    Promise.resolve(resumeEngine()).catch((error: unknown) => {
        logger.warn('[Audio] Virtual keyboard engine resume failed:', error);
    });
};

const handleOctaveKey = (event: KeyboardEvent, context: KeyboardInputContext): void => {
    // Guard OS key-repeat so a held Z/X shifts the octave once per physical press.
    if (!event.repeat) {
        setVirtualKeyboardOctave(context.keyboardInputRef.current.octave + (event.code === OCTAVE_UP_CODE ? 1 : -1));
    }
};

const handleNoteKey = (event: KeyboardEvent, context: KeyboardInputContext): void => {
    const code = event.code;
    const semitone = KEYBOARD_WHITE_MAP[code] ?? KEYBOARD_BLACK_MAP[code];
    if (semitone === undefined || context.heldKeysRef.current.has(code)) {
        return;
    }
    context.heldKeysRef.current.add(code);
    const midiNote = (context.keyboardInputRef.current.octave + 1) * 12 + semitone;
    context.heldKeyNotesRef.current.set(code, midiNote);
    resumeVirtualKeyboardEngine();
    context.keyboardInputRef.current.triggerNoteOn(midiNote);
};

const handleKeyDown = (event: KeyboardEvent, context: KeyboardInputContext): void => {
    if (projectStore.value?.loading === true) {
        return;
    }
    const rule = classifyKeydown(event, context.panelRef.current);
    if (rule === 'passthrough' || rule === 'control') {
        return;
    }
    consumeKeyEvent(event);
    if (rule === 'close') {
        // An in-progress timeline gesture is the topmost thing Escape dismisses.
        if (!cancelActiveTimelineGesture()) {
            context.keyboardInputRef.current.onClose?.();
        }
        return;
    }
    if (rule === 'octave') {
        handleOctaveKey(event, context);
        return;
    }
    if (rule === 'note') {
        handleNoteKey(event, context);
    }
};

// Keys a focused control handles natively reach it, but must not go on to window
// listeners. React's root listener sits below `document`, so the control has already
// reacted by the time this runs.
const handleControlKeyDown = (event: KeyboardEvent, context: KeyboardInputContext): void => {
    if (classifyKeydown(event, context.panelRef.current) === 'control') {
        event.stopPropagation();
    }
};

const handleKeyUp = (event: KeyboardEvent, context: KeyboardInputContext): void => {
    if (event.key === 'Meta') {
        releaseKeyboardHeldNotes(context);
        return;
    }
    const code = event.code;
    context.heldKeysRef.current.delete(code);

    // Release the exact note this key fired on, not one recomputed at the current octave,
    // so an octave shift while the key was held cannot leak the original noteOn.
    const heldNote = context.heldKeyNotesRef.current.get(code);
    if (heldNote === undefined) {
        return;
    }
    consumeKeyEvent(event);
    context.heldKeyNotesRef.current.delete(code);
    context.keyboardInputRef.current.triggerNoteOff(heldNote);
};

type VirtualKeyboardInputArgs = {
    octave: number;
    onClose: (() => void) | undefined;
    triggerNoteOn: (midiNote: number) => void;
    triggerNoteOff: (midiNote: number) => void;
    panelRef: RefObject<HTMLDivElement | null>;
};

export type VirtualKeyboardInput = {
    clearHeldKeyboardState: () => void;
    triggerKeybedNoteOn: (activationKey: string, midiNote: number) => void;
    triggerKeybedNoteOff: (activationKey: string) => void;
    releaseKeybedNotes: () => void;
};

const startKeybedNote = (
    heldKeybedNotes: Map<string, number>,
    snapshot: KeyboardInputSnapshot,
    activationKey: string,
    midiNote: number
): void => {
    if (projectStore.value?.loading === true || heldKeybedNotes.has(activationKey)) {
        return;
    }
    heldKeybedNotes.set(activationKey, midiNote);
    resumeVirtualKeyboardEngine();
    snapshot.triggerNoteOn(midiNote);
};

const stopKeybedNote = (
    heldKeybedNotes: Map<string, number>,
    snapshot: KeyboardInputSnapshot,
    activationKey: string
): void => {
    const heldNote = heldKeybedNotes.get(activationKey);
    if (heldNote === undefined) {
        return;
    }
    heldKeybedNotes.delete(activationKey);
    for (const remainingNote of heldKeybedNotes.values()) {
        if (remainingNote === heldNote) {
            return;
        }
    }
    snapshot.triggerNoteOff(heldNote);
};

const releaseAllKeybedNotes = (heldKeybedNotes: Map<string, number>, snapshot: KeyboardInputSnapshot): void => {
    if (heldKeybedNotes.size === 0) {
        return;
    }
    const heldNotes = new Set(heldKeybedNotes.values());
    heldKeybedNotes.clear();
    for (const midiNote of heldNotes) {
        snapshot.triggerNoteOff(midiNote);
    }
};

export const useVirtualKeyboardInput = ({
    octave,
    onClose,
    triggerNoteOn,
    triggerNoteOff,
    panelRef,
}: VirtualKeyboardInputArgs): VirtualKeyboardInput => {
    const heldKeysRef = useRef<Set<string>>(new Set());
    /**
     * MIDI note each held computer-keyboard key fired on, captured at noteOn time.
     * keyup releases the exact note that was started, so an octave shift (Z/X) while a key
     * is held does not leak the original noteOn by computing a noteOff at the new octave.
     */
    const heldKeyNotesRef = useRef<Map<string, number>>(new Map());
    // Separate from heldKeyNotesRef so keybed blur never releases computer-keyboard or pointer notes.
    const heldKeybedNotesRef = useRef<Map<string, number>>(new Map());
    /**
     * The long-lived window listeners read the latest render's values through this
     * ref, so they subscribe once instead of re-subscribing on every octave change
     * (which would also drop key events between unsubscribe and resubscribe).
     */
    const keyboardInputRef = useRef({ octave, onClose, triggerNoteOn, triggerNoteOff });
    useLayoutEffect(() => {
        keyboardInputRef.current = { octave, onClose, triggerNoteOn, triggerNoteOff };
    });

    // Capture phase on window runs before any target or bubble listener, which is what lets
    // the open keyboard claim keys from the global shortcut layer and every other surface.
    useEffect(() => {
        const context: KeyboardInputContext = {
            panelRef,
            keyboardInputRef,
            heldKeysRef,
            heldKeyNotesRef,
            heldKeybedNotesRef,
        };
        const onKeyDown = (event: KeyboardEvent): void => handleKeyDown(event, context);
        const onKeyUp = (event: KeyboardEvent): void => handleKeyUp(event, context);
        const onControlKeyDown = (event: KeyboardEvent): void => handleControlKeyDown(event, context);
        window.addEventListener('keydown', onKeyDown, { capture: true });
        window.addEventListener('keyup', onKeyUp, { capture: true });
        document.addEventListener('keydown', onControlKeyDown);
        return () => {
            document.removeEventListener('keydown', onControlKeyDown);
            window.removeEventListener('keydown', onKeyDown, { capture: true });
            window.removeEventListener('keyup', onKeyUp, { capture: true });
        };
    }, [panelRef]);

    return {
        clearHeldKeyboardState: () => {
            heldKeysRef.current.clear();
            heldKeyNotesRef.current.clear();
            heldKeybedNotesRef.current.clear();
        },
        triggerKeybedNoteOn: (activationKey: string, midiNote: number) =>
            startKeybedNote(heldKeybedNotesRef.current, keyboardInputRef.current, activationKey, midiNote),
        triggerKeybedNoteOff: (activationKey: string) =>
            stopKeybedNote(heldKeybedNotesRef.current, keyboardInputRef.current, activationKey),
        releaseKeybedNotes: () => releaseAllKeybedNotes(heldKeybedNotesRef.current, keyboardInputRef.current),
    };
};
