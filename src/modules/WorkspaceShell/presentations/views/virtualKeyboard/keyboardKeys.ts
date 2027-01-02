import {
    hasOpenModalSurface,
    isNativeTextEditableTarget,
    isWithinTransientSurface,
} from '#/modules/CommandInterface/useCases';
import { formatMidiNoteName } from '#/utils/noteNames';
import { isDragGestureActive, isPlainEscapePress } from '#/utils/UI/activeDragGesture';
import { isDeviceEditorControlTarget } from '#/utils/UI/isDeviceEditorControlTarget';

// ─── Layout constants ─────────────────────────────────────────────────────────

/** Width of each white key in px */
export const KEY_W = 28;
/** Width of each black key in px */
export const BLACK_KEY_W = 16;
/** Black key height as a % of white key height */
export const BLACK_KEY_H_RATIO = 0.62;

/** Number of white keys per octave */
const WHITES_PER_OCT = 7;
/**
 * Number of C octaves displayed (C-1 … C8).
 * C-1 = MIDI 0, C8 = MIDI 108.
 * That's 9 full octaves + 1 trailing C = 9*7+1 = 64 white keys.
 */
const TOTAL_OCTAVES = 9;
export const MIN_MIDI_NOTE = 0;
export const MAX_MIDI_NOTE = TOTAL_OCTAVES * 12;
export const TOTAL_WHITE_KEYS = TOTAL_OCTAVES * WHITES_PER_OCT + 1;
export const TOTAL_WIDTH_PX = TOTAL_WHITE_KEYS * KEY_W;

// ─── Music theory helpers ─────────────────────────────────────────────────────

/**
 * The seven white-key semitone offsets within an octave, in left-to-right order
 * (C D E F G A B). Single source of truth: the ordered array indexes white keys by
 * position; the Set answers white-key membership for a given semitone.
 */
const WHITE_SEMITONE_OFFSETS = [0, 2, 4, 5, 7, 9, 11];
export const WHITE_KEY_SEMITONES = new Set(WHITE_SEMITONE_OFFSETS);

/**
 * Semitone offset → left edge position as a fraction of KEY_W from the octave's C left edge.
 * Standard piano ratios (verified against Logic Pro / Ableton):
 *   White key width = 1 unit. Octave = 7 units wide.
 *   Black key width ≈ 0.57 units. Black key left edges:
 *   C#: 0.6 units from C left  → fraction = 0.6
 *   D#: 1.7 units from C left  → fraction = 1.7   (D starts at 1.0)
 *   F#: 3.6 units from C left  → fraction = 3.6   (F starts at 3.0)
 *   G#: 4.65 units              → fraction = 4.65  (G starts at 4.0)
 *   A#: 5.7 units               → fraction = 5.7   (A starts at 5.0)
 */
const BLACK_KEY_FRACS: Record<number, number> = {
    1: 0.6, // C#
    3: 1.67, // D#
    6: 3.6, // F#
    8: 4.65, // G#
    10: 5.7, // A#
};

/** Pre-built black-key geometry: midi note and absolute left offset. */
export type BlackKeyDef = {
    midi: number;
    leftPx: number;
};

/** The name a key announces: its pitch and octave, then its MIDI number. */
export function keyAriaLabel(midiNote: number): string {
    const pitchName = formatMidiNoteName(midiNote);
    if (pitchName === null) {
        return `MIDI ${midiNote}`;
    }
    const spokenPitchName = pitchName.includes('-') ? pitchName.replace('-', ' minus ') : pitchName;
    return `${spokenPitchName} (MIDI ${midiNote})`;
}

