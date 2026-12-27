import { type ReactElement, type RefObject } from 'react';

import { DawDisplaySurface } from '#/components/daw/DawDisplaySurface';
import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import {
    ALL_BLACK_KEYS,
    BLACK_KEY_H_RATIO,
    BLACK_KEY_W,
    KEY_W,
    WHITE_KEY_SEMITONES,
    WHITES_PER_OCT,
    TOTAL_WHITE_KEYS,
    TOTAL_WIDTH_PX,
    keyAriaLabel,
    octaveToFirstWhiteIdx,
    whiteIdxToMidi,
} from './keyboardKeys';
import { type VirtualKeyboardPointerHandlers } from './useVirtualKeyboardPointer';

type VirtualKeyboardKeybedProps = {
    pressedNotes: Set<number>;
    octave: number;
    handlers: VirtualKeyboardPointerHandlers;
    scrollRef: RefObject<HTMLDivElement | null>;
};

type KeyProps = {
    midiNote: number;
    isPressed: boolean;
    handlers: VirtualKeyboardPointerHandlers;
};

type WhiteKeyProps = KeyProps & {
    isCurrentOctaveStart: boolean;
};

const WhiteKey = ({ midiNote, isPressed, isCurrentOctaveStart, handlers }: WhiteKeyProps): ReactElement => {
    const semitone = ((midiNote % 12) + 12) % 12;
    const isC = semitone === 0;
    const isValid = midiNote >= 0 && midiNote <= 127 && WHITE_KEY_SEMITONES.has(semitone);
    const displayOctave = Math.floor(midiNote / 12) - 1;

    let keyClasses = 'bg-[oklch(0.94_0_0)] hover:bg-[oklch(0.88_0_0)] border-r-neutral-300';
    if (isPressed) {
        keyClasses = 'bg-[var(--color-accent-lavender)]/50 border-r-[var(--color-accent-lavender)]/40';
    } else if (isCurrentOctaveStart) {
        keyClasses = 'bg-[oklch(0.97_0.005_260)] hover:bg-[oklch(0.91_0.01_260)] border-r-neutral-300';
    }

    return (
        <div
            className={cn(
                'relative shrink-0 border-r flex flex-col justify-end items-center pb-1 cursor-pointer',
                keyClasses
            )}
            style={{
                width: KEY_W,
                boxShadow: 'inset -1px 0 0 rgba(0,0,0,0.08), inset 0 -2px 4px rgba(0,0,0,0.06)',
            }}
            onPointerDown={isValid ? (event) => handlers.onWhitePointerDown(midiNote, event) : undefined}
            onPointerUp={isValid ? (event) => handlers.onWhitePointerUp(midiNote, event) : undefined}
            onPointerEnter={isValid ? (event) => handlers.onWhitePointerEnter(midiNote, event) : undefined}
            // Pointer capture retargets every move to this key, so this handler — not the
            // neighbour's pointerenter — is what drives a glissando that began on a white key.
            onPointerMove={isValid ? handlers.glideToPoint : undefined}
            data-midi-note={midiNote}
            aria-label={keyAriaLabel(midiNote)}
            aria-pressed={isPressed}
            role="button"
        >
            {isC ? (
                <span
                    className="text-[8px] font-medium select-none pointer-events-none leading-none"
                    style={{
                        color: isPressed ? 'rgba(255,255,255,0.8)' : 'rgba(0,0,0,0.35)',
                    }}
                >
                    C{displayOctave}
                </span>
            ) : null}
        </div>
    );
};

const BlackKey = ({ midiNote, leftPx, isPressed, handlers }: KeyProps & { leftPx: number }): ReactElement => (
    <div
        className={cn(
            'absolute top-0 z-10 rounded-b-[3px] cursor-pointer',
            isPressed ? 'bg-[var(--color-accent-lavender)]' : 'bg-[oklch(0.12_0_0)] hover:bg-[oklch(0.2_0_0)]'
        )}
        style={{
            left: leftPx,
            width: BLACK_KEY_W,
            height: `${BLACK_KEY_H_RATIO * 100}%`,
            boxShadow: isPressed
                ? '0 3px 10px rgba(139,92,246,0.7), inset 0 -1px 0 rgba(255,255,255,0.1)'
                : '1px 3px 6px rgba(0,0,0,0.6), inset 0 -1px 0 rgba(255,255,255,0.06)',
        }}
        onPointerDown={(event) => handlers.onBlackPointerDown(midiNote, event)}
        onPointerUp={(event) => handlers.onBlackPointerUp(midiNote, event)}
        onPointerEnter={(event) => handlers.onBlackPointerEnter(midiNote, event)}
        onPointerMove={handlers.glideToPoint}
        data-midi-note={midiNote}
        aria-label={keyAriaLabel(midiNote)}
        aria-pressed={isPressed}
        role="button"
    />
);

export const VirtualKeyboardKeybed = ({
    pressedNotes,
    octave,
    handlers,
    scrollRef,
}: VirtualKeyboardKeybedProps): ReactElement => {
    const currentOctaveFirstWhite = octaveToFirstWhiteIdx(octave);

    return (
        <DawDisplaySurface className="min-h-0 flex-1 items-stretch justify-start rounded-none border-t border-white/[0.03] bg-[linear-gradient(180deg,rgba(255,255,255,0.02),rgba(0,0,0,0.08))] p-0">
            <div
                ref={scrollRef}
                className="flex-1 overflow-x-auto overflow-y-hidden"
                style={{ scrollbarWidth: 'none' }}
            >
                <div className="relative h-full" style={{ width: TOTAL_WIDTH_PX, minHeight: '100%' }}>
                    <Row align="stretch" className="absolute inset-0">
                        {Array.from({ length: TOTAL_WHITE_KEYS }, (_, whiteIdx) => {
                            const midiNote = whiteIdxToMidi(whiteIdx);
                            const isCurrentOctaveStart =
                                whiteIdx >= currentOctaveFirstWhite &&
                                whiteIdx < currentOctaveFirstWhite + WHITES_PER_OCT;
                            return (
                                <WhiteKey
                                    key={midiNote}
                                    midiNote={midiNote}
                                    isPressed={pressedNotes.has(midiNote)}
                                    isCurrentOctaveStart={isCurrentOctaveStart}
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
                            handlers={handlers}
                        />
                    ))}
                </div>
            </div>
        </DawDisplaySurface>
    );
};
