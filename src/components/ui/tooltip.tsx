'use client';

import { type ComponentProps } from 'react';

import { Tooltip as TooltipPrimitive } from 'radix-ui';

import { type ClosedProps } from '#/components/closedProps';

function TooltipProvider({ delayDuration = 500, ...props }: ComponentProps<typeof TooltipPrimitive.Provider>) {
    return <TooltipPrimitive.Provider data-slot="tooltip-provider" delayDuration={delayDuration} {...props} />;
}

function Tooltip({ ...props }: ComponentProps<typeof TooltipPrimitive.Root>) {
    return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

function TooltipTrigger({ ...props }: ComponentProps<typeof TooltipPrimitive.Trigger>) {
    return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

function TooltipContent({ sideOffset = 6, ...props }: ClosedProps<ComponentProps<typeof TooltipPrimitive.Content>>) {
    // A tip's trigger can stand on any layer the app draws, the start screen and the notices included, so the
    // tip paints above all of them.
    return (
        <TooltipPrimitive.Portal>
            <TooltipPrimitive.Content
                data-slot="tooltip-content"
                sideOffset={sideOffset}
                {...props}
                className="daw-floating-surface z-[10002] w-fit max-w-60 rounded-[5px] [--sheet-edge:var(--color-edge-sheet)] [--sheet-shadow:var(--shadow-sheet-tooltip)] px-[7px] py-1 text-caption leading-[14px] wrap-anywhere text-text-primary"
            />
        </TooltipPrimitive.Portal>
    );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
