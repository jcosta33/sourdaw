import { type CSSProperties, type Ref, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';

import { cn } from '#/utils/Styles/cn';

const BOX_WIDTH = 48;

type SliderEntryPlace = {
    /** The thumb's width where the box lies over the row and stays inside its ends; absent where it floats above. */
    rowThumbWidth?: number;
    value: number;
    min: number;
    max: number;
};

/** How a press on the slider outside the box ends typing. */
type SliderEntryHandle = {
    /** Takes the typed value, as leaving the box does. */
    take: () => void;
    /** Drops the typed text and hands focus back, as Escape does. */
    drop: () => void;
};

/** How far along the slider the value lies, from 0 to 1, whatever the value or the bounds. */
function shareOfRange({ value, min, max }: Omit<SliderEntryPlace, 'rowThumbWidth'>): number {
    if (max === min) {
        return 0;
    }
    return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

/**
 * Where the typed-value box sits on the thumb. In a row, the thumb's left edge runs from the row's start to one
 * thumb width short of its end, so a box wider than the thumb, shifted left by up to the difference, stays inside.
 */
function editBoxPlacement({ rowThumbWidth, value, min, max }: SliderEntryPlace): {
    className: string;
    style?: CSSProperties;
} {
    if (rowThumbWidth === undefined) {
        return { className: '-top-6 left-1/2 -translate-x-1/2' };
    }
    const share = shareOfRange({ value, min, max });
    return { className: 'top-1/2 -translate-y-1/2', style: { left: `${share * (rowThumbWidth - BOX_WIDTH)}px` } };
}

function SliderValueEntry({
    handleRef,
    opening,
    place,
    read,
    onAccept,
    onClose,
    onHandBack,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
}: {
    handleRef: Ref<SliderEntryHandle>;
    /** What the box opens on. A new object starts the text over in a box that is still open. */
    opening: { text: string };
    place: SliderEntryPlace;
    /** The value the typed text stands for, or `null` for text that writes nothing. */
    read: (text: string, openedText: string) => number | null;
    onAccept: (value: number) => void;
    /** Typing was left for something else. */
    onClose: () => void;
    /** Typing ended with focus due back on the thumb. */
    onHandBack: () => void;
    'aria-label'?: string;
    'aria-labelledby'?: string;
}) {
    const [typed, setTyped] = useState({ opening, text: opening.text });
    const text = typed.opening === opening ? typed.text : opening.text;
    const editBox = editBoxPlacement(place);
    const inputRef = useRef<HTMLInputElement>(null);
    // Handing focus back blurs the box before it goes, and that blur must not end the same typing again.
    const endedRef = useRef<{ text: string } | null>(null);

    useLayoutEffect(() => {
        inputRef.current?.select();
    }, [opening]);

    const end = ({ accept }: { accept: boolean }): void => {
        if (endedRef.current === opening) {
            return;
        }
        endedRef.current = opening;
        // The opened text may be rounded, so left as it is it must not be written back.
        if (!accept || text === opening.text) {
            return;
        }
        const value = read(text, opening.text);
        if (value !== null) {
            onAccept(value);
        }
    };
    const take = (): void => {
        end({ accept: true });
        onClose();
    };
    const drop = (): void => {
        end({ accept: false });
        onHandBack();
    };
    useImperativeHandle(handleRef, () => ({ take, drop }));

    return (
        <input
            ref={inputRef}
            autoFocus
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            className={cn(
                'daw-floating-surface absolute z-50 w-12 rounded-[5px] px-1 py-0.5 text-center text-[11px] leading-[15px] text-foreground outline-none ring-1 ring-ring',
                editBox.className
            )}
            style={editBox.style}
            value={text}
            onChange={(changeEvent) => setTyped({ opening, text: changeEvent.target.value })}
            // A press that places the caret or selects a word must not reach the thumb or the slider.
            onPointerDown={(pointerEvent) => pointerEvent.stopPropagation()}
            onDoubleClick={(mouseEvent) => mouseEvent.stopPropagation()}
            // A touch stays with the input it began on, so its drag and release would reach the slider.
            onPointerMove={(pointerEvent) => pointerEvent.stopPropagation()}
            onPointerUp={(pointerEvent) => pointerEvent.stopPropagation()}
            onBlur={(focusEvent) => {
                // A window or tab that loses focus leaves the box as the focused element: typing goes on.
                if (document.activeElement !== focusEvent.currentTarget) {
                    take();
                }
            }}
            data-pending-edit=""
            onKeyDown={(keyEvent) => {
                if (keyEvent.nativeEvent.isComposing) {
                    return;
                }
                if (keyEvent.key === 'Enter') {
                    end({ accept: true });
                    onHandBack();
                }
                if (keyEvent.key === 'Escape') {
                    drop();
                }
                keyEvent.stopPropagation();
            }}
        />
    );
}

export { SliderValueEntry, type SliderEntryHandle };
