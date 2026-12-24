import { type ComponentProps, type ReactElement, useId } from 'react';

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
 * Keeps a dimmed control's reason with it: a tooltip on hover and on keyboard focus, and the control's
 * description for a screen reader. The same tree serves a live control, so dimming one never remounts it.
 */
export const GlutenControlReason = ({ reason, children }: GlutenControlReasonProps): ReactElement => {
    const reasonId = useId();

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <ReasonArea>{children(reason === null ? undefined : reasonId)}</ReasonArea>
            </TooltipTrigger>
            {reason === null ? null : (
                <>
                    <span id={reasonId} hidden>
                        {reason}
                    </span>
                    <TooltipContent>{reason}</TooltipContent>
                </>
            )}
        </Tooltip>
    );
};