/** Target MIDI note for roving-tabindex navigation within the keybed, or null for other keys. */
export function keybedNavigationTarget(currentMidiNote: number, key: string): number | null {
    switch (key) {
        case 'ArrowLeft':
            return Math.max(MIN_MIDI_NOTE, currentMidiNote - 1);
        case 'ArrowRight':
            return Math.min(MAX_MIDI_NOTE, currentMidiNote + 1);
        case 'PageDown':
            return Math.max(MIN_MIDI_NOTE, currentMidiNote - 12);
        case 'PageUp':
            return Math.min(MAX_MIDI_NOTE, currentMidiNote + 12);
        case 'Home':
            return MIN_MIDI_NOTE;
        case 'End':
            return MAX_MIDI_NOTE;
        default:
            return null;
    }
}

/** Convert a white-key index within the full keyboard (0 = C-1) to its MIDI note number */
export function whiteIdxToMidi(whiteIdx: number): number {
    const octave = Math.floor(whiteIdx / WHITES_PER_OCT); // 0 = C-1 octave
    const posInOct = whiteIdx % WHITES_PER_OCT;
    return (octave - 1) * 12 + 12 + (WHITE_SEMITONE_OFFSETS[posInOct] ?? 0);
}

/** First white-key index (in full keyboard) for a given display octave */
function octaveToFirstWhiteIdx(displayOctave: number): number {
    // C-1 is white idx 0, C0 is 7, C4 is 35, etc.
    return (displayOctave + 1) * WHITES_PER_OCT;
}

function buildBlackKeys(): BlackKeyDef[] {
    const keys: BlackKeyDef[] = [];
    for (let oct = 0; oct < TOTAL_OCTAVES; oct++) {
        const octaveLeftPx = oct * WHITES_PER_OCT * KEY_W;
        for (const [semiStr, frac] of Object.entries(BLACK_KEY_FRACS)) {
            const semi = Number(semiStr);
            const midi = (oct - 1) * 12 + 12 + semi;
            if (midi < 0 || midi > 127) {
                continue;
            }
            const leftPx = octaveLeftPx + frac * KEY_W;
            keys.push({ midi, leftPx });
        }
    }
    return keys;
}

export const ALL_BLACK_KEYS = buildBlackKeys();

// ─── Computer keyboard mappings ───────────────────────────────────────────────

/**
 * Physical-key code (event.code) → semitone offset from root C of the active octave.
 * Keying on event.code instead of event.key keeps the ASDFGHJKL; row mapped to the same
 * physical keys regardless of the OS keyboard layout (QWERTY, AZERTY, Dvorak, …).
 */
export const KEYBOARD_WHITE_MAP: Record<string, number> = {
    KeyA: 0, // C
    KeyS: 2, // D
    KeyD: 4, // E
    KeyF: 5, // F
    KeyG: 7, // G
    KeyH: 9, // A
    KeyJ: 11, // B
    KeyK: 12, // C+1
    KeyL: 14, // D+1
    Semicolon: 16, // E+1
};

export const KEYBOARD_BLACK_MAP: Record<string, number> = {
    KeyW: 1, // C#
    KeyE: 3, // D#
    KeyT: 6, // F#
    KeyY: 8, // G#
    KeyU: 10, // A#
    KeyO: 13, // C#+1
    KeyP: 15, // D#+1
};

/** The character a mapped physical key carries in the active layout, falling back to US labels. */
export function computerKeyLabel(code: string, layoutMap: ReadonlyMap<string, string> | null = null): string {
    const trimmed = layoutMap?.get(code)?.trim();
    if (trimmed !== undefined && trimmed.length > 0) {
        const upper = trimmed.toUpperCase();
        return upper.length === 1 ? upper : trimmed;
    }
    if (code === 'Semicolon') {
        return ';';
    }
    return code.replaceAll('Key', '');
}

/** The notes the computer keyboard reaches at an octave, each with the label of the key that plays it. */
export function computerKeyLetters(
    octave: number,
    layoutMap: ReadonlyMap<string, string> | null = null
): ReadonlyMap<number, string> {
    const rootMidi = (octave + 1) * 12;
    const mapped = Object.entries({ ...KEYBOARD_WHITE_MAP, ...KEYBOARD_BLACK_MAP });
    return new Map(mapped.map(([code, semitone]) => [rootMidi + semitone, computerKeyLabel(code, layoutMap)]));
}

