import {
    type ChangeEvent,
    type DragEvent,
    type KeyboardEvent,
    type ReactElement,
    type SyntheticEvent,
    useRef,
    useState,
} from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';

import { parseDecimalText, readDecimalText, showDecimalText, stepDecimal } from './exportDecimalText';
import { padDecimal } from './exportDialogText';

const STEP = 0.1;

type ExportDecimalFieldProps = {
    id: string;
    min: number;
    max: number;
    value: number;
    disabled: boolean;
    describedBy: string;
    onValueChange: (value: number) => void;
};

/**
 * Takes what was typed or pasted into the field, or `null` when a number field would refuse it. The minus
 * sign is written into the field here so that the caret stays where it was; React would move it to the end.
 */
const takeTypedText = (
    input: HTMLInputElement,
    { min, max }: { min: number; max: number }
): { text: string; value: number | null } | null => {
    const plain = readDecimalText(input.value);
    if (plain === null) {
        return null;
    }
    const value = parseDecimalText(plain);
    if (value !== null && (value < min || value > max)) {
        return null;
    }
    const text = showDecimalText(plain);
    if (input.value !== text) {
        const caret = input.selectionStart;
        input.value = text;
        input.setSelectionRange(caret, caret);
    }
    return { text, value };
};

/** Keeps the selection as it was before the latest edit, so that a refused edit can be undone whole. */
const useSelectionMemory = () => {
    const selectionRef = useRef<{ start: number | null; end: number | null }>({ start: null, end: null });
    const draggingOwnTextRef = useRef(false);

    const rememberSelection = (event: SyntheticEvent<HTMLInputElement>): void => {
        const { selectionStart, selectionEnd } = event.currentTarget;
        selectionRef.current = { start: selectionStart, end: selectionEnd };
    };
    const restoreSelection = (input: HTMLInputElement): void => {
        input.setSelectionRange(selectionRef.current.start, selectionRef.current.end);
    };

    const inputProps = {
        onPaste: rememberSelection,
        onCut: rememberSelection,
        onSelect: rememberSelection,
        onDragStart: () => {
            draggingOwnTextRef.current = true;
        },
        onDragEnd: () => {
            draggingOwnTextRef.current = false;
        },
        // Moving text by drag deletes and then inserts, and the value in between would be saved.
        onDrop: (event: DragEvent<HTMLInputElement>) => {
            if (draggingOwnTextRef.current) {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'none';
                return;
            }
            rememberSelection(event);
        },
    };

    return { rememberSelection, restoreSelection, inputProps };
};

/**
 * A number field that can show a true minus sign, which a native number input cannot hold. It is a spin button
 * over a text input: arrows step it, and it takes a hyphen or a minus sign, typed or pasted.
 */
export const ExportDecimalField = ({
    id,
    min,
    max,
    value,
    disabled,
    describedBy,
    onValueChange,
}: ExportDecimalFieldProps): ReactElement => {
    // Focus alone changes nothing shown: rewriting the text then would undo a select-all.
    const [typed, setTyped] = useState<string | null>(null);
    const { rememberSelection, restoreSelection, inputProps } = useSelectionMemory();
    const rest = showDecimalText(padDecimal(value));
    const shown = typed ?? rest;

    const handleChange = (event: ChangeEvent<HTMLInputElement>): void => {
        const input = event.currentTarget;
        const taken = takeTypedText(input, { min, max });
        if (!taken) {
            // A refused keystroke or paste leaves the text and the selection as they were.
            input.value = shown;
            restoreSelection(input);
            return;
        }
        setTyped(taken.text);
        if (taken.value !== null) {
            onValueChange(taken.value);
        }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        rememberSelection(event);
        const modified = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
        if (modified || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) {
            return;
        }
        event.preventDefault();
        const direction = event.key === 'ArrowUp' ? 'up' : 'down';
        setTyped(null);
        onValueChange(stepDecimal({ value, direction, min, max, step: STEP }));
    };

    return (
        <DawCompactInput
            id={id}
            className="pr-12"
            type="text"
            role="spinbutton"
            inputMode="decimal"
            autoComplete="off"
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={value}
            aria-valuetext={rest}
            aria-describedby={describedBy}
            value={shown}
            disabled={disabled}
            onBlur={() => setTyped(null)}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            {...inputProps}
        />
    );
};
