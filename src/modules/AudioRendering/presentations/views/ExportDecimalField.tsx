import { type ChangeEvent, type KeyboardEvent, type ReactElement, useState } from 'react';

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
    // The decimal is added only at rest: rewriting a field that is being typed in would fight the typing.
    const [editing, setEditing] = useState(false);
    const [typed, setTyped] = useState<string | null>(null);
    const rest = showDecimalText(padDecimal(value));
    let shown = rest;
    if (editing) {
        shown = typed ?? showDecimalText(String(value));
    }

    const handleChange = (event: ChangeEvent<HTMLInputElement>): void => {
        const taken = takeTypedText(event.currentTarget, { min, max });
        if (!taken) {
            return;
        }
        setTyped(taken.text);
        if (taken.value !== null) {
            onValueChange(taken.value);
        }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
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
            onFocus={() => setEditing(true)}
            onBlur={() => {
                setEditing(false);
                setTyped(null);
            }}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
        />
    );
};