/**
 * Where the strip scrolls for an octave: one octave of white keys ahead of the playable root, or as much of
 * that as the keybed can spare beside the white keys the computer keyboard plays.
 */
export function octaveScrollLeft(octave: number, keybedWidth: number): number {
    const playableWidth = Object.keys(KEYBOARD_WHITE_MAP).length * KEY_W;
    const lead = Math.min(WHITES_PER_OCT * KEY_W, Math.max(0, keybedWidth - playableWidth));
    return octaveToFirstWhiteIdx(octave) * KEY_W - lead;
}

/**
 * Where the strip goes as the keybed's width changes. A position the musician scrolled to moves only by the
 * change in lead. A strip still where the keyboard put it is placed afresh, because the strip's end can have
 * held it short of that place.
 */
export function resizedScrollLeft(octave: number, scrollLeft: number, width: { from: number; to: number }): number {
    const placed = octaveScrollLeft(octave, width.from);
    const next = octaveScrollLeft(octave, width.to);

    // A widening keybed has already been clamped by the time it is measured, a narrowing one has not.
    const held = Math.max(0, Math.min(placed, TOTAL_WIDTH_PX - Math.max(width.from, width.to)));
    if (Math.abs(scrollLeft - held) < 1) {
        return next;
    }
    return scrollLeft + next - placed;
}

/** Physical-key codes for octave down / up (Z / X). */
export const OCTAVE_DOWN_CODE = 'KeyZ';
export const OCTAVE_UP_CODE = 'KeyX';

/** Keys a focused button or slider-like control handles natively; they must reach it. */
const CONTROL_NATIVE_KEYS = new Set([
    'Enter',
    ' ',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'Home',
    'End',
    'PageUp',
    'PageDown',
]);
const INTERACTIVE_CONTROL_SELECTOR =
    'button, a[href], [role="slider"], [role="spinbutton"], [role="tab"], [role="radio"], [role="checkbox"], [role="switch"], [role="button"]';
const RESIZE_CONTROL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);
const RESIZE_CONTROL_SELECTOR = '[role="separator"][tabindex]';

/**
 * Keys a focused canvas editor (the piano roll) handles itself: delete, note nudges, and the
 * step-input commands. Its letter shortcuts collide with the musical keys, which keep winning.
 */
const CANVAS_EDITOR_KEYS = new Set([
    'Delete',
    'Backspace',
    'Enter',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    '1',
    '2',
    '3',
    '4',
    '5',
    '6',
    '7',
    'S',
]);
const CANVAS_EDITOR_SELECTOR = '[data-canvas-editor]';

/**
 * Keys a focused option in a persistent listbox (the sample library) handles itself:
 * list navigation and activation. Every other key there is the keyboard's as usual.
 */
const LISTBOX_OWN_KEYS = new Set(['ArrowUp', 'ArrowDown', 'Home', 'End', 'Enter', ' ']);
const LISTBOX_SELECTOR = '[role="listbox"]';

/**
 * A listbox owns the whole keyboard only while it is part of a transient surface (a dialog,
 * a menu or an open select). A bare listbox is always mounted, so it yields only its own keys.
 */
const isListboxKeyOwner = (target: Element, key: string): boolean => {
    if (isWithinTransientSurface(target)) {
        return true;
    }
    return target.closest(LISTBOX_SELECTOR) !== null && LISTBOX_OWN_KEYS.has(key);
};

/** Surfaces where typing and navigation belong to the user's current task, not the keyboard. */
const yieldsKeyboardToTarget = (event: KeyboardEvent, playingKey: boolean): boolean => {
    const target = event.target;
    if (!(target instanceof Element)) {
        return false;
    }
    // Native inputs retain their usual key handling, including range controls.
    if (isNativeTextEditableTarget(target) || target instanceof HTMLSelectElement) {
        return true;
    }
    if (playingKey && isDeviceEditorControlTarget(target)) {
        return false;
    }
    return isListboxKeyOwner(target, event.key);
};

