import { type FocusEvent, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useItemFocusRecovery } from '#/components/useItemFocusRecovery';

type ChordRowFocusInput = {
    /** The element that holds the row: its controls and its lane. */
    rowRef: RefObject<HTMLDivElement | null>;
    /** The chords the project holds. */
    chordIds: readonly string[];
    /** The row left, by someone else's doing, with the focus in it. */
    onFocusLost: () => void;
};

/** What the chord row holds of the focus, and where it goes when the chord, or the row, goes. */
export const useChordRowFocus = ({ rowRef, chordIds, onFocusLost }: ChordRowFocusInput) => {
    const [focusedChordId, setFocusedChordId] = useState<string | null>(null);
    /** The last to take the focus in the row, or in a menu or picker opened from it. */
    const lastFocusedRef = useRef<Element | null>(null);
    const onFocusLostRef = useRef(onFocusLost);
    /** A chord the view culled that the next render mounts before it can take the focus. */
    const pendingChordIdRef = useRef<string | null>(null);
    useEffect(() => {
        onFocusLostRef.current = onFocusLost;
    });

    // Undo, a command and another person can all take the focused chord away. Focus moves to the
    // chord beside it, else on to the ruler through onFocusLost.
    const { ownFocus, releaseFocus, releaseFocusOnBlur } = useItemFocusRecovery({
        orderedIds: chordIds,
        focusItem: (chordId) => {
            pendingChordIdRef.current = chordId;
            setFocusedChordId(chordId);
        },
        focusAfterLast: () => {
            onFocusLostRef.current();
        },
    });

    useLayoutEffect(() => {
        const chordId = pendingChordIdRef.current;
        if (chordId === null) {
            return;
        }
        if (!chordIds.includes(chordId)) {
            pendingChordIdRef.current = null;
            return;
        }
        const chords = rowRef.current?.querySelectorAll<HTMLButtonElement>('[data-chord-event-id]') ?? [];
        const button = [...chords].find((candidate) => candidate.dataset.chordEventId === chordId);
        if (button === undefined) {
            return;
        }
        pendingChordIdRef.current = null;
        button.focus({ preventScroll: true });
    });

    useLayoutEffect(() => {
        const row = rowRef.current;
        return () => {
            // Asked of the page: no event tells of a menu that leaves with the focus, or of the focus a
            // closing picker hands back while React commits. The menu and the picker lie outside the row.
            const focused = document.activeElement;
            const isHeld = row?.contains(focused) === true || lastFocusedRef.current === focused;
            if (isHeld) {
                onFocusLostRef.current();
            }
        };
    }, [rowRef]);

    return {
        focusedChordId,
        handleFocus: (event: FocusEvent<HTMLElement>): void => {
            lastFocusedRef.current = event.target;
            const chordId = event.target.closest('[data-chord-event-id]')?.getAttribute('data-chord-event-id') ?? null;
            setFocusedChordId(chordId);
            if (chordId === null) {
                releaseFocus();
                return;
            }
            ownFocus(chordId);
        },
        handleBlur: (event: FocusEvent<HTMLElement>): void => {
            // The window losing the focus blurs too, and leaves the blurred element the active one.
            if (document.activeElement !== event.target) {
                releaseFocusOnBlur(event);
                setFocusedChordId(null);
            }
        },
    };
};
