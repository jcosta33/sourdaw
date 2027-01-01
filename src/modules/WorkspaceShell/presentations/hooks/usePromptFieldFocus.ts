import { type FocusEvent, type RefObject, useEffect, useRef } from 'react';

/** Whether a node belongs to the command field: inside its frame, or in a popover one of its controls opened. */
const isInField = (frame: Element | null, node: EventTarget | null): boolean =>
    node instanceof Element && (frame?.contains(node) === true || node.closest('[data-command-field-popup]') !== null);

type PromptFieldFocus = {
    frameRef: RefObject<HTMLDivElement | null>;
    handleInputFocus: (event: FocusEvent) => void;
    handleBlur: (event: FocusEvent) => void;
};

/**
 * Opens the command field's window when focus reaches the input and closes it when focus leaves the field.
 * The field's other controls never open it. Focus returning to the input from one of them changes nothing,
 * so a window closed with Escape stays closed.
 */
export const usePromptFieldFocus = (open: boolean, setOpen: (open: boolean) => void): PromptFieldFocus => {
    const frameRef = useRef<HTMLDivElement>(null);
    const inputHadFocusRef = useRef(false);

    // Focus that fell with a removed control reports no blur, so a press outside closes the window then.
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const closeOnOutsidePress = (event: Event): void => {
            const frame = frameRef.current;
            if (!isInField(frame, event.target) && !isInField(frame, document.activeElement)) {
                setOpen(false);
            }
        };
        document.addEventListener('pointerdown', closeOnOutsidePress, true);
        return () => {
            document.removeEventListener('pointerdown', closeOnOutsidePress, true);
        };
    }, [open, setOpen]);

    const handleInputFocus = (event: FocusEvent): void => {
        const enteringField = !isInField(frameRef.current, event.relatedTarget);
        if (enteringField || !inputHadFocusRef.current) {
            setOpen(true);
        }
        inputHadFocusRef.current = true;
    };

    const handleBlur = (event: FocusEvent): void => {
        if (!isInField(event.currentTarget, event.relatedTarget)) {
            inputHadFocusRef.current = false;
            setOpen(false);
        }
    };

    return { frameRef, handleInputFocus, handleBlur };
};
