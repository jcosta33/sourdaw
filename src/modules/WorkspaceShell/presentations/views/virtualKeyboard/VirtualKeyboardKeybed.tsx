import {
    type CSSProperties,
    type FocusEvent as ReactFocusEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactElement,
    type RefObject,
    useState,
} from 'react';

import { Row } from '#/components/layout';
import { parseCssColor } from '#/utils/UI/signalInk';

import {
    ALL_BLACK_KEYS,
    BLACK_KEY_H_RATIO,
    BLACK_KEY_W,
    KEY_W,
    WHITE_KEY_SEMITONES,
    TOTAL_WHITE_KEYS,
    TOTAL_WIDTH_PX,
    computerKeyLetters,
    keyAriaLabel,
    keybedNavigationTarget,
    whiteIdxToMidi,
} from './keyboardKeys';
import { type VirtualKeyboardPointerHandlers } from './useVirtualKeyboardPointer';

const MIDDLE_C_MIDI_NOTE = 60;

type VirtualKeyboardKeybedProps = {
    pressedNotes: Set<number>;
    octave: number;
    layoutMap: ReadonlyMap<string, string> | null;
    /** The selected track's stored colour, which held keys take; null with no track selected. */
    trackColor: string | null;
    handlers: VirtualKeyboardPointerHandlers;
    onKeyNoteOn: (activationKey: string, midiNote: number) => void;
    onKeyNoteOff: (activationKey: string) => void;
    onKeyBlur: () => void;
    scrollRef: RefObject<HTMLDivElement | null>;
};

type KeyProps = {
    midiNote: number;
    isPressed: boolean;
    isFocused: boolean;
    /** The computer key that plays this note, if one does. */
    letter: string | undefined;
    handlers: VirtualKeyboardPointerHandlers;
    onKeyDown: (midiNote: number, event: ReactKeyboardEvent<HTMLDivElement>) => void;
    onKeyUp: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
    onFocus: (midiNote: number, event: ReactFocusEvent<HTMLDivElement>) => void;
    onBlur: () => void;
};

const scrollKeyIntoView = (element: HTMLElement): void => {
    if (typeof element.scrollIntoView === 'function') {
        element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
};

const WhiteKey = ({
    midiNote,
    isPressed,
    isFocused,
    letter,
    handlers,
    onKeyDown,
    onKeyUp,
    onFocus,
    onBlur,
}: KeyProps): ReactElement => {
    const semitone = ((midiNote % 12) + 12) % 12;
    const isC = semitone === 0;
    const isValid = midiNote >= 0 && midiNote <= 127 && WHITE_KEY_SEMITONES.has(semitone);
    const displayOctave = Math.floor(midiNote / 12) - 1;
    const tabIndex = isFocused ? 0 : -1;
    const dataPlayable = letter === undefined ? undefined : true;
    const ariaLabel = keyAriaLabel(midiNote);
    const content = (
        <>
            {letter === undefined ? null : <span className="virtual-keyboard-letter">{letter}</span>}
            {isC ? <span className="virtual-keyboard-name">C{displayOctave}</span> : null}
        </>
    );

    if (!isValid) {
        return (
            <div
                className="virtual-keyboard-white"
                style={{ width: KEY_W }}
                tabIndex={tabIndex}
                data-midi-note={midiNote}
                data-playable={dataPlayable}
                aria-label={ariaLabel}
                aria-pressed={isPressed}
                aria-keyshortcuts={letter}
                role="button"
            >
                {content}
            </div>
        );
    }

    return (
        <div
            className="virtual-keyboard-white"
            style={{ width: KEY_W }}
            tabIndex={tabIndex}
            onPointerDown={(event) => handlers.onWhitePointerDown(midiNote, event)}
            onPointerUp={(event) => handlers.onWhitePointerUp(midiNote, event)}
            onPointerEnter={(event) => handlers.onWhitePointerEnter(midiNote, event)}
            // Pointer capture retargets every move to this key, so this handler — not the
            // neighbour's pointerenter — is what drives a glissando that began on a white key.
            onPointerMove={handlers.glideToPoint}
            onKeyDown={(event) => onKeyDown(midiNote, event)}
            onKeyUp={onKeyUp}
            onFocus={(event) => onFocus(midiNote, event)}
            onBlur={onBlur}
            data-midi-note={midiNote}
            data-playable={dataPlayable}
            aria-label={ariaLabel}
            aria-pressed={isPressed}
            aria-keyshortcuts={letter}
            role="button"
        >
            {content}
        </div>
    );
};

const BlackKey = ({
    midiNote,
    leftPx,
    isPressed,
    isFocused,
    letter,
    handlers,
    onKeyDown,
    onKeyUp,
    onFocus,
    onBlur,
}: KeyProps & { leftPx: number }): ReactElement => (
    <div
        className="virtual-keyboard-black"
        style={{ left: leftPx, width: BLACK_KEY_W, height: `${BLACK_KEY_H_RATIO * 100}%` }}
        tabIndex={isFocused ? 0 : -1}
        onPointerDown={(event) => handlers.onBlackPointerDown(midiNote, event)}
        onPointerUp={(event) => handlers.onBlackPointerUp(midiNote, event)}
        onPointerEnter={(event) => handlers.onBlackPointerEnter(midiNote, event)}
        onPointerMove={handlers.glideToPoint}
        onKeyDown={(event) => onKeyDown(midiNote, event)}
        onKeyUp={onKeyUp}
        onFocus={(event) => onFocus(midiNote, event)}
        onBlur={onBlur}
        data-midi-note={midiNote}
        aria-label={keyAriaLabel(midiNote)}
        aria-pressed={isPressed}
        aria-keyshortcuts={letter}
        role="button"
    >
        {letter === undefined ? null : <span className="virtual-keyboard-letter">{letter}</span>}
    </div>
);

/** How the colour forms CSS accepts begin. The parser also reads hex without its `#`, which CSS does not. */
const CSS_COLOR_START = /^(?:#|rgba?\(|oklch\()/;

/** A colour that cannot be read or painted is left out, so the held fill takes the app's accent. */
function heldKeyColorStyle(color: string | null): CSSProperties & { '--track-color'?: string } {
    if (color === null || !CSS_COLOR_START.test(color) || parseCssColor(color) === null) {
        return {};
    }
    return { '--track-color': color };
}

type KeybedKeyboardArgs = {
    onKeyNoteOn: (activationKey: string, midiNote: number) => void;
    onKeyNoteOff: (activationKey: string) => void;
    onKeyBlur: () => void;
    scrollRef: RefObject<HTMLDivElement | null>;
};

type KeybedKeyboard = {
    focusedNote: number;
    handleKeyFocus: (midiNote: number, event: ReactFocusEvent<HTMLDivElement>) => void;
    handleKeyDown: (midiNote: number, event: ReactKeyboardEvent<HTMLDivElement>) => void;
    handleKeyUp: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
    handleKeyBlur: () => void;
};

const useKeybedKeyboard = ({
    onKeyNoteOn,
    onKeyNoteOff,
    onKeyBlur,
    scrollRef,
}: KeybedKeyboardArgs): KeybedKeyboard => {
    const [focusedNote, setFocusedNote] = useState<number>(MIDDLE_C_MIDI_NOTE);

    const moveFocusTo = (nextMidiNote: number): void => {
        const target = scrollRef.current?.querySelector<HTMLElement>(`[data-midi-note="${nextMidiNote}"]`);
        if (!target) {
            return;
        }
        setFocusedNote(nextMidiNote);
        if (target === target.ownerDocument.activeElement) {
            scrollKeyIntoView(target);
            return;
        }
        target.focus({ preventScroll: true });
    };

    const handleKeyFocus = (midiNote: number, event: ReactFocusEvent<HTMLDivElement>): void => {
        setFocusedNote(midiNote);
        scrollKeyIntoView(event.currentTarget);
    };

    const handleKeyDown = (midiNote: number, event: ReactKeyboardEvent<HTMLDivElement>): void => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.getModifierState('AltGraph')) {
            return;
        }
        const nextMidiNote = keybedNavigationTarget(midiNote, event.key);
        if (nextMidiNote !== null) {
            event.preventDefault();
            event.stopPropagation();
            moveFocusTo(nextMidiNote);
            return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            if (event.repeat) {
                return;
            }
            onKeyNoteOn(event.key, midiNote);
        }
    };

    const handleKeyUp = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            onKeyNoteOff(event.key);
        }
    };

    const handleKeyBlur = (): void => {
        onKeyBlur();
    };

    return { focusedNote, handleKeyFocus, handleKeyDown, handleKeyUp, handleKeyBlur };
};

