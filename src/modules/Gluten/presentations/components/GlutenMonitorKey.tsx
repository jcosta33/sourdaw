import { type ReactElement, useId } from 'react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '#/components/ui/tooltip';

import { type GlutenControlGate } from '../../models/GlutenTopologyGating';

/**
 * A monitoring switch in the title row. While its gate is inert it refuses the press but stays focusable, so its
 * reason can be read on hover, on focus and as its description.
 */
export const GlutenMonitorKey = ({
    label,
    pressed,
    gate,
    onToggle,
}: {
    label: string;
    pressed: boolean;
    gate: GlutenControlGate;
    onToggle: () => void;
}): ReactElement => {
    const reasonId = useId();

    return (
        <TooltipProvider>
            <Tooltip>
                {/* The tooltip adds its own copy to its trigger's description while open, so on the key itself
                    the reason would be read twice. */}
                <TooltipTrigger asChild>
                    <span className="flex">
                        <Button
                            type="button"
                            size="panel"
                            aria-pressed={pressed}
                            aria-disabled={gate.isInert || undefined}
                            aria-describedby={gate.explanation ? reasonId : undefined}
                            onClick={() => {
                                if (gate.isInert) {
                                    return;
                                }
                                onToggle();
                            }}
                        >
                            {label}
                        </Button>
                    </span>
                </TooltipTrigger>
                {gate.explanation ? (
                    <>
                        <span id={reasonId} className="sr-only">
                            {gate.explanation}
                        </span>
                        <TooltipContent>{gate.explanation}</TooltipContent>
                    </>
                ) : null}
            </Tooltip>
        </TooltipProvider>
    );
};
