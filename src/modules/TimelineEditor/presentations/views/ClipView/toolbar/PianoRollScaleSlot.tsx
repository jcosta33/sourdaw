import { type ReactElement } from 'react';

import { ChevronDown } from 'lucide-react';
import { RadioGroup } from 'radix-ui';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { getScaleLabel } from '#/utils/Music/MusicalScale';
import { cn } from '#/utils/Styles/cn';

import { SCALES, SCALE_ROOT_LABELS } from '../../../helpers/pianoRollConstants';
import { TOOL_SLOT_CLASS_NAME } from '../toolSlotClassName';

type ChoiceKeysProps = {
    label: string;
    value: string;
    choices: readonly { value: string; label: string }[];
    columns: { most: number; minWidth: number };
    onChoose: (value: string) => void;
    testId: string;
};

function ChoiceKeys({ label, value, choices, columns, onChoose, testId }: ChoiceKeysProps): ReactElement {
    return (
        <RadioGroup.Root asChild value={value} onValueChange={onChoose} aria-label={label}>
            <DawKeySlot size="panel" columns={columns} data-testid={testId}>
                {choices.map((choice) => (
                    <RadioGroup.Item key={choice.value} value={choice.value} asChild>
                        <Button type="button" variant="segment" size="panel-segment">
                            {choice.label}
                        </Button>
                    </RadioGroup.Item>
                ))}
            </DawKeySlot>
        </RadioGroup.Root>
    );
}

type PianoRollScaleSlotProps = {
    scaleRoot: number;
    onScaleRootChange: (scaleRoot: number) => void;
    scaleType: string;
    onScaleTypeChange: (scaleType: string) => void;
};

export function PianoRollScaleSlot({
    scaleRoot,
    onScaleRootChange,
    scaleType,
    onScaleTypeChange,
}: PianoRollScaleSlotProps): ReactElement {
    let label = getScaleLabel(scaleType);
    if (scaleType !== 'chromatic') {
        label = `${SCALE_ROOT_LABELS[scaleRoot]} ${label}`;
    }

    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button
                    type="button"
                    variant="bare"
                    size="bare"
                    className={cn(TOOL_SLOT_CLASS_NAME, 'min-w-24 max-w-35 shrink grow basis-24')}
                    aria-label={`Scale, ${label}`}
                    data-testid="toolbar-scale"
                >
                    <span className="min-w-0 flex-1 truncate text-left text-[12.5px] leading-4">{label}</span>
                    <ChevronDown aria-hidden="true" className="size-3 text-text-tertiary" />
                </Button>
            </PopoverTrigger>
            <PopoverContent align="start" aria-label="Scale" className="grid w-60 gap-2">
                <ChoiceKeys
                    label="Scale root note"
                    value={String(scaleRoot)}
                    choices={SCALE_ROOT_LABELS.map((root, index) => ({ value: String(index), label: root }))}
                    columns={{ most: 6, minWidth: 30 }}
                    onChoose={(value) => onScaleRootChange(Number(value))}
                    testId="toolbar-scale-root"
                />
                <ChoiceKeys
                    label="Scale type"
                    value={scaleType}
                    choices={Object.keys(SCALES).map((key) => ({ value: key, label: getScaleLabel(key) }))}
                    columns={{ most: 2, minWidth: 96 }}
                    onChoose={onScaleTypeChange}
                    testId="toolbar-scale-type"
                />
            </PopoverContent>
        </Popover>
    );
}