const isNativeKeyOfFocusedControl = (event: KeyboardEvent): boolean => {
    const target = event.target;
    if (!(target instanceof Element)) {
        return false;
    }
    if (CONTROL_NATIVE_KEYS.has(event.key) && target.closest(INTERACTIVE_CONTROL_SELECTOR) !== null) {
        return true;
    }
    if (RESIZE_CONTROL_KEYS.has(event.key) && target.closest(RESIZE_CONTROL_SELECTOR) !== null) {
        return true;
    }
    return CANVAS_EDITOR_KEYS.has(event.key) && target.closest(CANVAS_EDITOR_SELECTOR) !== null;
};

/**
 * Chromium on Windows reports AltGr as Ctrl+Alt. On layouts that type characters with it
 * (AltGr+8 types `[` on German), that is text, not an app shortcut chord.
 */
const isAltGraphKey = (event: KeyboardEvent): boolean =>
    event.getModifierState('AltGraph') || (event.ctrlKey && event.altKey);

/** A panel that is no dialog or menu marks itself while it takes Escape for the focus inside it. */
const ESCAPE_OWNER_SELECTOR = '[data-owns-escape]';

/** Escape belongs to whatever transient surface is on top; the keyboard is the lowest owner. */
const escapeBelongsToAnotherSurface = (target: EventTarget | null, panel: Element | null): boolean =>
    hasOpenModalSurface(panel) ||
    isDragGestureActive() ||
    (target instanceof Element && target.closest(ESCAPE_OWNER_SELECTOR) !== null);

/**
 * What an open virtual keyboard does with a keydown:
 * - passthrough: the app or the focused surface keeps the key untouched
 * - close / octave / note: the keyboard acts on it and consumes it
 * - control: a focused control keeps the key, but nothing past the document may see it
 * - swallow: consumed with no action
 */
export type KeydownRule = 'passthrough' | 'close' | 'octave' | 'note' | 'control' | 'swallow';

/**
 * Only a plain, non-repeat Escape closes the keyboard. A modified Escape, repeat or not, such as
 * the Shift+Escape MIDI panic belongs to the global shortcut layer. The repeats of a held plain
 * Escape are consumed so the keyboard does not close on the repeat that follows an Escape a drag
 * already took.
 */
const classifyEscape = (event: KeyboardEvent, panel: Element | null): KeydownRule => {
    const isModified = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
    if (escapeBelongsToAnotherSurface(event.target, panel) || isModified) {
        return 'passthrough';
    }
    return isPlainEscapePress(event) ? 'close' : 'swallow';
};

function playingKeyRule(event: KeyboardEvent): 'note' | 'octave' | null {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || isAltGraphKey(event)) {
        return null;
    }
    if (event.code === OCTAVE_DOWN_CODE || event.code === OCTAVE_UP_CODE) {
        return 'octave';
    }
    return event.code in KEYBOARD_WHITE_MAP || event.code in KEYBOARD_BLACK_MAP ? 'note' : null;
}

export const classifyKeydown = (event: KeyboardEvent, panel: Element | null): KeydownRule => {
    const isShortcutChord = event.metaKey || (event.ctrlKey && !isAltGraphKey(event));
    const playingKey = playingKeyRule(event);
    if (isShortcutChord || yieldsKeyboardToTarget(event, playingKey !== null)) {
        return 'passthrough';
    }
    if (event.code === 'Escape') {
        return classifyEscape(event, panel);
    }
    if (event.key === 'Tab') {
        return 'passthrough';
    }
    return playingKey ?? (isNativeKeyOfFocusedControl(event) ? 'control' : 'swallow');
};

// Immediate, so a window capture listener registered after this one cannot see the key either.
export const consumeKeyEvent = (event: KeyboardEvent): void => {
    event.preventDefault();
    event.stopImmediatePropagation();
};
