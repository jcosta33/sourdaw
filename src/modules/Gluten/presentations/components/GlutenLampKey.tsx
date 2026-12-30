import { type ReactElement } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type GlutenControlGate } from '../../models/GlutenTopologyGating';

/** An on/off key that stays focusable while dimmed, so its reason can be read, and then does nothing. */
export const GlutenLampKey = ({
    label,
    isOn,
    gate,
    onToggle,
    isWide = false,
}: {
    label: string;
    isOn: boolean;
    gate: GlutenControlGate;
    onToggle: () => void;
    /** One width for keys that stand together, instead of each key's own. */
    isWide?: boolean;
}): ReactElement => (
    <DeviceControlReason reason={gate.explanation}>
        {(reasonId) => (
            <Button
                type="button"
                size="panel"
                // As a block: inline, the key would sit on a text line and stand its wrapper 2px taller than itself.
                className={cn('flex aria-disabled:cursor-not-allowed aria-disabled:opacity-45', isWide && 'w-[118px]')}
                aria-pressed={isOn}
                aria-disabled={gate.isInert || undefined}
                aria-describedby={reasonId}
                onClick={() => {
                    if (gate.isInert) {
                        return;
                    }
                    onToggle();
                }}
            >
                {label}
            </Button>
        )}
    </DeviceControlReason>
);
