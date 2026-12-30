import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';

/** One choice among a line of equal keys. With a dead reason the keys stay focusable, say why and write nothing. */
export const CrustPickOne = <Value extends string | number>({
    name,
    options,
    chosen,
    onChoose,
    deadReason = null,
}: {
    name: string;
    options: readonly { value: Value; label: string }[];
    chosen: Value;
    onChoose: (value: Value) => void;
    deadReason?: string | null;
}): ReactElement => {
    const isDead = deadReason !== null;

    return (
        // A flex row, so that the reason's wrapper takes the full width and not only what the keys need.
        <div className="flex w-full min-w-0 *:flex-1">
            <DeviceControlReason reason={deadReason}>
                {(reasonId) => (
                    <DawKeySlot size="panel" fullWidth role="group" aria-label={name}>
                        {options.map((option) => (
                            <Button
                                key={option.value}
                                type="button"
                                variant="segment"
                                size="panel-segment"
                                className="px-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
                                aria-pressed={chosen === option.value}
                                aria-disabled={isDead || undefined}
                                aria-describedby={reasonId}
                                onClick={() => {
                                    if (!isDead) {
                                        onChoose(option.value);
                                    }
                                }}
                            >
                                {option.label}
                            </Button>
                        ))}
                    </DawKeySlot>
                )}
            </DeviceControlReason>
        </div>
    );
};
