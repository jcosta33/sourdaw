'use client';

import { type ComponentProps, createContext, use, useState } from 'react';

import { Tooltip as TooltipPrimitive } from 'radix-ui';

import { type ClosedProps } from '#/components/closedProps';
import { usePortalContainer } from '#/components/ui/portalContainer';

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
    container,
    ...props
}: ClosedProps<ComponentProps<typeof TooltipPrimitive.Content>> & {
    container?: ComponentProps<typeof TooltipPrimitive.Portal>['container'];
}) {
    const barOffset = use(BarClearanceContext)?.offset ?? null;
    const portalContainer = usePortalContainer();

    // A tip's trigger can stand on any layer the app draws, the start screen and the notices included, so the
    // tip paints above all of them.
    return (
        <TooltipPrimitive.Portal container={container ?? portalContainer ?? undefined}>
            <TooltipPrimitive.Content
                data-slot="tooltip-content"
                side={barOffset === null ? side : 'bottom'}
                sideOffset={barOffset ?? sideOffset}
                {...props}
                className="daw-floating-surface z-[10002] w-fit max-w-60 rounded-[5px] [--sheet-edge:var(--color-edge-sheet)] [--sheet-shadow:var(--shadow-sheet-tooltip)] px-[7px] py-1 text-caption leading-[14px] wrap-anywhere text-text-primary"
            />
        </TooltipPrimitive.Portal>
    );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
