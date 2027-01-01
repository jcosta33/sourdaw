import { type CSSProperties, type ReactElement, type RefObject } from 'react';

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
    whiteIdxToMidi,
} from './keyboardKeys';
import { type VirtualKeyboardPointerHandlers } from './useVirtualKeyboardPointer';

type VirtualKeyboardKeybedProps = {
    pressedNotes: Set<number>;
    octave: number;
    layoutMap: ReadonlyMap<string, string> | null;
    /** The selected track's stored colour, which held keys take; null with no track selected. */
    trackColor: string | null;
    handlers: VirtualKeyboardPointerHandlers;
    scrollRef: RefObject<HTMLDivElement | null>;
};

type KeyProps = {
    midiNote: number;
    isPressed: boolean;
    /** The computer key that plays this note, if one does. */
    letter: string | undefined;
    handlers: VirtualKeyboardPointerHandlers;
};

const WhiteKey = ({ midiNote, isPressed, letter, handlers }: KeyProps): ReactElement => {
    const semitone = ((midiNote % 12) + 12) % 12;
    const isC = semitone === 0;
    const isValid = midiNote >= 0 && midiNote <= 127 && WHITE_KEY_SEMITONES.has(semitone);
    const displayOctave = Math.floor(midiNote / 12) - 1;

    return (
        <div
            className="virtual-keyboard-white"
            style={{ width: KEY_W }}
            onPointerDown={isValid ? (event) => handlers.onWhitePointerDown(midiNote, event) : undefined}
            onPointerUp={isValid ? (event) => handlers.onWhitePointerUp(midiNote, event) : undefined}
            onPointerEnter={isValid ? (event) => handlers.onWhitePointerEnter(midiNote, event) : undefined}
            // Pointer capture retargets every move to this key, so this handler — not the
            // neighbour's pointerenter — is what drives a glissando that began on a white key.
            onPointerMove={isValid ? handlers.glideToPoint : undefined}
            data-midi-note={midiNote}
            data-playable={letter === undefined ? undefined : true}
            aria-label={keyAriaLabel(midiNote)}
            aria-pressed={isPressed}
            aria-keyshortcuts={letter}
            role="button"
        >
            {letter === undefined ? null : <span className="virtual-keyboard-letter">{letter}</span>}
            {isC ? <span className="virtual-keyboard-name">C{displayOctave}</span> : null}
        </div>
    );
};

const BlackKey = ({ midiNote, leftPx, isPressed, letter, handlers }: KeyProps & { leftPx: number }): ReactElement => (
    <div
        className="virtual-keyboard-black"
        style={{ left: leftPx, width: BLACK_KEY_W, height: `${BLACK_KEY_H_RATIO * 100}%` }}
        onPointerDown={(event) => handlers.onBlackPointerDown(midiNote, event)}
        onPointerUp={(event) => handlers.onBlackPointerUp(midiNote, event)}
        onPointerEnter={(event) => handlers.onBlackPointerEnter(midiNote, event)}
        onPointerMove={handlers.glideToPoint}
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

export const VirtualKeyboardKeybed = ({
    pressedNotes,
    octave,
    layoutMap,
    trackColor,
    handlers,
    scrollRef,
}: VirtualKeyboardKeybedProps): ReactElement => {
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
                                    letter={letters.get(midiNote)}
                                    handlers={handlers}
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
                            letter={letters.get(midiNote)}
                            handlers={handlers}
                        />
                    ))}
                </div>
            </div>
        </div>
    );
};
