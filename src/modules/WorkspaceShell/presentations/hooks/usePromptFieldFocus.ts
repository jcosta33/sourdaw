import { type FocusEvent, type RefObject, useEffect, useRef } from 'react';

/** Whether a node belongs to the command field: inside its frame, or in a popover one of its controls opened. */
const isInField = (frame: Element | null, node: EventTarget | null): boolean =>
    node instanceof Element && (frame?.contains(node) === true || node.closest('[data-command-field-popup]') !== null);

type PromptFieldFocus = {
    frameRef: RefObject<HTMLDivElement | null>;
    handleFocus: (event: FocusEvent) => void;
    handleBlur: (event: FocusEvent) => void;
};

/**
 * Opens the command field's window when focus enters the field and closes it when focus leaves. Focus
 * moving within the field changes nothing, so a window closed with Escape stays closed.
 */
export const usePromptFieldFocus = (open: boolean, setOpen: (open: boolean) => void): PromptFieldFocus => {
    const frameRef = useRef<HTMLDivElement>(null);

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

    const handleFocus = (event: FocusEvent): void => {
        if (!isInField(event.currentTarget, event.relatedTarget)) {
            setOpen(true);
        }
    };

    const handleBlur = (event: FocusEvent): void => {
        if (!isInField(event.currentTarget, event.relatedTarget)) {
            setOpen(false);
        }
    };

    return { frameRef, handleFocus, handleBlur };
};
