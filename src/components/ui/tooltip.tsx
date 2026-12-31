'use client';

import { type ComponentProps, createContext, use, useState } from 'react';

import { Tooltip as TooltipPrimitive } from 'radix-ui';

import { type ClosedProps } from '#/components/closedProps';

/** Space between the bottom edge of a bar and a tooltip that hangs under it. */
const BELOW_BAR_GAP = 4;

type BarClearance = {
    /** The offset from the trigger that clears the bar around it, or `null` outside such a bar. */
    offset: number | null;
    measure: (trigger: Element) => void;
};

const BarClearanceContext = createContext<BarClearance | null>(null);

/**
 * An element marked `data-tooltips-below` hangs the tooltips of its keys under itself. It is looked up in
 * the document, so a popover opened from such a bar, which is rendered outside it, keeps the usual place.
 */
function readBarOffset(trigger: Element): number | null {
    const bar = trigger.closest('[data-tooltips-below]');
    if (bar === null) {
        return null;
    }
    return bar.getBoundingClientRect().bottom - trigger.getBoundingClientRect().bottom + BELOW_BAR_GAP;
}

function TooltipProvider({ delayDuration = 500, ...props }: ComponentProps<typeof TooltipPrimitive.Provider>) {
    return <TooltipPrimitive.Provider data-slot="tooltip-provider" delayDuration={delayDuration} {...props} />;
}

function Tooltip({ ...props }: ComponentProps<typeof TooltipPrimitive.Root>) {
    const [offset, setOffset] = useState<number | null>(null);
    const measure = (trigger: Element): void => setOffset(readBarOffset(trigger));

    return (
        <BarClearanceContext value={{ offset, measure }}>
            <TooltipPrimitive.Root data-slot="tooltip" {...props} />
        </BarClearanceContext>
    );
}

function TooltipTrigger({ onPointerEnter, onFocus, ...props }: ComponentProps<typeof TooltipPrimitive.Trigger>) {
    const clearance = use(BarClearanceContext);

    return (
        <TooltipPrimitive.Trigger
            data-slot="tooltip-trigger"
            {...props}
            onPointerEnter={(event) => {
                clearance?.measure(event.currentTarget);
                onPointerEnter?.(event);
            }}
            onFocus={(event) => {
                clearance?.measure(event.currentTarget);
                onFocus?.(event);
            }}
        />
    );
}

function TooltipContent({
    side,
    sideOffset = 6,
    ...props
}: ClosedProps<ComponentProps<typeof TooltipPrimitive.Content>>) {
    const barOffset = use(BarClearanceContext)?.offset ?? null;

    return (
        <TooltipPrimitive.Portal>
            <TooltipPrimitive.Content
                data-slot="tooltip-content"
                side={barOffset === null ? side : 'bottom'}
                sideOffset={barOffset ?? sideOffset}
                {...props}
                className="daw-floating-surface z-50 w-fit max-w-60 origin-(--radix-tooltip-content-transform-origin) animate-in rounded-[5px] [--sheet-edge:var(--color-edge-sheet)] [--sheet-shadow:var(--shadow-sheet-tooltip)] px-[7px] py-1 text-caption leading-[14px] text-balance wrap-anywhere text-text-primary fade-in-0 zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
            />
        </TooltipPrimitive.Portal>
    );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
