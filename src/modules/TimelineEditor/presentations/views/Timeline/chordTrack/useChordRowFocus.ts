import { type FocusEvent, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

type ChordRowFocusInput = {
    /** The element that holds the row: its controls and its lane. */
    rowRef: RefObject<HTMLDivElement | null>;
    /** The chords the project holds. */
    chordIds: readonly string[];
    /** The controls whose first button is the options key. */
    addRef: RefObject<HTMLDivElement | null>;
    /** A removal the lane asked for is in flight; what it says of the focus stands. */
    ownRemovalRef: RefObject<boolean>;
    /** The row left, by someone else's doing, with the focus in it. */
    onFocusLost: (() => void) | undefined;
};

/** What the chord row holds of the focus, and where it goes when the chord, or the row, goes. */
export const useChordRowFocus = ({ rowRef, chordIds, addRef, ownRemovalRef, onFocusLost }: ChordRowFocusInput) => {
    const [focusedChordId, setFocusedChordId] = useState<string | null>(null);
    const chordRef = useRef<string | null>(null);
    /** The last to take the focus in the row, or in a menu or picker opened from it. */
    const lastFocusedRef = useRef<Element | null>(null);
    const onFocusLostRef = useRef(onFocusLost);
    useEffect(() => {
        onFocusLostRef.current = onFocusLost;
    });

    // Undo, a command and another person can all take the focused chord away.
    useLayoutEffect(() => {
        const chordId = chordRef.current;
        if (chordId === null || chordIds.includes(chordId)) {
            return;
        }
        chordRef.current = null;
        if (document.activeElement === null || document.activeElement === document.body) {
            addRef.current?.querySelector('button')?.focus();
        }
    });

    useLayoutEffect(() => {
        const row = rowRef.current;
        return () => {
            // Asked of the page: no event tells of a menu that leaves with the focus, or of the focus a
            // closing picker hands back while React commits. The menu and the picker lie outside the row.
            const focused = document.activeElement;
            const isHeld = row?.contains(focused) === true || lastFocusedRef.current === focused;
            if (isHeld && !ownRemovalRef.current) {
                onFocusLostRef.current?.();
            }
        };
    }, [rowRef, ownRemovalRef]);

    const hold = (chordId: string | null): void => {
        chordRef.current = chordId;
        setFocusedChordId(chordId);
    };

    return {
        focusedChordId,
        handleFocus: (event: FocusEvent<HTMLElement>): void => {
            lastFocusedRef.current = event.target;
            hold(event.target.closest('[data-chord-event-id]')?.getAttribute('data-chord-event-id') ?? null);
        },
        handleBlur: (event: FocusEvent<HTMLElement>): void => {
            // The window losing the focus blurs too, and leaves the blurred element the active one.
            if (document.activeElement !== event.target) {
                hold(null);
            }
        },
    };
};
