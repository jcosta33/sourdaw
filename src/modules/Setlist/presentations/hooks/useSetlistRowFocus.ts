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

type SetlistFocusOriginInput<Holder extends HTMLElement> = {
    lastInputWasPointer: () => boolean;
    /** A key gave the focus to the element or a control in it. */
    onKeyboardFocus: (holder: Holder) => void;
    /** The pointer pressed the element while the focus was already in it. */
    onPointerTakeover: (holder: Holder) => void;
    onBlur: (event: FocusEvent<Holder>) => void;
};

/** Tells a focus a key gave from one the pointer gave or has since pressed. */
export const useSetlistFocusOrigin = <Holder extends HTMLElement>({
    lastInputWasPointer,
    onKeyboardFocus,
    onPointerTakeover,
    onBlur,
}: SetlistFocusOriginInput<Holder>) => {
    // The element, or the control in it, whose focus the pointer gave or has since pressed.
    const pointerFocusedRef = useRef<Element | null>(null);

    // A press inside the element that has the focus moves no focus, so no focus event would tell of it.
    const handlePointerDown = (event: PointerEvent<Holder>): void => {
        const focused = document.activeElement;
        if (!event.currentTarget.contains(focused)) {
            return;
        }
        onPointerTakeover(event.currentTarget);
        pointerFocusedRef.current = focused;
    };

    const handleFocus = (event: FocusEvent<Holder>): void => {
        if (lastInputWasPointer()) {
            pointerFocusedRef.current = event.target;
        }
        // A window coming back focuses the element again, which leaves a pointer's focus the pointer's.
        if (pointerFocusedRef.current !== event.target) {
            onKeyboardFocus(event.currentTarget);
        }
    };

    const handleBlur = (event: FocusEvent<Holder>): void => {
        if (event.target === pointerFocusedRef.current && !isFocusStillOn(event.target)) {
            pointerFocusedRef.current = null;
        }
        onBlur(event);
    };

    return {
        isPointerFocused: (element: Element): boolean => pointerFocusedRef.current === element,
        handlers: { onPointerDown: handlePointerDown, onFocus: handleFocus, onBlur: handleBlur },
    };
};

type SetlistRowFocusInput = SetlistFocusOriginInput<HTMLDivElement> & { onActivate: () => void };

/** The focus and key handlers of a song's row, which depend on what gave the row its focus. */
export const useSetlistRowFocus = ({ onActivate, ...origin }: SetlistRowFocusInput) => {
    const { isPointerFocused, handlers } = useSetlistFocusOrigin(origin);

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        // Unclaimed, Space reaches the transport, as it does past a button the pointer focused.
        if (event.key === ' ' && isPointerFocused(event.currentTarget)) {
            return;
        }
        handleRovingRowKeyDown(event, 'vertical', onActivate);
    };

    return { ...handlers, onKeyDown: handleKeyDown };
};
