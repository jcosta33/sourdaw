import { type KeyboardEvent, type ReactElement, type RefObject, useLayoutEffect, useRef } from 'react';

import { createPortal } from 'react-dom';

import { ChordPickerPopover } from './ChordTrackMenu';
import { type ChordQuality, PICKER_ATTRIBUTE, placePicker } from './chordTrackModel';
import { useCloseOnFocusLeave } from './useCloseOnFocusLeave';

type ChordPickerCardProps = {
    cardRef: RefObject<HTMLDivElement | null>;
    /** The control that asked for the picker, which gets the focus back when it closes. */
    openerRef: RefObject<HTMLElement | null>;
    /** A choice is being written. */
    pending: boolean;
    useFlats: boolean;
    onPick: (root: number, quality: ChordQuality) => void;
    onClose: () => void;
};

/**
 * Puts the card under its opener with the focus in it, and hands the focus back as the card goes
 * where `returnsFocusRef` says it is owed.
 */
const usePickerPlacement = (
    cardRef: RefObject<HTMLDivElement | null>,
    openerRef: RefObject<HTMLElement | null>,
    returnsFocusRef: RefObject<boolean>
): void => {
    useLayoutEffect(() => {
        const card = cardRef.current;
        const opener = openerRef.current;
        if (card) {
            const { left, top } = placePicker(opener?.getBoundingClientRect() ?? new DOMRect());
            card.style.left = `${String(left)}px`;
            card.style.top = `${String(top)}px`;
        }
        card?.querySelector('button')?.focus();

        // A press outside leaves the focus to itself, even after a choice that did not close the card.
        const handlePress = (event: globalThis.MouseEvent): void => {
            if (event.target instanceof Node && !card?.contains(event.target)) {
                returnsFocusRef.current = false;
            }
        };
        window.addEventListener('mousedown', handlePress, true);

        return () => {
            window.removeEventListener('mousedown', handlePress, true);
            // The focused chord may have left the document already, which leaves the focus on the body.
            const focused = document.activeElement;
            const isStillHere = focused === document.body || card?.contains(focused);
            if (returnsFocusRef.current && isStillHere) {
                opener?.focus();
            }
        };
    }, [cardRef, openerRef, returnsFocusRef]);
};

/**
 * The chord picker as the keyboard works it: the focus goes in, and Escape or a choice sends it back.
 * It hangs from the body under its opener, since the timeline column clips what reaches past it.
 */
export const ChordPickerCard = ({
    cardRef,
    openerRef,
    pending,
    useFlats,
    onPick,
    onClose,
}: ChordPickerCardProps): ReactElement => {
    /** Set by Escape and by a choice: only those owe the opener its focus back. */
    const returnsFocusRef = useRef(false);

    // A focus that left on its own stays where it went.
    const handleFocusLeave = (): void => {
        returnsFocusRef.current = false;
        onClose();
    };
    const handleBlur = useCloseOnFocusLeave({ surfaceRef: cardRef, pending, onLeave: handleFocusLeave });

    usePickerPlacement(cardRef, openerRef, returnsFocusRef);

    const handlePick = (root: number, quality: ChordQuality): void => {
        returnsFocusRef.current = true;
        onPick(root, quality);
    };

    /** Tab past either end leaves the card: it closes, and the focus goes on from its opener. */
    const handleTab = (event: KeyboardEvent<HTMLDivElement>): void => {
        const chords = event.currentTarget.querySelectorAll('button');
        const edge = chords[event.shiftKey ? 0 : chords.length - 1];
        if (event.target !== edge) {
            return;
        }
        returnsFocusRef.current = false;
        // Backwards the opener is the stop itself; forwards the key goes on to what follows it.
        if (event.shiftKey) {
            event.preventDefault();
        }
        openerRef.current?.focus();
        onClose();
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (event.key === 'Tab') {
            handleTab(event);
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            returnsFocusRef.current = true;
            onClose();
            return;
        }
        // These press the focused chord; they must not also reach the transport shortcuts.
        if (event.key === 'Enter' || event.key === ' ') {
            event.stopPropagation();
        }
    };

    return createPortal(
        <div
            ref={cardRef}
            className="fixed z-50 w-80"
            role="presentation"
            onKeyDown={handleKeyDown}
            onBlur={handleBlur}
            {...PICKER_ATTRIBUTE}
        >
            <ChordPickerPopover className="static mt-0" useFlats={useFlats} onPick={handlePick} />
        </div>,
        document.body
    );
};
