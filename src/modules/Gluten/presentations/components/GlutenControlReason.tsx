import { type ComponentProps, type ReactElement, useId, useRef, useState } from 'react';

import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

type GlutenControlReasonProps = {
    /** Why the control is dimmed, or null while it is live. */
    reason: string | null;
    /** Draws the control. It must put the id on the element that takes focus. */
    children: (reasonId: string | undefined) => ReactElement;
};

/**
 * The tooltip's hover and focus area. It drops the description the tooltip would add to it while open: the
 * control already carries the reason, so a second copy would be read twice.
 */
const ReasonArea = ({ 'aria-describedby': _tooltipDescription, ...areaProps }: ComponentProps<'div'>): ReactElement => (
    <div {...areaProps} className="justify-self-center" />
);

/**
 * Keeps a dimmed control's reason with it: a tooltip on hover, on keyboard focus and on a tap, and the
 * control's description for a screen reader. The same tree serves a live control, so dimming one never
 * remounts it.
 */
export const GlutenControlReason = ({ reason, children }: GlutenControlReasonProps): ReactElement => {
    const reasonId = useId();
    const [isOpen, setIsOpen] = useState(false);
    const pressedWithRef = useRef('');
    // The device window the control stands in, which the tooltip must not reach out of.
    const [reasonNode, setReasonNode] = useState<HTMLSpanElement | null>(null);
    const deviceWindow = reasonNode?.closest('[role="dialog"]') ?? null;

    return (
        <Tooltip open={isOpen} onOpenChange={setIsOpen}>
            <TooltipTrigger
                asChild
                onPointerDown={(event) => {
                    pressedWithRef.current = event.pointerType;
                }}
                // A tooltip never opens for a finger, and closes itself on a click unless that is prevented.
                // Radix already closes it on a press outside.
                onClick={(event) => {
                    if (reason !== null && pressedWithRef.current === 'touch') {
                        event.preventDefault();
                        setIsOpen(true);
                    }
                }}
            >
                <ReasonArea>{children(reason === null ? undefined : reasonId)}</ReasonArea>
            </TooltipTrigger>
            {reason === null ? null : (
                <>
                    <span ref={setReasonNode} id={reasonId} hidden>
                        {reason}
                    </span>
                    <TooltipContent collisionBoundary={deviceWindow} collisionPadding={8}>
                        {reason}
                    </TooltipContent>
                </>
            )}
        </Tooltip>
    );
};
