import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

type BacteriaPickOneProps<Value> = {
    name: string;
    options: readonly { value: Value; label: string }[];
    chosen: Value;
    onChoose: (value: Value) => void;
    /** Why the choice has no effect right now, or null while it has one. It can still be made. */
    reason?: string | null;
};

/** One choice among a line of keys. */
export function BacteriaPickOne<Value extends string | number>({
    name,
    options,
    chosen,
    onChoose,
    reason = null,
}: BacteriaPickOneProps<Value>): ReactElement {
    return (
        <DeviceControlReason reason={reason}>
            {(reasonId) => (
                <DawKeySlot size="panel" role="group" aria-label={name}>
                    {options.map((option) => (
                        <Button
                            key={option.value}
                            type="button"
                            variant="segment"
                            size="panel-segment"
                            className={cn(reason !== null && 'text-text-tertiary')}
                            aria-pressed={chosen === option.value}
                            aria-describedby={reasonId}
                            onClick={() => onChoose(option.value)}
                        >
                            {option.label}
                        </Button>
                    ))}
                </DawKeySlot>
            )}
        </DeviceControlReason>
    );
}
