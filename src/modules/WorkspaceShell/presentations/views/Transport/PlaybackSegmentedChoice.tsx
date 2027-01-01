import { type KeyboardEvent, type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';

type Choice<Value> = {
    value: Value;
    label: string;
    title?: string;
    testId?: string;
};

type PlaybackSegmentedChoiceProps<Value> = {
    label: string;
    choices: readonly Choice<Value>[];
    value: Value;
    onChoose: (value: Value) => void;
};

const STEP_BY_KEY: Partial<Record<string, number>> = {
    ArrowRight: 1,
    ArrowDown: 1,
    ArrowLeft: -1,
    ArrowUp: -1,
};

export function PlaybackSegmentedChoice<Value extends string | number>({
    label,
    choices,
    value,
    onChoose,
}: PlaybackSegmentedChoiceProps<Value>): ReactElement {
    // A stored value no choice names leaves the first one in the Tab order.
    const tabbable = choices.some((choice) => choice.value === value) ? value : choices[0]?.value;

    const moveWithArrows = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
        const step = STEP_BY_KEY[event.key];
        if (step === undefined) {
            return;
        }
        event.preventDefault();
        const nextIndex = (index + step + choices.length) % choices.length;
        const next = choices[nextIndex];
        if (next === undefined) {
            return;
        }
        onChoose(next.value);
        const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
        radios?.[nextIndex]?.focus();
    };

    return (
        <DawKeySlot fullWidth role="radiogroup" aria-label={label}>
            {choices.map((choice, index) => (
                <Button
                    key={choice.value}
                    variant="segment"
                    size="sm"
                    role="radio"
                    aria-checked={choice.value === value}
                    tabIndex={choice.value === tabbable ? 0 : -1}
                    title={choice.title}
                    data-testid={choice.testId}
                    onClick={() => onChoose(choice.value)}
                    onKeyDown={(event) => moveWithArrows(event, index)}
                >
                    {choice.label}
                </Button>
            ))}
        </DawKeySlot>
    );
}
