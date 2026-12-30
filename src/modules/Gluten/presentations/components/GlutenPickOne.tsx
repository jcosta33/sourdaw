import { type ReactElement, type ReactNode } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type GlutenControlGate } from '../../models/GlutenTopologyGating';

type GlutenPickOneOption<Value> = { value: Value; label: ReactNode; className?: string };

/** One choice among a line of keys. While dimmed the keys stay focusable, say why and write nothing. */
export const GlutenPickOne = <Value extends string | number | boolean>({
    name,
    options,
    chosen,
    onChoose,
    gate,
}: {
    name: string;
    options: readonly GlutenPickOneOption<Value>[];
    chosen: Value;
    onChoose: (value: Value) => void;
    /** Absent for a choice that every type hears. */
    gate?: GlutenControlGate;
}): ReactElement => {
    const isInert = gate !== undefined && gate.isInert;
    const reason = gate === undefined ? null : gate.explanation;

    return (
        <DeviceControlReason reason={reason}>
            {(reasonId) => (
                <DawKeySlot size="panel" role="group" aria-label={name}>
                    {options.map((option) => (
                        <Button
                            key={String(option.value)}
                            type="button"
                            variant="segment"
                            size="panel-segment"
                            className={cn(
                                'aria-disabled:cursor-not-allowed aria-disabled:opacity-45',
                                option.className
                            )}
                            aria-pressed={chosen === option.value}
                            aria-disabled={isInert || undefined}
                            aria-describedby={reasonId}
                            onClick={() => {
                                if (isInert) {
                                    return;
                                }
                                onChoose(option.value);
                            }}
                        >
                            {option.label}
                        </Button>
                    ))}
                </DawKeySlot>
            )}
        </DeviceControlReason>
    );
};
