import { type ReactElement, useId } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';

import { isSameStepValue, type StepChoice } from './stepChoices';

type StepChoiceKeyProps = {
    label: string;
    chosen: boolean;
    className: string;
    onChoose: () => void;
};

function StepChoiceKey({ label, chosen, className, onChoose }: StepChoiceKeyProps): ReactElement {
    return (
        <Button
            type="button"
            variant="segment"
            size="panel-segment"
            role="menuitemradio"
            aria-checked={chosen}
            // The arrow keys move between the card's keys; Tab leaves the card.
            tabIndex={-1}
            className={className}
            onClick={onChoose}
        >
            {label}
        </Button>
    );
}

type StepSettingProps<Value> = {
    label: string;
    choices: readonly StepChoice<Value>[];
    /** What the step holds, which need not be one of the choices. */
    value: Value;
    describe: (value: Value) => string;
    onWrite: (value: Value) => void;
    onDone: () => void;
};

/** The label, followed by the saved value when no choice stands for it, and what choosing a choice does. */
function readSetting<Value>({ label, choices, value, describe, onWrite, onDone }: StepSettingProps<Value>) {
    const offered = choices.some((choice) => isSameStepValue(value, choice.value));

    return {
        heading: offered ? label : `${label} ${describe(value)}`,
        choose: (next: Value) => {
            if (!isSameStepValue(value, next)) {
                onWrite(next);
            }
            onDone();
        },
    };
}

/** One setting on one line: its label, then one group of equal keys. */
export function StepSettingRow<Value>(props: StepSettingProps<Value>): ReactElement {
    const labelId = useId();
    const { heading, choose } = readSetting(props);

    return (
        <div role="group" aria-labelledby={labelId} data-step-row="" className="flex h-7 items-center">
            <span id={labelId} className="w-[52px] shrink-0 text-caption leading-tight text-text-tertiary">
                {heading}
            </span>
            <div className="min-w-0 flex-1">
                <DawKeySlot size="panel" fullWidth>
                    {props.choices.map((choice) => (
                        <StepChoiceKey
                            key={choice.label}
                            label={choice.label}
                            chosen={isSameStepValue(props.value, choice.value)}
                            className="px-0"
                            onChoose={() => choose(choice.value)}
                        />
                    ))}
                </DawKeySlot>
            </div>
        </div>
    );
}

const SOUND_COLUMNS = 3;

function toLines<Item>(items: readonly Item[]): Item[][] {
    const lines: Item[][] = [];
    for (let start = 0; start < items.length; start += SOUND_COLUMNS) {
        lines.push(items.slice(start, start + SOUND_COLUMNS));
    }
    return lines;
}

/** The sounds: a label on its own line, then flat choices in equal columns. */
export function StepSoundSetting<Value>(props: StepSettingProps<Value>): ReactElement {
    const labelId = useId();
    const { heading, choose } = readSetting(props);

    return (
        <div role="group" aria-labelledby={labelId} className="mt-3">
            <p id={labelId} className="mb-1 text-caption text-text-tertiary">
                {heading}
            </p>

            {/* Pulled out by the keys' own padding, so their words start on the card's left edge. */}
            <div className="-mx-2 flex flex-col gap-0.5">
                {toLines(props.choices).map((line) => (
                    <div key={line[0]?.label} data-step-row="" className="grid grid-cols-3 gap-0.5">
                        {line.map((choice) => (
                            <StepChoiceKey
                                key={choice.label}
                                label={choice.label}
                                chosen={isSameStepValue(props.value, choice.value)}
                                className="min-w-0 justify-start px-2"
                                onChoose={() => choose(choice.value)}
                            />
                        ))}
                    </div>
                ))}
            </div>
        </div>
    );
}