export const VirtualKeyboardKeybed = ({
    pressedNotes,
    octave,
    layoutMap,
    trackColor,
    handlers,
    onKeyNoteOn,
    onKeyNoteOff,
    onKeyBlur,
    scrollRef,
}: VirtualKeyboardKeybedProps): ReactElement => {
    const { focusedNote, handleKeyFocus, handleKeyDown, handleKeyUp, handleKeyBlur } = useKeybedKeyboard({
        onKeyNoteOn,
        onKeyNoteOff,
        onKeyBlur,
        scrollRef,
    });
    const letters = computerKeyLetters(octave, layoutMap);

    return (
        <div className="virtual-keyboard-bed min-w-0 flex-1" style={heldKeyColorStyle(trackColor)}>
            <div ref={scrollRef} className="scrollbar-none! h-full overflow-x-auto overflow-y-hidden">
                <div className="relative h-full" style={{ width: TOTAL_WIDTH_PX }}>
                    <Row align="stretch" className="absolute inset-0">
                        {Array.from({ length: TOTAL_WHITE_KEYS }, (_, whiteIdx) => {
                            const midiNote = whiteIdxToMidi(whiteIdx);
                            return (
                                <WhiteKey
                                    key={midiNote}
                                    midiNote={midiNote}
                                    isPressed={pressedNotes.has(midiNote)}
                                    isFocused={midiNote === focusedNote}
                                    letter={letters.get(midiNote)}
                                    handlers={handlers}
                                    onKeyDown={handleKeyDown}
                                    onKeyUp={handleKeyUp}
                                    onFocus={handleKeyFocus}
                                    onBlur={handleKeyBlur}
                                />
                            );
                        })}
                    </Row>

                    {ALL_BLACK_KEYS.map(({ midi: midiNote, leftPx }) => (
                        <BlackKey
                            key={midiNote}
                            midiNote={midiNote}
                            leftPx={leftPx}
                            isPressed={pressedNotes.has(midiNote)}
                            isFocused={midiNote === focusedNote}
                            letter={letters.get(midiNote)}
                            handlers={handlers}
                            onKeyDown={handleKeyDown}
                            onKeyUp={handleKeyUp}
                            onFocus={handleKeyFocus}
                            onBlur={handleKeyBlur}
                        />
                    ))}
                </div>
            </div>
        </div>
    );
};
