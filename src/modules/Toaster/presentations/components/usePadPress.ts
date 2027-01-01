import { type KeyboardEvent, type MouseEvent, type RefObject, useEffect, useLayoutEffect, useRef } from 'react';

type PadHold = { source: 'mouse'; index: number } | { source: 'keyboard'; index: number; key: string };

type UsePadPressInput = {
    isSixteenLevels: boolean;
    onSelectPad: (index: number) => void;
    onTriggerPad: (index: number) => void;
    onReleasePad?: (index: number) => void;
    /** A hit has started on this pad's element. */
    onStrike: (index: number, element: Element) => void;
};

function releasePadHold(hold: RefObject<PadHold | null>, onReleasePad: UsePadPressInput['onReleasePad']): void {
    const current = hold.current;
    if (current === null) {
        return;
    }
    hold.current = null;
    onReleasePad?.(current.index);
}

/** Hit, hold, release and choose, by mouse and by keyboard, for one set of pads. */
export function usePadPress({ isSixteenLevels, onSelectPad, onTriggerPad, onReleasePad, onStrike }: UsePadPressInput) {
    const heldPadRef = useRef<PadHold | null>(null);
    const mouseActivationRef = useRef<number | null>(null);
    const keyboardActivationRef = useRef<number | null>(null);
    const releasePadRef = useRef(onReleasePad);

    useLayoutEffect(() => {
        releasePadRef.current = onReleasePad;
    }, [onReleasePad]);

    useEffect(() => {
        function handleWindowBlur(): void {
            releasePadHold(heldPadRef, releasePadRef.current);
        }

        window.addEventListener('blur', handleWindowBlur);
        return () => window.removeEventListener('blur', handleWindowBlur);
    }, []);

    function hit(index: number, element: Element): void {
        onTriggerPad(index);
        onStrike(index, element);
    }

    function releaseMouse(index: number): void {
        const held = heldPadRef.current;
        if (held?.source === 'mouse' && held.index === index) {
            releasePadHold(heldPadRef, onReleasePad);
        }
    }

    function click(index: number, event: MouseEvent<HTMLElement>): void {
        const activation = event.detail > 0 ? mouseActivationRef : keyboardActivationRef;
        if (activation.current === index) {
            activation.current = null;
            if (!isSixteenLevels) {
                onSelectPad(index);
            }
            return;
        }
        if (isSixteenLevels) {
            hit(index, event.currentTarget);
        } else {
            onSelectPad(index);
        }
    }

    function mouseDown(index: number, event: MouseEvent<HTMLElement>): void {
        if (event.button === 0) {
            // The click can arrive after blur or leave has already ended the hold.
            mouseActivationRef.current = index;
            heldPadRef.current = { source: 'mouse', index };
            hit(index, event.currentTarget);
        }
    }

    function mouseUp(index: number, event: MouseEvent<HTMLElement>): void {
        if (event.button === 0) {
            releaseMouse(index);
        }
    }

    function keyDown(index: number, event: KeyboardEvent<HTMLElement>): void {
        // Enter/Space also selects via the button's native click; here we add the trigger so keyboard users
        // get the same activation as a mouse press.
        if (event.key !== 'Enter' && event.key !== ' ') {
            return;
        }
        if (event.repeat) {
            return;
        }
        heldPadRef.current = { source: 'keyboard', index, key: event.key };
        keyboardActivationRef.current = index;
        hit(index, event.currentTarget);
    }

    function keyUp(index: number, event: KeyboardEvent<HTMLElement>): void {
        const held = heldPadRef.current;
        if (held?.source === 'keyboard' && held.index === index && held.key === event.key) {
            releasePadHold(heldPadRef, onReleasePad);
        }
    }

    function blur(index: number): void {
        if (keyboardActivationRef.current === index) {
            keyboardActivationRef.current = null;
        }
        const held = heldPadRef.current;
        if (held?.source === 'keyboard' && held.index === index) {
            releasePadHold(heldPadRef, onReleasePad);
        }
    }

    return { click, mouseDown, mouseUp, mouseLeave: releaseMouse, keyDown, keyUp, blur };
}

export type PadPress = ReturnType<typeof usePadPress>;
