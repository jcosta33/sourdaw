import { type ReactElement, useState } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '#/components/ui/tooltip';

type PanelKnobProps = {
    name: string;
    valueText: string;
    value: number;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    onChange: (value: number) => void;
    gestureOwner?: string;
    unavailable?: boolean;
};

/**
 * A footer knob. One the pad sound cannot use stays focusable and says why: on hover, on focus and to a
 * screen reader.
 */
export const PanelKnob = ({ unavailable = false, ...knobProps }: PanelKnobProps): ReactElement => {
    const [isFocused, setIsFocused] = useState(false);
    const reason = unavailable ? `${knobProps.name} is unavailable for this pad sound` : undefined;

    return (
        <TooltipProvider>
            <Tooltip open={reason !== undefined && isFocused} onOpenChange={setIsFocused}>
                <TooltipTrigger asChild>
                    <div
                        className="flex min-w-0 justify-center"
                        onFocus={() => setIsFocused(true)}
                        onBlur={() => setIsFocused(false)}
                    >
                        <DeviceKnob
                            {...knobProps}
                            size="panel-sm"
                            tone="toaster"
                            disabled={unavailable}
                            title={reason}
                        />
                    </div>
                </TooltipTrigger>
                {reason === undefined ? null : <TooltipContent side="top">{reason}</TooltipContent>}
            </Tooltip>
        </TooltipProvider>
    );
};
