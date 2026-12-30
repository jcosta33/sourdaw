import { type FocusEvent, type KeyboardEvent, type PointerEvent, useEffect, useRef } from 'react';

import { isFocusStillOn } from '#/components/useItemFocusRecovery';
import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';

/** Whether the latest input was a pointer press rather than a key, which says what gave a focus. */
export const useLastInputWasPointer = (): (() => boolean) => {
    const wasPointerRef = useRef(false);

    useEffect(() => {
        const notePointer = (): void => {
            wasPointerRef.current = true;
        };
        const noteKey = (): void => {
            wasPointerRef.current = false;
        };
        window.addEventListener('pointerdown', notePointer, true);
        window.addEventListener('keydown', noteKey, true);
        return () => {
            window.removeEventListener('pointerdown', notePointer, true);
            window.removeEventListener('keydown', noteKey, true);
        };
    }, []);

    return () => wasPointerRef.current;
};

type SetlistRowFocusInput = {
    lastInputWasPointer: () => boolean;
    /** A key gave the focus to the row or a control in it. */
    onKeyboardFocus: () => void;
    /** The pointer pressed the row while the focus was already in it. */
    onPointerTakeover: () => void;
    onBlur: (event: FocusEvent<HTMLDivElement>) => void;
    onActivate: () => void;
};

/** The focus and key handlers of a song's row, which depend on what gave the row its focus. */
export const useSetlistRowFocus = ({
    lastInputWasPointer,
    onKeyboardFocus,
    onPointerTakeover,
    onBlur,
    onActivate,
}: SetlistRowFocusInput) => {
    const rowFocusedByPointerRef = useRef(false);

    // A press inside the element that has the focus moves no focus, so no focus event would tell of it.
    const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        const row = event.currentTarget;
        if (!row.contains(document.activeElement)) {
            return;
        }
        onPointerTakeover();
        if (document.activeElement === row) {
            rowFocusedByPointerRef.current = true;
        }
    };

    const handleFocus = (event: FocusEvent<HTMLDivElement>): void => {
        const byPointer = lastInputWasPointer();
        if (event.target !== event.currentTarget) {
            if (!byPointer) {
                onKeyboardFocus();
            }
            return;
        }
        // A window coming back focuses the row again, which leaves a pointer's focus the pointer's.
        if (byPointer) {
            rowFocusedByPointerRef.current = true;
        }
        if (!rowFocusedByPointerRef.current) {
            onKeyboardFocus();
        }
    };

    const handleBlur = (event: FocusEvent<HTMLDivElement>): void => {
        if (event.target === event.currentTarget && !isFocusStillOn(event.target)) {
            rowFocusedByPointerRef.current = false;
        }
        onBlur(event);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        // Unclaimed, Space reaches the transport, as it does past a button the pointer focused.
        if (event.key === ' ' && rowFocusedByPointerRef.current) {
            return;
        }
        handleRovingRowKeyDown(event, 'vertical', onActivate);
    };

    return { onPointerDown: handlePointerDown, onKeyDown: handleKeyDown, onFocus: handleFocus, onBlur: handleBlur };
};
